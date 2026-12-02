import { describe, expect, it } from 'vitest'
import type { PromptSection } from '@dsh-cacheline/core'
import {
  CachelineHostRuntime,
  type CachelineStateSnapshot,
  type DshAgent,
  type DshAgentStatus,
  type DshStreamChunk,
} from '../src/host/index.js'
import { findCulpritSegmentIndex, findLiveSection, canApproveSection } from '../src/client/selectors.js'
import { createCachelineStore } from '../src/client/store.js'
import { checkSnapshot, isValidSnapshot } from '../src/client/validate.js'
import { FakeTransport, flushMicrotasks } from './client-fixtures.js'

// Contract test: the client's strict ingress validation must accept every snapshot the real Wave A
// host runtime produces (a false rejection would blank the whole UI), and the client selectors must
// read those snapshots the way the host meant them.

function createAgent(sessionId: string): DshAgent {
  const status: DshAgentStatus = 'idle'
  return {
    session: { id: sessionId },
    get status() { return status },
    async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
    async whenIdle() {},
  }
}

async function* chunksOf(chunks: readonly DshStreamChunk[]): AsyncIterable<DshStreamChunk> {
  for (const chunk of chunks) yield chunk
}

async function drain(stream: AsyncIterable<DshStreamChunk>): Promise<void> {
  for await (const _chunk of stream) { /* run the captured request through usage completion */ }
}

function createRuntime() {
  const agent = createAgent('s1')
  let now = 1_000_000
  const runtime = new CachelineHostRuntime({
    agents: { list: () => [agent], get: (id) => (id === 's1' ? agent : undefined) },
    sessions: { list: () => [agent.session], get: (id) => (id === 's1' ? agent.session : undefined) },
    llm: { stream: () => chunksOf([
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 100_000, cacheWriteTokens: 0 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]) },
    isAgentLoopRequest: () => true,
    now: () => now,
  })
  const turn = async (sections: PromptSection[]) => {
    const presentation = { sections, contexts: [], variables: {} }
    await runtime.handleSystemPromptAssemble(presentation, { agent }, async () => presentation)
    now += 1_000
    await drain(runtime.wrapLlmStream({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sessionId: 's1',
      messages: [],
      system: presentation.sections.map((section) => section.text).join('\n\n'),
    }, () => chunksOf([
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 1, cacheWriteTokens: 100_000, cacheReadTokens: 0 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])))
  }
  return { runtime, turn }
}

function legacyWireSnapshot(snapshot: CachelineStateSnapshot): unknown {
  // Protocol v1 before the three additive fields were published.
  const sessions = snapshot.sessions.map(({ recentProbes: _probes, lastTurnAtMs: _turnAt, latestUsage: _usage, ...session }) => session)
  return JSON.parse(JSON.stringify({ ...snapshot, sessions }))
}

