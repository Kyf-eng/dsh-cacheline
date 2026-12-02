import type { CachelineActionPayload, CachelineActionResponse, CachelineStateSnapshot } from '../shared/protocol.js'
import { CACHELINE_CLIENT_URLS } from '../shared/routes.js'
import { computeBackoffMs } from './backoff.js'
import {
  actionKeyOf,
  applyOptimisticActions,
  type ActionKey,
  type CachelineClientState,
  type CachelineLinkState,
  type PendingAction,
} from './optimistic.js'
import { replaceEqualDeep } from './reconcile.js'
import { createServerClock, type ServerClock, type VisibilityDocument } from './store-clock.js'
import { browserTransport, TransportError, type ClientTransport, type EventSourceLike } from './transport.js'
import { checkSnapshot } from './validate.js'

/** Why the store tears down its stream and reconnects immediately. */
export type ResyncReason = 'connection-reset' | 'manual'

export interface DispatchResult {
  readonly ok: boolean
  readonly message?: string
  readonly error?: string
  /** Returned by `approve-dynamic-section`; pass it to `undo-approval`. */
  readonly undoToken?: string
  /**
   * A newer dispatch with the same action key replaced this one, the connection was reset, the
   * host restarted, or the store was disposed. Superseded results never mutate state.
   */
  readonly superseded?: boolean
}

export interface CachelineStore {
  getSnapshot(): CachelineClientState
  subscribe(listener: () => void): () => void
  /** Server-aligned 1 s wall clock, sampled from snapshot `generatedAtMs`. */
  readonly clock: ServerClock
  /** Single-flight, latest-wins per `actionKeyOf(action)`. Never rejects and never retries. */
  dispatch(action: CachelineActionPayload): Promise<DispatchResult>
  clearActionError(key: ActionKey): void
  /**
   * Reconnect now. `'connection-reset'` (a new DSH connection generation) also starts a new
   * epoch: in-flight actions are superseded and the server clock offset is forgotten.
   */
  resync(reason?: ResyncReason): void
  getEpoch(): number
  /** Host instance whose timeline is currently admitted, if any. */
  getHostInstanceId(): string | null
  /** Close the stream, abort requests, and stop all timers. Idempotent. */
  dispose(): void
}

/** Structural subset of `Window` the store listens on. */
export interface OnlineTarget {
  addEventListener(type: 'online', listener: () => void): void
  removeEventListener(type: 'online', listener: () => void): void
}

export interface CachelineStoreOptions {
  readonly transport?: ClientTransport
  readonly doc?: VisibilityDocument
  readonly win?: OnlineTarget
  readonly monoNow?: () => number
  readonly random?: () => number
  readonly actionTimeoutMs?: number
}

interface InFlightAction {
  readonly id: number
  readonly controller: AbortController
}

interface Hydration {
  readonly controller: AbortController
  readonly epoch: number
}

const INITIAL_LINK: CachelineLinkState = { status: 'connecting', attempt: 0, lastError: null, everConnected: false }
const MAX_RETIRED_HOSTS = 16

const defaultMonoNow = (): number =>
  typeof performance !== 'undefined' ? performance.timeOrigin + performance.now() : Date.now()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return typeof error === 'string' && error ? error : 'Request failed'
}

function linkEqual(a: CachelineLinkState, b: CachelineLinkState): boolean {
  return a.status === b.status && a.attempt === b.attempt && a.lastError === b.lastError && a.everConnected === b.everConnected
}

