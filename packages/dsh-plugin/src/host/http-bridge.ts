import { DEFAULT_KEEPALIVE_CONFIG } from '@dsh-cacheline/core'
import type { CachelineActionPayload, CachelineStateSnapshot, FocusHeartbeatPayload, FocusHeartbeatResponse } from '../shared/protocol.js'
import { CACHELINE_ROUTES } from '../shared/routes.js'
import { isApprovalRequest, isOptionalSourcePlugin } from './approvals.js'
import type { DshConnectionFetchRoute, DshConnectionService } from './dsh-types.js'
import type { CachelineHostRuntime } from './runtime.js'
import { isValidProviderOverride } from './storage.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyFields(value: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(value).every(field => fields.includes(field))
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function optionalSequence(value: unknown): boolean {
  return value === undefined || (isNonNegativeNumber(value) && Number.isSafeInteger(value))
}

function isFocusHeartbeat(value: unknown): value is FocusHeartbeatPayload {
  return isRecord(value)
    && hasOnlyFields(value, 'sessionId', 'focused', 'visible', 'leaseTtlMs', 'ownerId', 'generation')
    && (value.sessionId === null || typeof value.sessionId === 'string')
    && typeof value.focused === 'boolean'
    && typeof value.visible === 'boolean'
    && (value.leaseTtlMs === undefined || (isFiniteNumber(value.leaseTtlMs) && value.leaseTtlMs > 0))
    && (value.ownerId === undefined || isNonEmptyString(value.ownerId))
    && optionalSequence(value.generation)
}

function isAction(value: unknown): value is CachelineActionPayload {
  if (!isRecord(value)) return false
  const { type, ...fields } = value
  switch (type) {
    case 'set-overtime-lock':
      return hasOnlyFields(fields, 'sessionId', 'enabled', 'durationMs', 'expiresAtMs')
        && isNonEmptyString(fields.sessionId)
        && typeof fields.enabled === 'boolean'
        && (fields.durationMs === undefined || isNonNegativeNumber(fields.durationMs))
        && (fields.expiresAtMs === undefined || isNonNegativeNumber(fields.expiresAtMs))
    case 'set-mode':
      return hasOnlyFields(fields, 'mode')
        && (fields.mode === 'observe-only' || fields.mode === 'safe-context-only' || fields.mode === 'with-approved-overrides')
    case 'set-preserve-suffix':
      return hasOnlyFields(fields, 'preserveSuffixPrecedence') && typeof fields.preserveSuffixPrecedence === 'boolean'
    case 'approve-dynamic-section':
      return hasOnlyFields(fields, 'sectionName', 'sessionId', 'sourcePlugin', 'reviewedRiskLevel', 'reviewedRiskReasons', 'switchModeTo')
        && isApprovalRequest(fields)
    case 'revoke-dynamic-section':
      return hasOnlyFields(fields, 'sectionName', 'sourcePlugin') && isNonEmptyString(fields.sectionName)
        && isOptionalSourcePlugin(fields.sourcePlugin)
    case 'undo-approval':
      return hasOnlyFields(fields, 'undoToken') && isNonEmptyString(fields.undoToken)
    case 'update-keepalive-config':
      return hasOnlyFields(fields, 'patch', 'expectedPolicyRevision') && optionalSequence(fields.expectedPolicyRevision) && isRecord(fields.patch)
        && Object.entries(fields.patch).every(([key, setting]) => Object.hasOwn(DEFAULT_KEEPALIVE_CONFIG, key) && isFiniteNumber(setting))
    case 'set-provider-overrides':
      return hasOnlyFields(fields, 'overrides', 'expectedPolicyRevision') && optionalSequence(fields.expectedPolicyRevision)
        && Array.isArray(fields.overrides) && fields.overrides.every(isValidProviderOverride)
    case 'reset-circuit':
    case 'trigger-keepalive':
      return hasOnlyFields(fields, 'sessionId') && isNonEmptyString(fields.sessionId)
    case 'reset-ledger':
      return hasOnlyFields(fields, 'sessionId') && (fields.sessionId === undefined || isNonEmptyString(fields.sessionId))
    default:
      return false
  }
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}

function badRequest(error: string): Response {
  return Response.json({ ok: false, error }, { status: 400 })
}

function sessionQuery(request: Request): string | undefined {
  return new URL(request.url).searchParams.get('sessionId') ?? undefined
}