describe('client ⇄ host snapshot contract', () => {
  it('accepts real host snapshots through every lifecycle stage', async () => {
    const { runtime, turn } = createRuntime()
    await runtime.init()
    expect(isValidSnapshot(runtime.getSnapshot())).toBe(true)

    const status = { name: 'plugin:status', text: 'branch: main', sourcePlugin: 'git' }
    const clock = { name: 'custom:clock', text: 'now: 10:00', sourcePlugin: 'clock-plugin' }
    const rules = { name: 'tool:bash', text: 'Guidance' }
    await turn([status, clock, rules])
    expect(isValidSnapshot(runtime.getSnapshot())).toBe(true)

    // Second turn removes `custom:clock`: a blame report with a removed culprit.
    await turn([{ ...status, text: 'branch: main' }, rules])
    const snapshot = runtime.getSnapshot()
    expect(checkSnapshot(JSON.parse(JSON.stringify(snapshot)))).toMatchObject({ kind: 'ok' })
    const session = snapshot.sessions[0]!
    const blame = session.latestBlame
    expect(blame).not.toBeNull()
    expect(blame!.culprit?.attribution.sectionName).toBe('custom:clock')
    // The removed culprit is not blamed on whatever now starts at the first differing byte.
    expect(findCulpritSegmentIndex(blame)).toBeNull()
    expect(findLiveSection(session, 'custom:clock', 'clock-plugin')).toBeNull()

    const keepalive = await runtime.handleAction({ type: 'trigger-keepalive', sessionId: 's1' })
    expect(keepalive.ok).toBe(true)
    expect(keepalive.state.sessions[0]).toMatchObject({
      lastTurnAtMs: session.lastTurnAtMs,
      latestUsage: session.latestUsage,
      recentProbes: [{
        atMs: snapshot.generatedAtMs, trigger: 'manual', status: 'success', cacheReadTokens: 100_000,
        costUsd: expect.any(Number), error: null,
      }],
    })
    expect(isValidSnapshot(keepalive.state)).toBe(true)
    expect(checkSnapshot(JSON.parse(JSON.stringify(runtime.getSnapshot())))).toMatchObject({ kind: 'ok' })

    const live = findLiveSection(session, 'plugin:status', 'git')!
    expect(live).not.toBeNull()
    expect(canApproveSection(live, snapshot.policy)).toMatchObject({ eligible: true })
    const approval = await runtime.handleAction({
      type: 'approve-dynamic-section',
      sectionName: live.name,
      sessionId: 's1',
      sourcePlugin: live.sourcePlugin ?? null,
      reviewedRiskLevel: live.risk.level,
      reviewedRiskReasons: live.risk.reasons.map((reason) => reason.code),
    })
    expect(approval).toMatchObject({ ok: true, undoToken: expect.any(String) })
    expect(isValidSnapshot(approval.state)).toBe(true)
    expect(canApproveSection(live, approval.state.policy)).toMatchObject({ eligible: false, reason: 'already-approved' })

    const overrides = await runtime.handleAction({
      type: 'set-provider-overrides',
      overrides: [{ provider: 'anthropic', ttlMs: null, pricing: null, verified: false }],
      expectedPolicyRevision: approval.state.policyRevision,
    })
    expect(overrides.ok).toBe(true)
    expect(isValidSnapshot(overrides.state)).toBe(true)

    const stale = await runtime.handleAction({
      type: 'update-keepalive-config',
      patch: { maxConsecutiveKeepalives: 5 },
      expectedPolicyRevision: approval.state.policyRevision,
    })
    // The client's conflict detector keys off this exact host message.
    expect(stale).toMatchObject({ ok: false, error: expect.stringMatching(/changed concurrently|refresh settings/i) })
    expect(isValidSnapshot(stale.state)).toBe(true)

    const locked = await runtime.handleAction({ type: 'set-overtime-lock', sessionId: 's1', enabled: true, expiresAtMs: 2_000_000 })
    expect(isValidSnapshot(locked.state)).toBe(true)
    await runtime.dispose()
  })

  it('normalizes a pre-upgrade v1 snapshot at the store’s GET, SSE, and action-response entry points', async () => {
    const { runtime, turn } = createRuntime()
    const transport = new FakeTransport()
    const store = createCachelineStore({ transport })
    const normalized = (snapshot: CachelineStateSnapshot) => ({
      ...snapshot,
      sessions: snapshot.sessions.map(session => ({ ...session, recentProbes: [], lastTurnAtMs: null, latestUsage: null })),
    })
    try {
      await runtime.init()
      await turn([{ name: 'plugin:status', text: 'branch: main', sourcePlugin: 'git' }])
      const hydrated = runtime.getSnapshot()
      transport.gets[0]!.deferred.resolve(legacyWireSnapshot(hydrated))
      await flushMicrotasks()
      expect(store.getSnapshot().server).toEqual(normalized(hydrated))
      expect(store.getSnapshot().view).toBe(store.getSnapshot().server)

      await turn([{ name: 'plugin:status', text: 'branch: dev', sourcePlugin: 'git' }])
      const streamed = runtime.getSnapshot()
      transport.source.emit('snapshot', legacyWireSnapshot(streamed))
      expect(store.getSnapshot().server).toEqual(normalized(streamed))
      expect(store.getSnapshot().link.status).toBe('live')

      const action = { type: 'set-overtime-lock', sessionId: 's1', enabled: true, expiresAtMs: 2_000_000 } as const
      const pending = store.dispatch(action)
      const response = await runtime.handleAction(action)
      transport.posts[0]!.deferred.resolve({ ...response, state: legacyWireSnapshot(response.state) })
      expect(await pending).toEqual({ ok: true })
      expect(store.getSnapshot().server).toEqual(normalized(response.state))
      expect(store.getSnapshot().view).toEqual(normalized(response.state))
    } finally {
      store.dispose()
      await runtime.dispose()
    }
  })
})