export function createCachelineStore(options: CachelineStoreOptions = {}): CachelineStore {
  const {
    transport = browserTransport,
    monoNow = defaultMonoNow,
    random = Math.random,
    actionTimeoutMs = 15_000,
  } = options
  const doc: VisibilityDocument | undefined = options.doc ?? globalThis.document
  const win: OnlineTarget | undefined = options.win ?? globalThis.window
  const clock = createServerClock({ monoNow, doc })

  let state: CachelineClientState = {
    link: INITIAL_LINK,
    server: null,
    view: null,
    serverNowOffsetMs: 0,
    lastEventAtMs: null,
    pending: [],
    actionErrors: {},
  }
  const listeners = new Set<() => void>()
  let disposed = false
  let incompatible = false

  // `epoch` changes on a DSH connection reset and on a host restart (new `hostInstanceId`); work
  // started in an older epoch never mutates state. `connId` identifies the live stream only.
  let epoch = 0
  let connId = 0
  let attempt = 0
  let gotSnapshotThisConn = false
  let source: EventSourceLike | null = null
  let detachSource: (() => void) | null = null
  let hydration: Hydration | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  // Timeline: snapshots are ordered by `revision` within one `hostInstanceId`.
  let hostInstanceId: string | null = null
  let lastRevision = Number.NEGATIVE_INFINITY
  let lastGeneratedAtMs = Number.NEGATIVE_INFINITY
  const retiredHosts: string[] = []

  let actionSeq = 0
  const inFlight = new Map<ActionKey, InFlightAction>()

  function commit(next: CachelineClientState): void {
    if (next === state) return
    state = next
    for (const listener of [...listeners]) listener()
  }

  function withLink(base: CachelineClientState, patch: Partial<CachelineLinkState>): CachelineClientState {
    const link = { ...base.link, ...patch }
    return linkEqual(link, base.link) ? base : { ...base, link }
  }

  function withPending(base: CachelineClientState, pending: readonly PendingAction[]): CachelineClientState {
    const view = replaceEqualDeep(base.view, applyOptimisticActions(base.server, pending, clock.getOffsetMs()))
    return { ...base, pending, view }
  }

  /** Aborts every in-flight action and drops its optimistic overlay; their results report `superseded`. */
  function supersedeActions(base: CachelineClientState): CachelineClientState {
    epoch++
    for (const { controller } of inFlight.values()) controller.abort()
    inFlight.clear()
    return base.pending.length === 0 ? base : withPending(base, [])
  }

  /**
   * Ordering guard. A snapshot from a retired host instance is dropped; a new host instance starts
   * a fresh timeline (and supersedes actions sent to the old one); within a host, `revision` is
   * authoritative and `generatedAtMs` only breaks ties between equal revisions.
   */
  function admit(base: CachelineClientState, snapshot: CachelineStateSnapshot): CachelineClientState | null {
    if (retiredHosts.includes(snapshot.hostInstanceId)) return null
    let next = base
    if (snapshot.hostInstanceId !== hostInstanceId) {
      if (hostInstanceId !== null) {
        retiredHosts.push(hostInstanceId)
        if (retiredHosts.length > MAX_RETIRED_HOSTS) retiredHosts.shift()
        next = supersedeActions(next)
        clock.resetOffset()
      }
      hostInstanceId = snapshot.hostInstanceId
      lastRevision = Number.NEGATIVE_INFINITY
      lastGeneratedAtMs = Number.NEGATIVE_INFINITY
    }
    if (snapshot.revision < lastRevision) return null
    if (snapshot.revision === lastRevision && snapshot.generatedAtMs < lastGeneratedAtMs) return null
    lastRevision = snapshot.revision
    lastGeneratedAtMs = snapshot.generatedAtMs
    return next
  }

  function withSnapshot(base: CachelineClientState, snapshot: CachelineStateSnapshot): CachelineClientState {
    const admitted = admit(base, snapshot)
    if (admitted === null) return base
    clock.observeServerTime(snapshot.generatedAtMs)
    const server = replaceEqualDeep(admitted.server, snapshot)
    const view = replaceEqualDeep(admitted.view, applyOptimisticActions(server, admitted.pending, clock.getOffsetMs()))
    const linked = withLink(admitted, { lastError: null, everConnected: true })
    return { ...linked, server, view, lastEventAtMs: monoNow(), serverNowOffsetMs: clock.getOffsetMs() }
  }

  function markIncompatible(version: unknown): void {
    incompatible = true
    teardownStream()
    clearReconnectTimer()
    hydration?.controller.abort()
    hydration = null
    commit(withLink(supersedeActions(state), { status: 'incompatible', lastError: `Unsupported snapshot version ${String(version)}` }))
  }

  /** Validates and admits a snapshot payload (subject to the ordering guard). */
  function ingest(raw: unknown): 'ok' | 'incompatible' | 'invalid' {
    const check = checkSnapshot(raw)
    if (check.kind === 'incompatible') markIncompatible(check.version)
    else if (check.kind === 'invalid') commit(withLink(state, { lastError: 'Malformed Cacheline snapshot' }))
    else commit(withSnapshot(state, check.snapshot))
    return check.kind
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer === null) return
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  function teardownStream(): void {
    connId++
    detachSource?.()
    detachSource = null
    source = null
  }

  /**
   * One hydration GET per epoch with its own lifetime: a failing EventSource never aborts or
   * discards it. Only a new epoch (reset/restart), incompatibility, or dispose cancels it.
   */
  function hydrate(): void {
    if (hydration !== null && hydration.epoch === epoch) return
    hydration?.controller.abort()
    const entry: Hydration = { controller: new AbortController(), epoch }
    hydration = entry
    transport.getJson<unknown>(CACHELINE_CLIENT_URLS.STATE, entry.controller.signal).then(
      (raw) => {
        if (hydration === entry) hydration = null
        if (disposed || entry.epoch !== epoch || incompatible) return
        ingest(raw)
      },
      (error: unknown) => {
        if (hydration === entry) hydration = null
        if (disposed || entry.epoch !== epoch || entry.controller.signal.aborted) return
        commit(withLink(state, { lastError: errorMessage(error) }))
      },
    )
  }

  function connect(): void {
    if (disposed || incompatible) return
    clearReconnectTimer()
    teardownStream()
    const id = connId
    gotSnapshotThisConn = false

    // Hydrate and stream concurrently: the GET paints quickly, the stream keeps it live.
    hydrate()

    let es: EventSourceLike
    try {
      es = transport.createEventSource(CACHELINE_CLIENT_URLS.EVENTS)
    } catch (error) {
      commit(withLink(state, { lastError: errorMessage(error) }))
      scheduleReconnect()
      return
    }
    source = es

    const onSnapshot = (event: MessageEvent): void => {
      if (id !== connId || disposed) return
      let raw: unknown
      try {
        raw = JSON.parse(String(event.data))
      } catch {
        commit(withLink(state, { lastError: 'Malformed Cacheline snapshot' }))
        return
      }
      if (ingest(raw) !== 'ok') return
      if (!gotSnapshotThisConn) {
        // Only a delivered snapshot proves the stream healthy; `open` alone does not.
        gotSnapshotThisConn = true
        attempt = 0
        commit(withLink(state, { status: 'live', attempt: 0 }))
      }
    }
    const onError = (): void => {
      if (id !== connId || disposed) return
      // Take over from the browser's fixed-interval auto-retry with jittered backoff.
      scheduleReconnect()
    }
    es.addEventListener('snapshot', onSnapshot)
    es.onerror = onError
    detachSource = () => {
      es.removeEventListener('snapshot', onSnapshot)
      es.onerror = null
      es.close()
    }
  }

  function scheduleReconnect(): void {
    if (disposed || incompatible) return
    teardownStream()
    clearReconnectTimer()
    const delay = computeBackoffMs(attempt, random)
    attempt++
    commit(withLink(state, { status: 'reconnecting', attempt }))
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
  }

  /** Skip the remaining backoff when the network or page comes back. */
  function reconnectSoon(): void {
    if (disposed || incompatible || reconnectTimer === null) return
    connect()
  }

  const onOnline = (): void => reconnectSoon()
  const onVisibilityChange = (): void => {
    if (doc?.visibilityState === 'visible') reconnectSoon()
  }

  function withoutActionError(base: CachelineClientState, key: ActionKey): CachelineClientState {
    if (!Object.hasOwn(base.actionErrors, key)) return base
    const { [key]: _removed, ...rest } = base.actionErrors
    return { ...base, actionErrors: rest }
  }

  /** Errors persist until dismissed or until the same action is dispatched again (WCAG 2.2.1). */
  function clearActionError(key: ActionKey): void {
    commit(withoutActionError(state, key))
  }

  async function dispatch(action: CachelineActionPayload): Promise<DispatchResult> {
    if (disposed) return { ok: false, superseded: true, error: 'Cacheline client is disposed' }
    if (incompatible) {
      return { ok: false, error: 'Cacheline host is incompatible with this client; reload DSH or update dsh-cacheline.' }
    }
    const key = actionKeyOf(action)
    const id = ++actionSeq
    const actionEpoch = epoch

    inFlight.get(key)?.controller.abort()
    const controller = new AbortController()
    inFlight.set(key, { id, controller })
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, actionTimeoutMs)

    const entry: PendingAction = { key, payload: action, startedAtMs: monoNow() }
    const started = withoutActionError(state, key)
    commit(withPending(started, [...started.pending.filter((pending) => pending.key !== key), entry]))

    let response: Partial<CachelineActionResponse> | null = null
    let failure: string | null = null
    try {
      response = await transport.postJson<CachelineActionResponse>(CACHELINE_CLIENT_URLS.ACTION, action, {
        signal: controller.signal,
      })
    } catch (error) {
      if (error instanceof TransportError && isRecord(error.body)) {
        response = error.body as Partial<CachelineActionResponse>
        if (typeof response.error !== 'string') failure = error.message
      } else {
        failure = timedOut ? `Timed out after ${Math.round(actionTimeoutMs / 1000)}s` : errorMessage(error)
      }
    } finally {
      clearTimeout(timeout)
    }

    if (disposed) return { ok: false, superseded: true, error: 'Cacheline client is disposed' }
    // A reset/restart superseded this action: its response must not touch the new timeline.
    if (epoch !== actionEpoch || inFlight.get(key)?.id !== id) return { ok: false, superseded: true }
    inFlight.delete(key)

    // Rollback is implicit: dropping the pending entry re-derives the view from the server.
    let next = withPending(state, state.pending.filter((pending) => pending !== entry))
    if (response?.state !== undefined) {
      const check = checkSnapshot(response.state)
      if (check.kind === 'ok') next = withSnapshot(next, check.snapshot)
      else if (check.kind === 'incompatible') {
        commit(next)
        markIncompatible(check.version)
        return { ok: false, error: `Unsupported snapshot version ${String(check.version)}` }
      }
    }
    if (epoch !== actionEpoch) {
      // Admitting the response revealed a host restart; the action belongs to the old host.
      commit(next)
      return { ok: false, superseded: true }
    }
    if (response?.ok === true) {
      commit(next)
      return {
        ok: true,
        ...(typeof response.message === 'string' ? { message: response.message } : {}),
        ...(typeof response.undoToken === 'string' ? { undoToken: response.undoToken } : {}),
      }
    }
    const message = (typeof response?.error === 'string' && response.error) || failure || 'Cacheline action failed'
    commit({ ...next, actionErrors: { ...next.actionErrors, [key]: { message, atMs: monoNow() } } })
    return { ok: false, error: message }
  }

  function resync(reason: ResyncReason = 'manual'): void {
    if (disposed) return
    if (reason === 'connection-reset') {
      clock.resetOffset()
      incompatible = false
      const next = supersedeActions(state)
      hydration?.controller.abort()
      hydration = null
      commit({ ...withLink(next, { status: 'reconnecting', lastError: null }), serverNowOffsetMs: clock.getOffsetMs() })
    } else if (incompatible) {
      return
    }
    connect()
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    teardownStream()
    clearReconnectTimer()
    hydration?.controller.abort()
    hydration = null
    for (const { controller } of inFlight.values()) controller.abort()
    inFlight.clear()
    win?.removeEventListener('online', onOnline)
    doc?.removeEventListener('visibilitychange', onVisibilityChange)
    clock.dispose()
    commit({ ...withLink(state, { status: 'disposed' }), pending: [], view: state.server })
    listeners.clear()
  }

  win?.addEventListener('online', onOnline)
  doc?.addEventListener('visibilitychange', onVisibilityChange)
  connect()

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      if (disposed) return () => {}
      const entry = (): void => listener()
      listeners.add(entry)
      return () => {
        listeners.delete(entry)
      }
    },
    clock,
    dispatch,
    clearActionError,
    resync,
    getEpoch: () => epoch,
    getHostInstanceId: () => hostInstanceId,
    dispose,
  }
}