export function registerCachelineHttpBridge(
  connection: DshConnectionService,
  runtime: CachelineHostRuntime,
  options?: { sseKeepaliveMs?: number },
): { dispose: () => Promise<void> } {
  const sseKeepaliveMs = options?.sseKeepaliveMs ?? 15_000
  const encoder = new TextEncoder()
  const openStreams = new Set<() => void>()
  const unregisterRoutes: (() => Promise<void>)[] = []
  let disposed = false
  let disposal: Promise<void> | undefined

  function createEventStream(request: Request): ReadableStream<Uint8Array> {
    const sessionId = sessionQuery(request)
    const { signal } = request
    let release: (() => void) | undefined
    let flushPending: ((controller: ReadableStreamDefaultController<Uint8Array>) => void) | undefined

    return new ReadableStream<Uint8Array>({
      start(controller) {
        if (disposed || signal.aborted) {
          controller.close()
          return
        }

        let unsubscribe: (() => void) | undefined
        let pingTimer: ReturnType<typeof setInterval> | undefined
        let pendingSnapshot: CachelineStateSnapshot | undefined

        function cleanup(): boolean {
          if (!openStreams.delete(close)) return false
          signal.removeEventListener('abort', close)
          if (pingTimer !== undefined) {
            clearInterval(pingTimer)
            pingTimer = undefined
          }
          pendingSnapshot = undefined
          unsubscribe?.()
          return true
        }

        function close(): void {
          if (cleanup()) {
            try {
              controller.close()
            } catch {
              // Controller may already be closed or errored.
            }
          }
        }

        function hasCapacity(ctrl: ReadableStreamDefaultController<Uint8Array>): boolean {
          return ctrl.desiredSize === null || ctrl.desiredSize > 0
        }

        function emitSnapshot(ctrl: ReadableStreamDefaultController<Uint8Array>, snapshot: CachelineStateSnapshot): void {
          const chunk = encoder.encode(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`)
          if (openStreams.has(close)) ctrl.enqueue(chunk)
        }

        function pushSnapshot(snapshot: CachelineStateSnapshot): void {
          if (!openStreams.has(close)) return
          // Under backpressure, retain ONLY the latest snapshot and deliver it on pull().
          if (!hasCapacity(controller)) {
            pendingSnapshot = snapshot
            return
          }
          pendingSnapshot = undefined
          emitSnapshot(controller, snapshot)
        }

        flushPending = (ctrl) => {
          if (!openStreams.has(close) || !pendingSnapshot) return
          const latest = pendingSnapshot
          pendingSnapshot = undefined
          emitSnapshot(ctrl, latest)
        }

        release = cleanup
        openStreams.add(close)
        signal.addEventListener('abort', close, { once: true })

        try {
          pushSnapshot(runtime.getSnapshot(sessionId))
          if (!openStreams.has(close)) return

          const unsubscribeListener = runtime.subscribe(snapshot => {
            pushSnapshot(sessionId === undefined ? snapshot : {
              ...snapshot,
              sessions: snapshot.sessions.filter(session => session.sessionId === sessionId),
            })
          })
          if (!openStreams.has(close)) {
            unsubscribeListener()
            return
          }
          unsubscribe = unsubscribeListener
          pingTimer = setInterval(() => {
            if (!openStreams.has(close)) return
            // Skip keepalive pings while backpressured so queues cannot grow unbounded.
            if (!hasCapacity(controller)) return
            controller.enqueue(encoder.encode(': ping\n\n'))
          }, sseKeepaliveMs)
          ;(pingTimer as typeof pingTimer & { unref?: () => void }).unref?.()
        } catch (error) {
          if (cleanup()) controller.error(error)
        }
      },
      pull(controller) {
        flushPending?.(controller)
      },
      cancel() {
        release?.()
      },
    })
  }

  function dispose(): Promise<void> {
    if (disposal) return disposal
    disposed = true
    for (const close of openStreams) close()

    disposal = Promise.resolve().then(async () => {
      const results = await Promise.allSettled(unregisterRoutes.splice(0).map(async unregister => unregister()))
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, 'Could not unregister Cacheline routes')
    })
    return disposal
  }

  const routes: readonly DshConnectionFetchRoute[] = [
    {
      path: CACHELINE_ROUTES.STATE,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        return Response.json(runtime.getSnapshot(sessionQuery(request)), { headers: { 'cache-control': 'no-store' } })
      },
    },
    {
      path: CACHELINE_ROUTES.EVENTS,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch(request) {
        return new Response(createEventStream(request), {
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          },
        })
      },
    },
    {
      path: CACHELINE_ROUTES.FOCUS,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        const payload = await readJson(request)
        if (!isFocusHeartbeat(payload)) return badRequest('Invalid Cacheline focus heartbeat')
        const response: FocusHeartbeatResponse = { ok: true, ...runtime.handleFocusHeartbeat(payload) }
        return Response.json(response)
      },
    },
    {
      path: CACHELINE_ROUTES.ACTION,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        const payload = await readJson(request)
        if (!isAction(payload)) return badRequest('Invalid Cacheline action')
        const result = await runtime.handleAction(payload, request.signal)
        return Response.json(result, { status: result.ok ? 200 : 400 })
      },
    },
  ]

  try {
    for (const route of routes) unregisterRoutes.push(connection.fetch.register(route))
  } catch (error) {
    void dispose().catch(() => undefined)
    throw error
  }

  return { dispose }
}
