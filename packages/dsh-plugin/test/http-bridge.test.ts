import { describe, expect, it } from 'vitest'
import {
  CachelineHostRuntime,
  CACHELINE_ROUTES,
  registerCachelineHttpBridge,
  type DshAgent,
  type DshConnectionFetchRoute,
  type DshStreamChunk,
} from '../src/host/index.js'

function makeAgent(sessionId: string): DshAgent {
  return {
    session: { id: sessionId },
    status: 'idle',
    async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
    async whenIdle() {},
  }
}

async function* chunksOf(chunks: readonly DshStreamChunk[]): AsyncIterable<DshStreamChunk> {
  for (const chunk of chunks) yield chunk
}

describe('Cacheline HTTP & SSE bridge', () => {
  it('serves GET state, validates POST focus & action, streams SSE snapshots, coalesces under backpressure, and cleans up on dispose', async () => {
    const agent = makeAgent('s1')
    const runtime = new CachelineHostRuntime({
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
      agents: { list: () => [agent], get: () => agent },
      sessions: { list: () => [agent.session], get: () => agent.session },
      now: () => 1_000_000,
    })
    await runtime.init()

    const routes = new Map<string, DshConnectionFetchRoute>()
    const bridge = registerCachelineHttpBridge(
      {
        fetch: {
          register(route) {
            routes.set(route.path, route)
            return async () => { routes.delete(route.path) }
          },
        },
      },
      runtime,
      { sseKeepaliveMs: 60_000 },
    )

    expect([...routes.keys()].sort()).toEqual([
      CACHELINE_ROUTES.ACTION,
      CACHELINE_ROUTES.EVENTS,
      CACHELINE_ROUTES.FOCUS,
      CACHELINE_ROUTES.STATE,
    ].sort())

    // GET /api/cacheline/state
    const stateResp = await routes.get(CACHELINE_ROUTES.STATE)!.fetch(new Request('http://localhost/api/cacheline/state'))
    expect(stateResp.status).toBe(200)
    const stateJson = await stateResp.json() as { version: number; sessions: Array<{ sessionId: string }> }
    expect(stateJson.version).toBe(1)
    expect(stateJson.sessions.map(s => s.sessionId)).toEqual(['s1'])

    // POST /api/cacheline/focus (valid & invalid)
    const badFocus = await routes.get(CACHELINE_ROUTES.FOCUS)!.fetch(new Request('http://localhost/api/cacheline/focus', {
      method: 'POST',
      body: JSON.stringify({ focused: 'yes' }),
    }))
    expect(badFocus.status).toBe(400)

    const goodFocus = await routes.get(CACHELINE_ROUTES.FOCUS)!.fetch(new Request('http://localhost/api/cacheline/focus', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 's1', focused: true, visible: true, leaseTtlMs: 20_000 }),
    }))
    expect(goodFocus.status).toBe(200)
    const focusBody = await goodFocus.json() as { ok: boolean; state: { focusedSessionId: string | null } }
    expect(focusBody.ok).toBe(true)
    expect(focusBody.state.focusedSessionId).toBe('s1')

    // POST /api/cacheline/action (invalid sliding override without ttlMs rejected!)
    const badSliding = await routes.get(CACHELINE_ROUTES.ACTION)!.fetch(new Request('http://localhost/api/cacheline/action', {
      method: 'POST',
      body: JSON.stringify({ type: 'set-provider-overrides', overrides: [{ provider: 'relay', ttlKind: 'sliding' }] }),
    }))
    expect(badSliding.status).toBe(400)

    // GET /api/cacheline/events (opening snapshot + backpressured burst coalescing + clean close on dispose)
    const sseController = new AbortController()
    const sseResp = await routes.get(CACHELINE_ROUTES.EVENTS)!.fetch(new Request('http://localhost/api/cacheline/events', {
      signal: sseController.signal,
    }))
    expect(sseResp.headers.get('content-type')).toContain('text/event-stream')
    const reader = sseResp.body!.getReader()
    const decoder = new TextDecoder()

    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(decoder.decode(first.value)).toContain('event: snapshot')

    // Trigger 3 rapid mutations while reader is NOT reading -> backpressure coalesces to latest state!
    await routes.get(CACHELINE_ROUTES.ACTION)!.fetch(new Request('http://localhost/api/cacheline/action', {
      method: 'POST',
      body: JSON.stringify({ type: 'set-mode', mode: 'observe-only' }),
    }))
    await routes.get(CACHELINE_ROUTES.ACTION)!.fetch(new Request('http://localhost/api/cacheline/action', {
      method: 'POST',
      body: JSON.stringify({ type: 'set-mode', mode: 'with-approved-overrides' }),
    }))
    await routes.get(CACHELINE_ROUTES.ACTION)!.fetch(new Request('http://localhost/api/cacheline/action', {
      method: 'POST',
      body: JSON.stringify({ type: 'set-overtime-lock', sessionId: 's1', enabled: true }),
    }))

    // Drain available chunks — latest delivered snapshot must carry both final mutations
    const delivered: string[] = []
    const chunkA = await reader.read()
    if (!chunkA.done && chunkA.value) delivered.push(decoder.decode(chunkA.value))
    // Dispose bridge -> closes SSE stream cleanly and unregisters all 4 routes
    await bridge.dispose()
    while (true) {
      const nextChunk = await reader.read()
      if (nextChunk.done) break
      if (nextChunk.value) delivered.push(decoder.decode(nextChunk.value))
    }
    const combined = delivered.join('')
    expect(combined).toContain('"mode":"with-approved-overrides"')
    expect(combined).toContain('"enabled":true')
    expect(routes.size).toBe(0)

    await runtime.dispose()
  })
})
