import { describe, expect, it } from 'vitest'
import type { PromptSection } from '@dsh-cacheline/core'
import {
  CachelineHostRuntime,
  type DshAgent,
  type DshAgentStatus,
  type DshStreamChunk,
} from '../src/host/index.js'
import { findCulpritSegmentIndex, findLiveSection, canApproveSection } from '../src/client/selectors.js'
import { checkSnapshot, isValidSnapshot } from '../src/client/validate.js'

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
    llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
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
})
