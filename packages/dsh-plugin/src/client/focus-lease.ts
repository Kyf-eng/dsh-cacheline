import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { FocusHeartbeatPayload, FocusHeartbeatResponse } from '../shared/protocol.js'
import { CACHELINE_CLIENT_URLS } from '../shared/routes.js'
import { browserTransport, isFocusHeartbeatResponse, type ClientTransport } from './transport.js'

export interface FocusLeaseControllerOptions {
  readonly activeSession: ObservableSnapshot<string | null>
  readonly transport?: Pick<ClientTransport, 'postJson' | 'sendBeaconJson'>
  readonly doc?: Document
  readonly win?: Window
  /** Renewal cadence while this tab holds the lease. */
  readonly intervalMs?: number
  /** Lease duration requested from the host on each claim (host clamps it). */
  readonly leaseTtlMs?: number
  readonly requestTimeoutMs?: number
  /** Delay before retrying a failed heartbeat while the page is still visible. */
  readonly retryDelayMs?: number
  /** Stable per-tab lease owner id (generated when omitted). */
  readonly ownerId?: string
}

export interface FocusLeaseController {
  /** This tab's lease owner id, sent with every claim, renewal and release. */
  readonly ownerId: string
  /** Forget the dedupe key and re-send the current desired state on the next microtask. */
  resync(): void
  /** Stop all activity and release any lease this tab holds. Idempotent. */
  dispose(): void
}

interface DesiredFocus {
  readonly sessionId: string | null
  readonly focused: boolean
  readonly visible: boolean
}

/** Payload without the owner fields, which are stamped at send time. */
type LeaseIntent = Omit<FocusHeartbeatPayload, 'ownerId' | 'generation'>

interface HeartbeatRequest {
  readonly key: string
  /** True when the request claims/renews the lease, false when it releases one. */
  readonly claims: boolean
  readonly intent: LeaseIntent
}

interface InFlightRequest {
  readonly key: string
  readonly controller: AbortController
}

const FOCUS_URL = CACHELINE_CLIENT_URLS.FOCUS

function releaseIntent(sessionId: string): LeaseIntent {
  return { sessionId, focused: false, visible: false }
}

