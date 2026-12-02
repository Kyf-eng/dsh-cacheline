import { describe, expect, it, vi } from 'vitest'
import {
  CachelineHostRuntime,
  CACHELINE_ROUTES,
  registerCachelineHttpBridge,
  type CachelineStateSnapshot,
  type DshAgent,
  type DshConnectionFetchRoute,
  type DshLlmRuntime,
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

async function setup(stream: DshLlmRuntime['stream'] = () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }])) {
  const agent = makeAgent('s1')
  const runtime = new CachelineHostRuntime({
    llm: { stream },
    agents: { list: () => [agent], get: () => agent },
    sessions: { list: () => [agent.session], get: () => agent.session },
    now: () => 1_000_000,
    isAgentLoopRequest: () => true,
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
  const post = (path: string, payload: unknown) => routes.get(path)!.fetch(new Request('http://localhost' + path, {
    method: 'POST', body: JSON.stringify(payload),
  }))
  return { runtime, agent, bridge, routes, post }
}

describe('Cacheline HTTP & SSE bridge', () => {
  it('serves GET state, validates POST focus & action, streams SSE snapshots, coalesces under backpressure, and cleans up on dispose', async () => {
    const { runtime, bridge, routes } = await setup()

    expect([...routes.keys()].sort()).toEqual([
      CACHELINE_ROUTES.ACTION,
      CACHELINE_ROUTES.EVENTS,
      CACHELINE_ROUTES.FOCUS,
      CACHELINE_ROUTES.STATE,
    ].sort())

    // GET /api/cacheline/state
    const stateResp = await routes.get(CACHELINE_ROUTES.STATE)!.fetch(new Request('http://localhost/api/cacheline/state'))
    expect(stateResp.status).toBe(200)
    const stateJson = await stateResp.json() as CachelineStateSnapshot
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
    expect(await goodFocus.json()).toEqual({ ok: true, focusedSessionId: 's1', expiresAtMs: 1_020_000, revision: stateJson.revision + 1 })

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
      body: JSON.stringify({ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs: 900_000 }),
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
    expect(combined).toContain('"expiresAtMs":1900000')
    expect(routes.size).toBe(0)

    await runtime.dispose()
  })

  it('never includes adapter request text in serialized SSE, GET state, or the action response', async () => {
    const canary = 'SECRET_PROMPT_CANARY_98765'
    const { runtime, bridge, routes, post } = await setup(({ system }) => {
      throw new Error(`Upstream error reading request: ${system}`)
    })
    try {
      const turn = runtime.wrapLlmStream({
        provider: 'anthropic', model: 'claude-sonnet-4-5', sessionId: 's1', messages: [], system: canary,
      }, () => chunksOf([
        { type: 'usage', usage: { inputTokens: 0, outputTokens: 1, cacheWriteTokens: 100_000, cacheReadTokens: 0 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ]))
      for await (const _chunk of turn) { /* capture the request and usage for the probe */ }

      const events = await routes.get(CACHELINE_ROUTES.EVENTS)!.fetch(new Request('http://localhost' + CACHELINE_ROUTES.EVENTS))
      const reader = events.body!.getReader()
      const decoder = new TextDecoder()
      const nextFrame = async () => decoder.decode((await reader.read()).value)
      const frames = [await nextFrame()]
      const response = await post(CACHELINE_ROUTES.ACTION, { type: 'trigger-keepalive', sessionId: 's1' })
      const action = await response.json()
      expect(action).toMatchObject({
        ok: false, error: 'Keepalive probe failed',
        state: { sessions: [{ lastProbeError: 'Keepalive probe failed', recentProbes: [{ error: 'Keepalive probe failed' }] }] },
      })
      expect(JSON.stringify(action)).not.toContain(canary)

      frames.push(await nextFrame())
      if (!frames.at(-1)?.includes('"lastProbeError":"Keepalive probe failed"')) frames.push(await nextFrame())
      const wire = frames.join('')
      expect(wire).toContain('"lastProbeError":"Keepalive probe failed"')
      expect(wire).toContain('"error":"Keepalive probe failed"')
      expect(wire).not.toContain(canary)
      const snapshot = await routes.get(CACHELINE_ROUTES.STATE)!.fetch(new Request('http://localhost' + CACHELINE_ROUTES.STATE))
      expect(await snapshot.text()).not.toContain(canary)
    } finally {
      await bridge.dispose()
      await runtime.dispose()
    }
  })

  it('returns lightweight acks and emits SSE only when effective focus changes', async () => {
    const { runtime, bridge, routes, post } = await setup()
    const response = await routes.get(CACHELINE_ROUTES.EVENTS)!.fetch(new Request('http://localhost' + CACHELINE_ROUTES.EVENTS))
    const reader = response.body!.getReader()
    const nextSnapshot = async (): Promise<CachelineStateSnapshot> => {
      const { value } = await reader.read()
      return JSON.parse(new TextDecoder().decode(value).split('data: ')[1]!)
    }
    const initial = await nextSnapshot()
    const send = async (ownerId: string, generation: number, focused: boolean, sessionId: string | null = 's1', leaseTtlMs = 8_000) =>
      (await post(CACHELINE_ROUTES.FOCUS, { sessionId, focused, visible: focused, ownerId, generation, leaseTtlMs })).json()
    const claim = await send('a', 1, true)
    expect(claim).toEqual({ ok: true, focusedSessionId: 's1', expiresAtMs: 1_008_000, revision: initial.revision + 1 })
    expect(await nextSnapshot()).toMatchObject({ focusedSessionId: 's1', revision: claim.revision, hostInstanceId: initial.hostInstanceId })
    const getSnapshot = vi.spyOn(runtime, 'getSnapshot')
    const renewed = { ...claim, expiresAtMs: 1_015_000 }
    expect(await send('a', 2, true, 's1', 15_000)).toEqual(renewed)
    expect(await send('b', 5, true, 's1', 15_000)).toEqual(renewed)
    expect(await send('a', 3, false, null)).toEqual(renewed)
    expect(await send('b', 4, false)).toEqual(renewed)
    expect(getSnapshot).not.toHaveBeenCalled()
    expect(await send('b', 6, false)).toEqual({ ok: true, focusedSessionId: null, expiresAtMs: null, revision: claim.revision + 1 })
    expect(await nextSnapshot()).toMatchObject({ focusedSessionId: null, revision: claim.revision + 1 })
    await reader.cancel()
    await bridge.dispose()
    await runtime.dispose()
  })

  it('validates review metadata, Undo, contributor-scoped revocation, owner sequences and settings revisions at ingress', async () => {
    const { runtime, agent, bridge, post } = await setup()
    const focus = { sessionId: 's1', focused: true, visible: true }
    for (const fields of [{ ownerId: '  ' }, { ownerId: 2 }, { generation: -1 }, { generation: 1.1 }, { generation: 2 ** 53 }]) {
      expect((await post(CACHELINE_ROUTES.FOCUS, { ...focus, ...fields })).status).toBe(400)
    }
    const approve = { type: 'approve-dynamic-section', sectionName: 'live', sessionId: 's1', sourcePlugin: 'one' }
    const config = { type: 'update-keepalive-config', patch: { minCachedTokens: 1 } }
    const overrides = { type: 'set-provider-overrides', overrides: [{ verified: false, ttlMs: null, pricing: null }] }
    for (const payload of [
      { ...approve, reviewedRiskLevel: 'critical' }, { ...approve, reviewedRiskReasons: ['unclassified'] },
      { ...approve, reviewedRiskLevel: 'low', reviewedRiskReasons: ['typo'] }, { ...approve, sessionId: '' },
      { ...approve, switchModeTo: 'observe-only' }, { ...approve, sourcePlugin: {} },
      { type: 'undo-approval', undoToken: '' }, { type: 'revoke-dynamic-section', sectionName: 'live', sourcePlugin: 0 },
      { ...config, expectedPolicyRevision: '1' }, { ...overrides, expectedPolicyRevision: -1 },
      ...[null, -1, '900000'].map(durationMs => ({ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs })),
    ]) {
      expect(await (await post(CACHELINE_ROUTES.ACTION, payload)).json()).toEqual({ ok: false, error: 'Invalid Cacheline action' })
    }
    const action = async (payload: unknown) => (await post(CACHELINE_ROUTES.ACTION, payload)).json()
    const assemble = async (sections: { name: string; sourcePlugin: string; text: string }[]) => {
      const prompt = { sections, contexts: [], variables: {} }
      await runtime.handleSystemPromptAssemble(prompt, { agent }, async () => prompt)
    }
    await assemble([{ name: 'live', sourcePlugin: 'one', text: 'You should stop.' }])
    const a = await action({ ...approve, reviewedRiskLevel: 'medium', reviewedRiskReasons: ['directive-language'], switchModeTo: 'with-approved-overrides' })
    expect(a.ok).toBe(true)
    expect((await action({ type: 'undo-approval', undoToken: a.undoToken })).state.policy.mode).toBe('safe-context-only')
    await assemble(['one', 'two'].map(sourcePlugin => ({ name: 'live', sourcePlugin, text: 'branch: main' })))
    expect((await action(approve)).ok).toBe(true)
    expect((await action({ ...approve, sourcePlugin: 'two' })).ok).toBe(true)
    const revoked = await action({ type: 'revoke-dynamic-section', sectionName: 'live', sourcePlugin: 'one' })
    expect(revoked.state.policy.approvedSectionRules.map((rule: { sourcePlugin: string }) => rule.sourcePlugin)).toEqual(['two'])
    const expectedPolicyRevision = revoked.state.policyRevision
    const saved = await action({ ...overrides, expectedPolicyRevision })
    expect(saved.state.policy.providerOverrides).toEqual(overrides.overrides)
    expect(await action({ ...config, expectedPolicyRevision })).toMatchObject({ ok: false, error: 'Policy changed concurrently; please refresh settings before saving.' })
    expect((await action({ ...config, expectedPolicyRevision: saved.state.policyRevision })).ok).toBe(true)
    await bridge.dispose()
    await runtime.dispose()
  })
})