/** `crypto.randomUUID()` where available; otherwise a time+random id unique enough per tab. */
export function createLeaseOwnerId(): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  return uuid ?? `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * Drives this tab's `/api/cacheline/focus` heartbeat lease.
 *
 * The tab claims the lease only while visible, focused, and showing a session, renewing it every
 * `intervalMs`. Releases always name the session this tab last claimed (never `null`), so a tab
 * that blurs, hides, or closes cannot clear a lease another tab holds. Every request carries this
 * tab's `ownerId` and a strictly increasing `generation`, so the host can drop reordered or stale
 * heartbeats from the same tab and never lets one tab release another tab's lease.
 */
export function createFocusLeaseController(options: FocusLeaseControllerOptions): FocusLeaseController {
  const {
    activeSession,
    transport = browserTransport,
    intervalMs = 10_000,
    leaseTtlMs = 25_000,
    requestTimeoutMs = 5_000,
    retryDelayMs = 2_000,
  } = options
  const doc: Document | undefined = options.doc ?? globalThis.document
  const win: Window | undefined = options.win ?? globalThis.window
  const ownerId = options.ownerId ?? createLeaseOwnerId()
  let generation = 0

  let disposed = false
  let pageHidden = false
  let lastOwnedSessionId: string | null = null
  let lastSentKey: string | null = null
  let inFlight: InFlightRequest | null = null
  let dirty = false
  let flushQueued = false
  let timer: ReturnType<typeof setTimeout> | null = null

  function readDesired(): DesiredFocus {
    const visible = !pageHidden && (doc ? doc.visibilityState === 'visible' : true)
    const focused = visible && (doc ? doc.hasFocus() : true)
    return { sessionId: activeSession.getSnapshot(), focused, visible }
  }

  function nextRequest(): HeartbeatRequest | null {
    const { sessionId, focused, visible } = readDesired()
    if (sessionId !== null && focused && visible) {
      return { key: `claim:${sessionId}`, claims: true, intent: { sessionId, focused, visible, leaseTtlMs } }
    }
    if (lastOwnedSessionId === null) return null
    return { key: `release:${lastOwnedSessionId}`, claims: false, intent: releaseIntent(lastOwnedSessionId) }
  }

  /** Stamps the owner and the next generation (claims, renewals and releases all advance it). */
  function stamp(intent: LeaseIntent): FocusHeartbeatPayload {
    return { ...intent, ownerId, generation: ++generation }
  }

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  /** One timer serves both renewal (after a successful claim) and retry (after a failure). */
  function armTimer(delayMs: number): void {
    clearTimer()
    timer = setTimeout(() => {
      timer = null
      lastSentKey = null
      schedule()
    }, delayMs)
  }

  /** Coalesce edges fired in the same task (e.g. `blur` + `visibilitychange`) into one flush. */
  function schedule(): void {
    if (disposed || flushQueued) return
    flushQueued = true
    queueMicrotask(flush)
  }

  function flush(): void {
    flushQueued = false
    if (disposed) return
    const next = nextRequest()
    if (inFlight) {
      // Single in-flight: abort a stale request and send the latest state once it settles.
      if (next?.key !== inFlight.key) {
        dirty = true
        inFlight.controller.abort()
      }
      return
    }
    if (!next?.claims) clearTimer()
    if (!next || next.key === lastSentKey) return
    void send(next)
  }

  async function send(request: HeartbeatRequest): Promise<void> {
    clearTimer()
    // Record ownership before the POST: an aborted claim may still have reached the host.
    if (request.claims) lastOwnedSessionId = request.intent.sessionId
    const controller = new AbortController()
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, requestTimeoutMs)
    inFlight = { key: request.key, controller }
    let ok = false
    try {
      const ack = await transport.postJson<FocusHeartbeatResponse>(FOCUS_URL, stamp(request.intent), { signal: controller.signal })
      ok = isFocusHeartbeatResponse(ack) && ack.ok
    } catch {
      // Outcome is handled below.
    } finally {
      clearTimeout(timeout)
      inFlight = null
    }
    if (disposed) return

    if (ok) {
      lastSentKey = request.key
      if (!request.claims && lastOwnedSessionId === request.intent.sessionId) lastOwnedSessionId = null
    } else {
      lastSentKey = null
    }

    if (dirty) {
      dirty = false
      schedule()
      return
    }
    if (ok) {
      if (request.claims) armTimer(intervalMs)
    } else if ((timedOut || !controller.signal.aborted) && readDesired().visible) {
      armTimer(retryDelayMs)
    }
  }

  /** Unload-safe release of the lease this tab claimed; a no-op when it holds none. */
  function releaseOwnedLease(): void {
    clearTimer()
    dirty = false
    inFlight?.controller.abort()
    lastSentKey = null
    const sessionId = lastOwnedSessionId
    lastOwnedSessionId = null
    if (sessionId === null) return
    const payload = stamp(releaseIntent(sessionId))
    try {
      if (transport.sendBeaconJson(FOCUS_URL, payload)) return
    } catch {
      // Fall through to keepalive POST.
    }
    try {
      void transport.postJson(FOCUS_URL, payload, { keepalive: true }).catch(() => undefined)
    } catch {
      // Best effort: the host lease expires on its own.
    }
  }

  function resync(): void {
    if (disposed) return
    lastSentKey = null
    schedule()
  }

  const onEdge = (): void => schedule()
  const onPageHide = (): void => {
    pageHidden = true
    releaseOwnedLease()
  }
  const onPageShow = (): void => {
    pageHidden = false
    resync()
  }

  const unsubscribeSession = activeSession.subscribe(onEdge)
  doc?.addEventListener('visibilitychange', onEdge)
  win?.addEventListener('focus', onEdge)
  win?.addEventListener('blur', onEdge)
  win?.addEventListener('pagehide', onPageHide)
  win?.addEventListener('pageshow', onPageShow)
  schedule()

  return {
    ownerId,
    resync,
    dispose(): void {
      if (disposed) return
      disposed = true
      unsubscribeSession()
      doc?.removeEventListener('visibilitychange', onEdge)
      win?.removeEventListener('focus', onEdge)
      win?.removeEventListener('blur', onEdge)
      win?.removeEventListener('pagehide', onPageHide)
      win?.removeEventListener('pageshow', onPageShow)
      releaseOwnedLease()
    },
  }
}
