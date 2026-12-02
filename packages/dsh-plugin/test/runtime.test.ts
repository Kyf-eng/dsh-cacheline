import { describe, expect, it, vi } from 'vitest'
import { computeTokenCostUsd, resolveProviderProfile, type PromptSection, type ProviderProfile, type TokenUsage } from '@dsh-cacheline/core'
import {
  apply,
  CachelineHostRuntime,
  CACHELINE_KEEPALIVE_PURPOSE,
  type CachelineActionPayload,
  type CachelineHostRuntimeOptions,
  type DshAgent,
  type DshAgentStatus,
  type DshCordisFiber,
  type DshFinishReason,
  type DshGenerateOptions,
  type DshHostContext,
  type DshKvUnit,
  type DshPromptPresentation,
  type DshStreamChunk,
  type ProbeSettledEvent,
  type SessionProbeLogEntry,
} from '../src/host/index.js'

const PROMPT_CANARY = 'SECRET_PROMPT_CANARY_98765'

function createMockAgent(sessionId: string, initialStatus: DshAgentStatus = 'idle'): DshAgent & { setStatus(s: DshAgentStatus): void } {
  let status: DshAgentStatus = initialStatus
  return {
    session: { id: sessionId },
    get status() { return status },
    setStatus(next: DshAgentStatus) { status = next },
    async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (status === 'running') throw new Error('Agent is busy')
      const controller = new AbortController()
      return task(controller.signal)
    },
    async whenIdle() {},
  }
}

function createMemoryStorage(options?: { failFirstOpen?: boolean; beforeWrite?: (value: unknown) => void | Promise<void> }): {
  service: NonNullable<DshHostContext['storage']>
  readGlobal: () => unknown
  closed: () => boolean
  openAttempts: () => number
} {
  let globalVal: unknown = null
  let isClosed = false
  let attempts = 0
  let shouldFail = options?.failFirstOpen ?? false
  const unit: DshKvUnit = {
    async loadAll() { return { tables: {}, global: globalVal } },
    async putRecord() {},
    async deleteRecord() {},
    async setGlobal(value) {
      await options?.beforeWrite?.(value)
      globalVal = structuredClone(value)
    },
    async close() { isClosed = true },
  }
  return {
    service: {
      backend: {
        get: (name) => name === 'json' ? {
          kv: {
            open: async () => {
              attempts++
              if (shouldFail) {
                shouldFail = false
                throw new Error('Transient KV open failure')
              }
              return unit
            },
          },
        } : undefined,
      },
    },
    readGlobal: () => globalVal,
    closed: () => isClosed,
    openAttempts: () => attempts,
  }
}

async function* chunksOf(chunks: readonly DshStreamChunk[]): AsyncIterable<DshStreamChunk> {
  for (const chunk of chunks) yield chunk
}

function setup(options: Partial<CachelineHostRuntimeOptions> = {}) {
  const agent = createMockAgent('s1')
  const runtime = new CachelineHostRuntime({
    agents: { list: () => [agent], get: id => id === 's1' ? agent : undefined },
    sessions: { list: () => [agent.session], get: id => id === 's1' ? agent.session : undefined },
    llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
    isAgentLoopRequest: () => true,
    now: () => 1_000_000,
    ...options,
  })
  const assemble = async (sections: PromptSection[], variables: Record<string, string> = {}) => {
    const presentation = { sections, contexts: [], variables }
    await runtime.handleSystemPromptAssemble(presentation, { agent }, async () => presentation)
    return presentation.sections.map(section => section.name)
  }
  const stream = (system: string) => runtime.wrapLlmStream({
    provider: 'anthropic', model: 'claude-sonnet-4-5', sessionId: 's1', messages: [], system,
  }, () => chunksOf([
    { type: 'usage', usage: { inputTokens: 0, outputTokens: 1, cacheWriteTokens: 100_000, cacheReadTokens: 0 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]))
  return { agent, runtime, assemble, stream }
}

async function consume(stream: AsyncIterable<DshStreamChunk>): Promise<void> {
  for await (const _chunk of stream) { /* drain the captured request through usage completion */ }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('session presentation fields', () => {
  it('reports the capture timestamp and sanitized usage of the latest turn', async () => {
    let now = 1_000_000
    const { runtime } = setup({ now: () => now })
    const view = () => runtime.getSnapshot('s1').sessions[0]!
    const capture = (usage?: TokenUsage) => runtime.wrapLlmStream({
      provider: 'anthropic', model: 'claude-sonnet-4-5', sessionId: 's1', messages: [],
    }, async function* (): AsyncIterable<DshStreamChunk> {
      if (usage) yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    await runtime.init()
    try {
      expect(view()).toMatchObject({ lastTurnAtMs: null, latestUsage: null, recentProbes: [] })

      const expectedUsage = {
        inputTokens: 5, outputTokens: 2, cacheReadTokens: 20, cacheWriteTokens: 0, totalTokens: 27, reasoningTokens: 1,
      }
      const rawUsage = { ...expectedUsage, prompt: 'private text', metadata: { route: 'adapter' }, extraTokens: 9 }
      const first = capture(rawUsage)[Symbol.asyncIterator]()
      expect(view()).toMatchObject({ lastTurnAtMs: 1_000_000, latestUsage: null })
      now += 1_000
      try {
        expect(await first.next()).toMatchObject({ value: { type: 'usage' }, done: false })
        expect(view().latestUsage).toBeNull()
        await first.next()
        expect((await first.next()).done).toBe(true)
      } finally {
        await first.return?.()
      }
      expect(view().lastTurnAtMs).toBe(1_000_000)
      expect(view().latestUsage).toStrictEqual(expectedUsage)

      const second = capture({ ...expectedUsage, cacheReadTokens: NaN, cacheWriteTokens: -1, totalTokens: Infinity })
      expect(view()).toMatchObject({ lastTurnAtMs: 1_001_000, latestUsage: null })
      await consume(second)
      expect(view().latestUsage).toStrictEqual({ inputTokens: 5, outputTokens: 2, reasoningTokens: 1 })

      for (const usage of [undefined, { ...expectedUsage, inputTokens: -1 }, { ...expectedUsage, outputTokens: NaN }]) {
        now += 1_000
        await consume(capture(usage))
        expect(view()).toMatchObject({ lastTurnAtMs: now, latestUsage: null })
      }
    } finally {
      await runtime.dispose()
    }
  })

  it('records auto and manual probe outcomes in settlement order and keeps the newest eight through ledger resets', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    let reason: DshFinishReason = { kind: 'stop' }
    const { runtime, stream } = setup({
      now: Date.now,
      llm: {
        stream: () => {
          const finish = { type: 'finish', reason } as const
          return chunksOf(reason.kind === 'aborted' ? [finish] : [
            { type: 'usage', usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 100_000, cacheWriteTokens: 0 } },
            finish,
          ])
        },
      },
    })
    const view = () => runtime.getSnapshot('s1').sessions[0]!
    try {
      await runtime.init()
      await consume(stream('Stable prompt'))
      expect((await runtime.handleAction({ type: 'set-overtime-lock', sessionId: 's1', enabled: true })).ok).toBe(true)
      const dueAtMs = view().evaluation.dueAtMs!
      await vi.advanceTimersByTimeAsync(dueAtMs - Date.now())
      const autoEntry: SessionProbeLogEntry = {
        atMs: dueAtMs, trigger: 'auto', status: 'success', cacheReadTokens: 100_000,
        costUsd: view().ledger.keepaliveSpendUsd, error: null,
      }
      expect(view().recentProbes).toStrictEqual([autoEntry])
      expect(view()).toMatchObject({ lastProbeAtMs: dueAtMs, lastProbeError: null })

      const runManual = async (finishReason: DshFinishReason) => {
        reason = finishReason
        await vi.advanceTimersByTimeAsync(1)
        // A fresh conversation turn gives each manual probe its own keepalive budget.
        await consume(stream('Stable prompt'))
        return runtime.handleAction({ type: 'trigger-keepalive', sessionId: 's1' })
      }
      for (let index = 0; index < 6; index++) expect((await runManual({ kind: 'stop' })).ok).toBe(true)
      const failed = await runManual({ kind: 'error', failure: { message: `Upstream failed reading ${PROMPT_CANARY}` } })
      expect(failed).toMatchObject({
        ok: false, error: 'Keepalive probe failed',
        state: { sessions: [{ lastProbeError: 'Keepalive probe failed' }] },
      })
      expect(JSON.stringify(failed)).not.toContain(PROMPT_CANARY)
      expect(JSON.stringify(runtime.getSnapshot())).not.toContain(PROMPT_CANARY)
      expect(view().recentProbes.at(-1)).toStrictEqual(autoEntry)
      expect(await runManual({ kind: 'aborted', failure: { message: 'Cancelled' } })).toMatchObject({
        ok: false, error: 'Keepalive probe aborted',
      })

      const recentProbes = view().recentProbes
      expect(recentProbes).toStrictEqual([
        { atMs: dueAtMs + 8, trigger: 'manual', status: 'aborted', cacheReadTokens: null, costUsd: null, error: 'Keepalive probe aborted' },
        { ...autoEntry, atMs: dueAtMs + 7, trigger: 'manual', status: 'error', error: 'Keepalive probe failed' },
        ...Array.from({ length: 6 }, (_, index) => ({ ...autoEntry, atMs: dueAtMs + 6 - index, trigger: 'manual' })),
      ])
      expect(view()).toMatchObject({ lastProbeAtMs: dueAtMs + 8, lastProbeError: 'Keepalive probe aborted', ledger: { probes: 9 } })
      runtime.handleSessionEvent({ id: 's2' }, { type: 'turn/start' })
      expect(runtime.getSnapshot('s2').sessions[0]?.recentProbes).toStrictEqual([])
      for (const action of [{ type: 'reset-ledger', sessionId: 's1' }, { type: 'reset-ledger' }] as const) {
        expect((await runtime.handleAction(action)).ok).toBe(true)
        expect(view().ledger.probes).toBe(0)
        expect(view().recentProbes).toStrictEqual(recentProbes)
      }
    } finally {
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  const pricing = { inputRate: 2, outputRate: 10, cacheReadRate: 1, cacheWriteRate: 3 }
  const profile = { ...resolveProviderProfile('anthropic', 'claude-sonnet-4-5'), verified: true, pricing }
  const withoutWrites = { inputTokens: 8, outputTokens: 2, cacheReadTokens: 90 }
  const complete = { ...withoutWrites, cacheWriteTokens: 2 }

  it.each<[string, ProviderProfile, TokenUsage | undefined, number | null, number | null]>([
    ['verified rates and complete usage', profile, complete, 0.000132, 90],
    ['explicit zero usage', profile, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, 0, 0],
    ['unverified rates', { ...profile, verified: false }, complete, null, 90],
    ['missing pricing', { ...profile, pricing: null }, complete, null, 90],
    ['unreported usage', profile, undefined, null, null],
    ['missing separately billed writes', profile, withoutWrites, null, 90],
    ['invalid separately billed writes', profile, { ...complete, cacheWriteTokens: NaN }, null, 90],
    ['unreported cache reads', profile, { ...complete, cacheReadTokens: undefined }, null, null],
    ['negative cache reads', profile, { ...complete, cacheReadTokens: -1 }, null, null],
    ['invalid inputs', profile, { ...complete, inputTokens: NaN }, null, 90],
    ['invalid outputs', profile, { ...complete, outputTokens: Infinity }, null, 90],
    ['overflow in the calculated cost', profile, { ...complete, inputTokens: Number.MAX_VALUE }, null, 90],
    ['OpenAI implicit cache writes', { ...resolveProviderProfile('openai', 'gpt-5'), verified: true, pricing }, withoutWrites, 0.000126, 90],
    ['a zero write rate', { ...profile, pricing: { ...pricing, cacheWriteRate: 0 } }, withoutWrites, 0.000126, 90],
  ])('reports cache reads and cost with %s', async (_label, probeProfile, usage, costUsd, cacheReadTokens) => {
    const { runtime } = setup()
    await runtime.init()
    try {
      // Exercise settlement directly, including profiles the scheduler will never admit.
      runtime['recordProbe']({
        sessionId: 's1', sessionIncarnation: runtime['sessions'].get('s1')!.incarnation,
        profile: probeProfile, generation: 0, manual: true, status: 'success',
        startedAtMs: 999_990, settledAtMs: 1_000_000, usage,
      })
      expect(runtime.getSnapshot().sessions[0]?.recentProbes).toStrictEqual([{
        atMs: 1_000_000, trigger: 'manual', status: 'success', error: null, cacheReadTokens, costUsd,
      }])
    } finally {
      await runtime.dispose()
    }
  })

  it('keeps older-generation probe results for live sessions and drops the history on disposal', async () => {
    const { agent, runtime, stream } = setup()
    await runtime.init()
    try {
      await consume(stream('First turn'))
      await consume(stream('Newer turn'))
      const event: ProbeSettledEvent = {
        sessionId: 's1', sessionIncarnation: runtime['sessions'].get('s1')!.incarnation,
        profile, generation: 1, manual: true, status: 'error', error: 'Keepalive probe failed',
        startedAtMs: 999_990, settledAtMs: 1_000_000,
      }
      runtime['recordProbe'](event)
      expect(runtime.getSnapshot().sessions[0]).toMatchObject({
        latestGeneration: 2, lastProbeAtMs: null, lastProbeError: null,
        recentProbes: [{ atMs: event.settledAtMs, status: 'error', error: 'Keepalive probe failed' }],
      })
      runtime.handleSessionDisposed(agent.session)
      runtime['recordProbe'](event)
      expect(runtime.getSnapshot().sessions).toStrictEqual([])
      await consume(stream('Recreated session'))
      expect(runtime.getSnapshot().sessions[0]?.recentProbes).toStrictEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it('accounts for a late probe without publishing its history into a replacement session with the same generation', async () => {
    const started = deferred()
    const release = deferred()
    const usage = { inputTokens: 0, outputTokens: 1, cacheReadTokens: 100_000, cacheWriteTokens: 0 }
    const { runtime, agent, stream } = setup({
      llm: {
        async *stream() {
          started.resolve()
          await release.promise
          yield { type: 'usage', usage }
          yield { type: 'finish', reason: { kind: 'error', failure: { message: PROMPT_CANARY } } }
        },
      },
    })
    await runtime.init()
    try {
      await consume(stream('Original session'))
      expect(runtime.getSnapshot('s1').sessions[0]?.latestGeneration).toBe(1)
      const lateProbe = runtime.handleAction({ type: 'trigger-keepalive', sessionId: 's1' })
      await started.promise
      runtime.handleSessionDisposed(agent.session)
      await consume(stream('Replacement session'))
      expect(runtime.getSnapshot('s1').sessions[0]?.latestGeneration).toBe(1)
      release.resolve()

      const result = await lateProbe
      expect(result).toMatchObject({ ok: false, error: 'Keepalive probe failed' })
      expect(result.state.sessions[0]).toMatchObject({
        recentProbes: [], lastProbeAtMs: null, lastProbeError: null,
        ledger: { probes: 1 },
      })
      expect(result.state.globalLedger.keepaliveSpendUsd).toBeCloseTo(0.030015, 10)
    } finally {
      release.resolve()
      await runtime.dispose()
    }
  })

  it('uses the admitted probe rates for history, ledger, and the spend budget after an override changes', async () => {
    const pricingA = { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 }
    const pricingB = { inputRate: 8, outputRate: 50, cacheReadRate: 2, cacheWriteRate: 12 }
    const start = deferred()
    const release = deferred()
    const usage = { inputTokens: 0, outputTokens: 1, cacheReadTokens: 100_000, cacheWriteTokens: 0 }
    const { runtime, stream } = setup({
      config: { providerOverrides: [{ provider: 'anthropic', pricing: pricingA }] },
      llm: {
        async *stream() {
          start.resolve()
          await release.promise
          yield { type: 'usage', usage }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    })
    await runtime.init()
    try {
      await consume(stream('Keepalive prefix'))
      const ping = { type: 'trigger-keepalive', sessionId: 's1' } as const
      const firstProbe = runtime.handleAction(ping)
      await start.promise
      const changed = await runtime.handleAction({
        type: 'set-provider-overrides', overrides: [{ provider: 'anthropic', pricing: pricingB }],
      })
      expect(changed).toMatchObject({ ok: true, state: { sessions: [{ profile: { pricing: pricingB } }] } })
      release.resolve()

      const first = await firstProbe
      const costA = computeTokenCostUsd(usage, pricingA)!
      const costB = computeTokenCostUsd(usage, pricingB)!
      expect(first.ok).toBe(true)
      expect(first.state.sessions[0]!.recentProbes[0]?.costUsd).toBeCloseTo(costA, 10)
      expect(first.state.sessions[0]!.ledger.keepaliveSpendUsd).toBeCloseTo(costA, 10)
      expect(first.state.globalLedger.keepaliveSpendUsd).toBeCloseTo(costA, 10)
      const budget = first.state.sessions[0]!.manualProbe.economics!
      expect(budget.nextProbeCostUsd).toBeCloseTo(costB, 10)
      expect(budget.projectedSpendUsd).toBeCloseTo(costA + costB, 10)

      const second = await runtime.handleAction(ping)
      expect(second.ok).toBe(true)
      expect(second.state.sessions[0]!.recentProbes.map(probe => probe.costUsd)).toEqual([costB, costA])
      expect(second.state.sessions[0]!.ledger.keepaliveSpendUsd).toBeCloseTo(costA + costB, 10)
      expect(second.state.globalLedger.keepaliveSpendUsd).toBeCloseTo(costA + costB, 10)
    } finally {
      release.resolve()
      await runtime.dispose()
    }
  })

  it('accounts for an in-flight turn with the admitted rates while later turns use a changed override', async () => {
    const pricingA = { inputRate: 2, outputRate: 10, cacheReadRate: 1, cacheWriteRate: 3 }
    const pricingB = { inputRate: 8, outputRate: 30, cacheReadRate: 2, cacheWriteRate: 12 }
    const start = deferred()
    const release = deferred()
    const usage = { inputTokens: 0, outputTokens: 1, cacheReadTokens: 100_000, cacheWriteTokens: 50_000 }
    const { runtime, stream } = setup({ config: { providerOverrides: [{ provider: 'anthropic', pricing: pricingA }] } })
    const view = () => runtime.getSnapshot('s1').sessions[0]!
    const capture = (system: string) => consume(runtime.wrapLlmStream({
      provider: 'anthropic', model: 'claude-sonnet-4-5', sessionId: 's1', messages: [], system,
    }, async function* () {
      start.resolve()
      await release.promise
      yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }))
    await runtime.init()
    try {
      await consume(stream('Original prompt with a long prefix'))
      expect((await runtime.handleAction({ type: 'reset-ledger' })).ok).toBe(true)
      const inFlight = capture('Changed prompt with a long prefix')
      await start.promise
      const admittedWasteUsd = view().latestBlame?.estimatedWastedUsd
      expect(admittedWasteUsd).toBeGreaterThan(0)
      const changed = await runtime.handleAction({
        type: 'set-provider-overrides', overrides: [{ provider: 'anthropic', pricing: pricingB }],
      })
      expect(changed.ok).toBe(true)
      release.resolve()
      await inFlight
      expect(view()).toMatchObject({
        profile: { pricing: pricingB },
        latestUsage: usage,
        latestBlame: { estimatedWastedUsd: admittedWasteUsd, providerHitRate: 100_000 / 150_000 },
        ledger: { turns: 1, readDiscountUsd: 0.1, writePremiumUsd: 0.05 },
      })
      await capture('Later prompt using the new override')
      const ledger = view().ledger
      expect(ledger.turns).toBe(2)
      expect(ledger.readDiscountUsd).toBeCloseTo(0.7, 10)
      expect(ledger.writePremiumUsd).toBeCloseTo(0.25, 10)
    } finally {
      release.resolve()
      await runtime.dispose()
    }
  })
})

describe('CachelineHostRuntime', () => {
  it('compiles only reviewed signatures and rejects a stale review or contributor before committing', async () => {
    const { runtime, assemble, stream } = setup()
    await runtime.init()
    const name = 'plugin:status'
    const present = (text: string, sourcePlugin = 'git') => assemble([
      { name, text, sourcePlugin }, { name: 'tool:bash', text: 'Guidance' },
    ])
    await present('branch: main')
    await consume(stream('branch: main\n\nGuidance'))
    const review = {
      type: 'approve-dynamic-section', sectionName: name, sessionId: 's1', sourcePlugin: 'git',
      reviewedRiskLevel: 'low', reviewedRiskReasons: ['declarative-context'], switchModeTo: 'with-approved-overrides',
    } as const
    const approval = await runtime.handleAction(review)
    expect(approval).toMatchObject({ ok: true, undoToken: expect.any(String), state: { policy: {
      mode: 'with-approved-overrides', approvedDynamicSections: [name], approvedSectionRules: [{
        sectionName: name, sourcePlugin: 'git', approvedRiskLevel: 'low', approvedRiskReasons: ['declarative-context'],
      }],
    } } })
    expect(await present('branch: feature')).toEqual(['tool:bash', name])
    // If another template fails to expand, the host cannot validate the rendered order safely.
    expect(await assemble([
      { name, text: 'branch: {{branch}}', sourcePlugin: 'git' }, { name: 'tool:bash', text: 'Use {{unavailable}}' },
    ], { branch: 'You MUST stop.' })).toEqual([name, 'tool:bash'])
    for (const [text, source] of [['You MUST never skip tests.', 'git'], ['branch: main', 'replacement']] as const) {
      expect(await present(text, source)).toEqual([name, 'tool:bash'])
      // The newest assembly supersedes the low-risk last captured turn for review.
      expect(await runtime.handleAction(review)).toMatchObject({
        ok: false, error: 'Section risk or contributor changed since review; inspect again before approving.',
        state: { policy: approval.state.policy, policyRevision: approval.state.policyRevision },
      })
    }
    await present('You must stop.', 'git')
    const high = { ...review, reviewedRiskLevel: 'high', reviewedRiskReasons: ['imperative-rule', 'imperative-rule'] } as const
    expect((await runtime.handleAction(high)).state.policy.approvedSectionRules[0]?.approvedRiskReasons).toEqual(['imperative-rule'])
    expect(await present('You must stop.')).toEqual(['tool:bash', name])
    expect(await present('You must avoid delays.')).toEqual([name, 'tool:bash'])
    expect((await runtime.handleAction(high)).ok).toBe(false)
    await runtime.dispose()
  })

  it('rejects approvals of absent sections, mismatched contributors, and immovable sections', async () => {
    const { runtime, assemble } = setup()
    await runtime.init()
    const approve = (sectionName: string) => runtime.handleAction({ type: 'approve-dynamic-section', sectionName })
    try {
      const initialPolicy = runtime.getSnapshot().policy
      const name = 'context'
      await assemble([{ name, sourcePlugin: 'one', text: 'You must stop.' }])
      const otherAgent = createMockAgent('s2')
      const otherPrompt = { sections: [{ name: 'other', text: 'branch: main' }], contexts: [], variables: {} }
      await runtime.handleSystemPromptAssemble(otherPrompt, { agent: otherAgent }, async () => otherPrompt)
      const review = {
        type: 'approve-dynamic-section', sectionName: name, sessionId: 's1', sourcePlugin: 'one',
        reviewedRiskLevel: 'high', reviewedRiskReasons: ['imperative-rule'], switchModeTo: 'with-approved-overrides',
      } as const
      expect(await runtime.handleAction({ ...review, sessionId: 's2' })).toMatchObject({
        ok: false, error: expect.stringMatching(/no live section.*requested session/i), state: { policy: initialPolicy },
      })
      expect(await runtime.handleAction({ ...review, sourcePlugin: 'unseen' })).toMatchObject({
        ok: false, error: expect.stringMatching(/contributor changed/i), state: { policy: initialPolicy },
      })
      await assemble([{ name: 'other', text: 'branch: main' }])
      expect(await approve(name)).toMatchObject({ ok: false, error: expect.stringMatching(/no live section/i) })
      expect(await runtime.handleAction(review)).toMatchObject({
        ok: false, error: expect.stringMatching(/no live section/i), state: { policy: initialPolicy },
      })
      for (const [section, code] of [
        [{ name: 'absolute', complete: true }, 'complete-section'],
        [{ name: 'plan:policy' }, 'protected-anchor'],
        [{ name: 'tool:terminal' }, 'instruction-section'],
      ] as const) {
        await assemble([{ ...section, text: 'Stable' }])
        expect(await runtime.handleAction({ ...review, sectionName: section.name, sourcePlugin: null, reviewedRiskReasons: [code] }))
          .toMatchObject({ ok: false, error: expect.stringMatching(/immovable/i), state: { policy: initialPolicy } })
      }
    } finally {
      await runtime.dispose()
    }
  })

  it('requires risk coverage for medium and high sections and scopes approvals and revokes by contributor', async () => {
    const { runtime, assemble } = setup()
    await runtime.init()
    const name = 'shared'
    const request = { type: 'approve-dynamic-section', sectionName: name, sessionId: 's1' } as const
    try {
      await assemble([{ name, text: 'You should stop.' }])
      expect(await runtime.handleAction(request)).toMatchObject({ ok: false, error: expect.stringMatching(/requires risk review/i) })
      expect(await runtime.handleAction({ ...request, reviewedRiskLevel: 'medium' })).toMatchObject({
        ok: false, error: expect.stringMatching(/requires risk review/i),
      })
      expect(await runtime.handleAction({ ...request, reviewedRiskLevel: 'medium', reviewedRiskReasons: ['directive-language'] }))
        .toMatchObject({ ok: true })
      const highText = 'You must avoid changing the above.'
      const reasons = ['directive-language', 'imperative-rule', 'positional-reference'] as const
      await assemble(['one', 'two'].map(sourcePlugin => ({ name, sourcePlugin, text: highText })))
      expect(await runtime.handleAction(request)).toMatchObject({ ok: false, error: expect.stringMatching(/multiple contributors/i) })
      for (const sourcePlugin of ['one', 'two']) {
        const scoped = { ...request, sourcePlugin, switchModeTo: 'with-approved-overrides' } as const
        expect(await runtime.handleAction(scoped)).toMatchObject({
          ok: false, error: expect.stringMatching(/requires risk review/i), state: { policy: { mode: 'safe-context-only' } },
        })
        expect(await runtime.handleAction({ ...scoped, reviewedRiskLevel: 'medium', reviewedRiskReasons: reasons }))
          .toMatchObject({ ok: false, error: expect.stringMatching(/risk.*changed/i) })
        expect(await runtime.handleAction({ ...scoped, reviewedRiskLevel: 'high', reviewedRiskReasons: ['imperative-rule'] }))
          .toMatchObject({ ok: false, error: expect.stringMatching(/risk.*changed/i) })
        const added = await runtime.handleAction({ ...request, sourcePlugin, reviewedRiskLevel: 'high', reviewedRiskReasons: reasons })
        expect(added.ok).toBe(true)
        expect(added.state.policy.approvedDynamicSections).toEqual([name])
        expect(added.state.policy.approvedSectionRules.at(-1)).toEqual({
          sectionName: name, sourcePlugin, approvedRiskLevel: 'high', approvedRiskReasons: reasons,
        })
      }
      const revoke = (sourcePlugin?: string | null) => runtime.handleAction({ type: 'revoke-dynamic-section', sectionName: name, sourcePlugin })
      expect((await revoke(null)).state.policy.approvedSectionRules.map(rule => rule.sourcePlugin)).toEqual(['one', 'two'])
      expect((await revoke('one')).state.policy.approvedSectionRules.map(rule => rule.sourcePlugin)).toEqual(['two'])
      expect((await revoke()).state.policy).toMatchObject({ approvedSectionRules: [], approvedDynamicSections: [] })
    } finally {
      await runtime.dispose()
    }
  })

  it('requires re-review of an insufficient low-risk rule and always protects the suffix', async () => {
    const { runtime, assemble } = setup({ config: { approvedDynamicSections: ['context'] } })
    await runtime.init()
    const request = { type: 'approve-dynamic-section', sectionName: 'context', sessionId: 's1' } as const
    const context = { name: request.sectionName, text: 'branch: main' }
    const suffix = { name: 'deployment:persona-suffix', text: 'Identity' }
    try {
      await assemble([context, suffix])
      expect(await runtime.handleAction(request)).toMatchObject({ ok: false, error: expect.stringMatching(/requires risk review/i) })
      const low = await runtime.handleAction({ ...request, reviewedRiskLevel: 'low', reviewedRiskReasons: ['declarative-context'] })
      expect(low.ok).toBe(true)

      const changed = { ...context, text: 'You must stop.' }
      const review = {
        ...request, reviewedRiskLevel: 'high', reviewedRiskReasons: ['imperative-rule'], switchModeTo: 'with-approved-overrides',
      } as const
      await assemble([suffix, changed])
      expect(await runtime.handleAction(review)).toMatchObject({
        ok: false, error: expect.stringMatching(/protected suffix/i), state: { policy: low.state.policy },
      })
      await assemble([changed, suffix])
      const approved = await runtime.handleAction(review)
      expect(approved).toMatchObject({ ok: true, state: { policy: { mode: 'with-approved-overrides' } } })
      await assemble([suffix, changed])
      expect(await runtime.handleAction(review)).toMatchObject({
        ok: false, error: expect.stringMatching(/protected suffix/i), state: { policy: approved.state.policy },
      })
    } finally {
      await runtime.dispose()
    }
  })

  it('commits approval and mode once, and uses a single-use Undo scoped to the applied rule and later approvals', async () => {
    const write = vi.fn()
    const mem = createMemoryStorage({ beforeWrite: write })
    const { runtime, assemble } = setup({ storage: mem.service })
    await runtime.init()
    const sections = [{ name: 'a', text: 'branch: main' }, { name: 'b', text: 'version: 1' }]
    await assemble(sections)
    const listener = vi.fn()
    runtime.subscribe(listener)
    const initial = runtime.getSnapshot()
    const approve = (sectionName: string) => runtime.handleAction({
      type: 'approve-dynamic-section', sectionName, switchModeTo: 'with-approved-overrides',
    })
    const undo = (undoToken: string) => runtime.handleAction({ type: 'undo-approval', undoToken })
    const a = await approve('a')
    expect(write).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledExactlyOnceWith(a.state)
    expect(a.state).toMatchObject({ revision: initial.revision + 1, policyRevision: initial.policyRevision + 1 })
    expect(mem.readGlobal()).toMatchObject({ policy: { mode: 'with-approved-overrides', approvedDynamicSections: ['a'] } })
    const b = await approve('b')
    const undidA = await undo(a.undoToken!)
    expect(undidA).toMatchObject({
      ok: true, message: expect.stringMatching(/override mode remains active/i),
      state: { policy: { mode: 'with-approved-overrides', approvedDynamicSections: ['b'] } },
    })
    expect(await undo(a.undoToken!)).toMatchObject({ ok: false, error: 'Undo token is no longer valid' })
    expect((await undo(b.undoToken!)).state.policy.mode).toBe('with-approved-overrides')

    await runtime.handleAction({ type: 'set-mode', mode: 'observe-only' })
    const original = await runtime.handleAction({ type: 'approve-dynamic-section', sectionName: 'a' })
    await assemble([{ ...sections[0]!, text: 'You should stop.' }, sections[1]!])
    const replace = await runtime.handleAction({
      type: 'approve-dynamic-section', sectionName: 'a', switchModeTo: 'with-approved-overrides',
      reviewedRiskLevel: 'medium', reviewedRiskReasons: ['directive-language'],
    })
    expect((await undo(replace.undoToken!)).state.policy).toEqual(original.state.policy)
    await assemble(sections)
    const later = await approve('a')
    expect(await undo(original.undoToken!)).toMatchObject({ ok: false, state: { policy: later.state.policy } })
    expect((await undo(later.undoToken!)).state.policy).toEqual(original.state.policy)
    await runtime.dispose()
  })

  it('expires evicted Undo tokens and retains the most recent 64 operations', async () => {
    const { runtime, assemble } = setup()
    await runtime.init()
    await assemble(Array.from({ length: 65 }, (_, i) => ({ name: String(i), text: `value: ${i}` })))
    const tokens: string[] = []
    for (let i = 0; i < 65; i++) {
      tokens.push((await runtime.handleAction({ type: 'approve-dynamic-section', sectionName: String(i) })).undoToken!)
    }
    expect(new Set(tokens).size).toBe(65)
    expect(await runtime.handleAction({ type: 'undo-approval', undoToken: tokens[0]! })).toMatchObject({ ok: false, error: 'Undo token is no longer valid' })
    expect((await runtime.handleAction({ type: 'undo-approval', undoToken: tokens[1]! })).ok).toBe(true)
    await runtime.dispose()
  })

  it.each([
    ['back to approved mode', ['observe-only', 'with-approved-overrides']],
    ['a different mode', ['observe-only']],
    ['the already active mode', ['with-approved-overrides']],
  ] as const)('keeps an explicit mode decision when Undo follows a selection of %s', async (_label, modes) => {
    const { runtime, assemble } = setup()
    await runtime.init()
    try {
      await assemble([{ name: 'context', text: 'branch: main' }])
      const approval = await runtime.handleAction({
        type: 'approve-dynamic-section', sectionName: 'context', sessionId: 's1',
        switchModeTo: 'with-approved-overrides',
      })
      expect(approval).toMatchObject({
        ok: true, undoToken: expect.any(String), state: { policy: { mode: 'with-approved-overrides' } },
      })
      for (const mode of modes) expect((await runtime.handleAction({ type: 'set-mode', mode })).ok).toBe(true)

      const result = await runtime.handleAction({ type: 'undo-approval', undoToken: approval.undoToken! })
      expect(result).toMatchObject({
        ok: true, message: 'Section approval revoked. Kept the newer compiler mode selection.',
        state: { policy: { mode: modes.at(-1), approvedSectionRules: [] } },
      })
    } finally {
      await runtime.dispose()
    }
  })

  it('returns only metadata and variable spans and suppresses monetary blame for explicitly unverified routes', async () => {
    let now = 100
    const { runtime, assemble, stream } = setup({ now: () => now })
    await runtime.init()
    const section = { name: 'plugin:data', text: 'Raw prompt marker {{private_value}}', sourcePlugin: 'one' }
    const secret = 'MUST keep sensitive-expanded-value private'
    await assemble([section], { private_value: secret })
    await consume(stream('Raw prompt marker ' + secret))
    const first = runtime.getSnapshot()
    const latest = first.sessions[0]!.latestSections[0]!
    expect(latest).toMatchObject({
      name: section.name, originalIndex: 0, zone: 'static-prefix', sourcePlugin: 'one', startByte: 0,
      endByte: 18 + secret.length, variables: [{ name: 'private_value', startByte: 18, endByte: 18 + secret.length }],
    })
    expect(latest.risk).toEqual({ level: 'high', reasons: [{ code: 'imperative-rule' }] })
    expect(latest).not.toHaveProperty('text')
    expect(latest).not.toHaveProperty('template')
    expect(latest.variables[0]).not.toHaveProperty('value')
    const json = JSON.stringify(first)
    for (const raw of ['Raw prompt marker', '{{private_value}}', secret]) expect(json).not.toContain(raw)
    expect(first.sessions[0]?.manualProbe).toMatchObject({ eligible: true, reason: 'allowed', economics: { allowed: true } })
    now += 300_000
    expect(runtime.getSnapshot().sessions[0]?.manualProbe).toEqual({ eligible: false, reason: 'cache-expired', economics: null })
    expect(await runtime.handleAction({ type: 'trigger-keepalive', sessionId: 's1' })).toMatchObject({
      ok: false, error: 'Keepalive skipped (cache-expired)', state: { globalLedger: { probes: 0 } },
    })
    await runtime.handleAction({ type: 'set-provider-overrides', overrides: [{ provider: 'anthropic', verified: false }] })
    await assemble([{ ...section, text: 'Changed raw prompt marker' }])
    await consume(stream('Changed raw prompt marker'))
    const view = runtime.getSnapshot().sessions[0]!
    expect(view.profile).toMatchObject({ verified: false, pricingSource: 'unverified' })
    expect(view.latestBlame?.estimatedWastedTokens).toBeGreaterThan(0)
    expect(view.latestBlame?.estimatedWastedUsd).toBeNull()
    expect(view.manualProbe).toMatchObject({ eligible: false, reason: 'unverified-pricing' })
    await runtime.dispose()
  })

  it('leaves policy, locks, profiles, ledger, revisions and Undo at the committed state on write failure', async () => {
    let failWrites = false
    const mem = createMemoryStorage({ beforeWrite() { if (failWrites) throw new Error('disk full') } })
    const { runtime, stream, assemble } = setup({
      storage: mem.service, config: { keepaliveConfig: { circuitFailureThreshold: 1 } },
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'error' } }]) },
    })
    await runtime.init()
    await consume(stream('One turn'))
    await runtime.handleAction({ type: 'trigger-keepalive', sessionId: 's1' })
    await assemble([{ name: 'existing', text: 'version: 1' }, { name: 'proposed', text: 'version: 2' }])
    const first = await runtime.handleAction({
      type: 'approve-dynamic-section', sectionName: 'existing', switchModeTo: 'with-approved-overrides',
    })
    expect(first.ok).toBe(true)
    const before = first.state
    expect(before.sessions[0]?.evaluation.circuitStatus).toBe('open')
    const persisted = mem.readGlobal()
    const listener = vi.fn()
    runtime.subscribe(listener)
    failWrites = true
    const mutations: CachelineActionPayload[] = [
      { type: 'approve-dynamic-section', sectionName: 'proposed', switchModeTo: 'with-approved-overrides' },
      { type: 'revoke-dynamic-section', sectionName: 'existing' },
      { type: 'undo-approval', undoToken: first.undoToken! },
      { type: 'set-mode', mode: 'observe-only' },
      { type: 'set-preserve-suffix', preserveSuffixPrecedence: false },
      { type: 'set-provider-overrides', overrides: [{ provider: 'anthropic', pricing: null, ttlMs: null }] },
      { type: 'update-keepalive-config', patch: { minCachedTokens: 99 } },
      { type: 'set-overtime-lock', sessionId: 's1', enabled: true },
      { type: 'reset-circuit', sessionId: 's1' },
      { type: 'reset-ledger', sessionId: 's1' }, { type: 'reset-ledger' },
    ]
    for (const payload of mutations) {
      expect(await runtime.handleAction(payload)).toEqual({ ok: false, error: 'disk full', state: before })
      expect(runtime.getSnapshot()).toEqual(before)
      expect(mem.readGlobal()).toEqual(persisted)
    }
    expect(listener).not.toHaveBeenCalled()
    failWrites = false
    expect(await runtime.handleAction({ type: 'undo-approval', undoToken: first.undoToken! })).toMatchObject({
      ok: true, state: { policy: { approvedSectionRules: [], mode: 'safe-context-only' } },
    })
    await runtime.dispose()
    expect(mem.readGlobal()).toMatchObject({ policy: { approvedSectionRules: [], mode: 'safe-context-only' }, ledger: { global: { turns: 1 } } })
  })

  it('calculates lock duration from the host clock when its queued action commits', async () => {
    const started = deferred()
    const release = deferred()
    let now = 1_000_000
    const mem = createMemoryStorage({ beforeWrite: async () => {
      started.resolve()
      await release.promise
    } })
    const { runtime } = setup({ storage: mem.service, now: () => now })
    await runtime.init()
    try {
      const blocker = runtime.handleAction({ type: 'set-mode', mode: 'observe-only' })
      await started.promise
      const lock = { type: 'set-overtime-lock', sessionId: 's1', enabled: true } as const
      const locked = runtime.handleAction({ ...lock, durationMs: 900_000, expiresAtMs: now + 4_500_000 })
      now += 25_000.7
      release.resolve()
      expect((await blocker).ok).toBe(true)
      expect(await locked).toMatchObject({
        ok: true, state: { sessions: [{ overtimeLock: { enabled: true, expiresAtMs: 1_925_001 } }] },
      })
      const expiresAtMs = now + 120_000
      expect(await runtime.handleAction({ ...lock, expiresAtMs })).toMatchObject({
        ok: true, state: { sessions: [{ overtimeLock: { enabled: true, expiresAtMs } }] },
      })
      for (const durationMs of [-1, NaN, Infinity, '1000', null]) {
        expect(await runtime.handleAction({ ...lock, durationMs: durationMs as number })).toMatchObject({
          ok: false, error: 'durationMs must be finite and non-negative',
        })
      }
      expect(await runtime.handleAction({ ...lock, durationMs: 1e20 })).toMatchObject({
        ok: false, error: 'durationMs produces an invalid lock expiry',
      })
    } finally {
      release.resolve()
      await runtime.dispose()
    }
  })

  it('serializes guarded writes, keeps pending changes out of GET and notifications, and rejects both stale settings actions', async () => {
    const started = deferred()
    const release = deferred()
    const mem = createMemoryStorage({ beforeWrite: async () => {
      started.resolve()
      await release.promise
    } })
    const { runtime } = setup({ storage: mem.service })
    await runtime.init()
    const initial = runtime.getSnapshot()
    const expectedPolicyRevision = initial.policyRevision
    const listener = vi.fn()
    runtime.subscribe(listener)
    const provider = { type: 'set-provider-overrides', overrides: [{ verified: false }], expectedPolicyRevision } as const
    const config = { type: 'update-keepalive-config', patch: { maxConcurrentSessions: 1 }, expectedPolicyRevision } as const
    const saving = runtime.handleAction(provider)
    await started.promise
    const queued = runtime.handleAction(config)
    expect(runtime.getSnapshot()).toEqual(initial)
    expect(listener).not.toHaveBeenCalled()
    // An independent focus notification while the KV write is pending must also show committed policy.
    runtime.handleFocusHeartbeat({ sessionId: 's1', focused: true, visible: true })
    expect(listener.mock.lastCall![0].policy).toEqual(initial.policy)
    release.resolve()
    const committed = await saving
    expect(committed).toMatchObject({ ok: true, state: {
      policyRevision: expectedPolicyRevision + 1, revision: initial.revision + 2, policy: { providerOverrides: provider.overrides },
    } })
    const conflict = { ok: false, error: 'Policy changed concurrently; please refresh settings before saving.', state: committed.state }
    expect(await queued).toEqual(conflict)
    expect(await runtime.handleAction(provider)).toEqual(conflict)
    const refreshed = await runtime.handleAction({ ...config, expectedPolicyRevision: committed.state.policyRevision })
    expect(refreshed).toMatchObject({ ok: true, state: { policy: { keepaliveConfig: { maxConcurrentSessions: 1 } } } })
    expect(listener).toHaveBeenCalledTimes(3)
    await runtime.dispose()
  })

  it.each([true, false])('retains usage arriving during a pending ledger reset (write succeeds: %s)', async succeeds => {
    const started = deferred()
    const release = deferred()
    let hold = false
    const mem = createMemoryStorage({ beforeWrite: async () => {
      if (!hold) return
      hold = false
      started.resolve()
      await release.promise
      if (!succeeds) throw Error('write rejected')
    } })
    const { runtime, stream } = setup({ storage: mem.service })
    await runtime.init()
    await consume(stream('First'))
    await runtime.handleAction({ type: 'set-mode', mode: 'observe-only' })
    hold = true
    const resetting = runtime.handleAction({ type: 'reset-ledger' })
    await started.promise
    await consume(stream('Second'))
    expect(runtime.getSnapshot().globalLedger.turns).toBe(2)
    release.resolve()
    const result = await resetting
    expect(result.ok).toBe(succeeds)
    expect(result.state.globalLedger.turns).toBe(succeeds ? 1 : 2)
    await runtime.dispose()
    expect(mem.readGlobal()).toMatchObject({ ledger: { global: { turns: succeeds ? 1 : 2 } } })
  })

  it('advances state revisions for host events on a fixed clock and gives a restored host its own identity', async () => {
    const mem = createMemoryStorage()
    let probeFails = false
    const { runtime, stream, agent } = setup({
      storage: mem.service,
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: probeFails ? 'error' : 'stop' } }]) },
    })
    expect(runtime.getSnapshot()).toMatchObject({ revision: 1, policyRevision: 1 })
    await runtime.init()
    const initial = runtime.getSnapshot()
    const events: [string, number][] = []
    runtime.subscribe(state => { events.push([state.hostInstanceId, state.revision]) })
    runtime.handleAgentStatus(agent, 'running')
    runtime.handleSessionEvent(agent.session, { type: 'turn/end' })
    const captured = stream('hello')
    expect(runtime.getSnapshot()).toMatchObject({ revision: initial.revision + 3, globalLedger: { turns: 0 } })
    await consume(captured)
    expect(runtime.getSnapshot().revision).toBe(initial.revision + 4)
    const success = await runtime.handleAction({ type: 'trigger-keepalive', sessionId: 's1' })
    expect(success).toMatchObject({ ok: true, state: { revision: initial.revision + 6, globalLedger: { probes: 1 } } })
    probeFails = true
    const failure = await runtime.handleAction({ type: 'trigger-keepalive', sessionId: 's1' })
    expect(failure).toMatchObject({ ok: false, state: { revision: initial.revision + 8, globalLedger: { probes: 2 } } })
    runtime.handleSessionDisposed(agent.session)
    expect(runtime.getSnapshot()).toMatchObject({ revision: initial.revision + 9, policyRevision: 1, sessions: [] })
    expect(events).toEqual(Array.from({ length: 9 }, (_, i) => [initial.hostInstanceId, initial.revision + i + 1]))
    await runtime.dispose()
    const { runtime: restored } = setup({ storage: mem.service })
    const beforeHydration = restored.getSnapshot()
    expect(beforeHydration.hostInstanceId).not.toBe(initial.hostInstanceId)
    await restored.init()
    expect(restored.getSnapshot()).toMatchObject({
      hostInstanceId: beforeHydration.hostInstanceId, revision: beforeHydration.revision + 1,
      policyRevision: beforeHydration.policyRevision + 1, globalLedger: { turns: 1, probes: 2 },
      sessions: [{ recentProbes: [], lastTurnAtMs: null, latestUsage: null }],
    })
    await restored.dispose()
  })

  it('protects same-session leases across owners and ignores out-of-order claims and releases', async () => {
    let now = 100
    const { runtime } = setup({ now: () => now })
    await runtime.init()
    const listener = vi.fn()
    runtime.subscribe(listener)
    const claim = (ownerId: string, generation: number) =>
      runtime.handleFocusHeartbeat({ sessionId: 's1', focused: true, visible: true, ownerId, generation })
    const release = (ownerId: string, generation: number, sessionId: string | null) =>
      runtime.handleFocusHeartbeat({ sessionId, focused: false, visible: false, ownerId, generation })
    const a = claim('tab-a', 1)
    expect(a.focusedSessionId).toBe('s1')
    now += 10_000
    expect(claim('tab-a', 2)).toEqual({ ...a, expiresAtMs: now + 25_000 })
    const b = claim('tab-b', 9)
    expect(b.revision).toBe(a.revision)
    for (const id of ['s1', null]) expect(release('tab-a', 3, id)).toEqual(b)
    expect(release('tab-b', 8, null)).toEqual(b)
    expect(runtime.getSnapshot().sessions[0]?.evaluation.focused).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    const released = release('tab-b', 10, 's1')
    expect(released).toEqual({ focusedSessionId: null, expiresAtMs: null, revision: b.revision + 1 })
    expect(claim('tab-b', 9)).toEqual(released)
    expect(runtime.getSnapshot().sessions[0]?.evaluation.focused).toBe(false)
    expect(listener).toHaveBeenCalledTimes(2)
    await runtime.dispose()
  })

  it('publishes focus expiry once after the last silent renewal', async () => {
    vi.useFakeTimers()
    const { runtime } = setup({ now: Date.now })
    try {
      await runtime.init()
      const listener = vi.fn()
      runtime.subscribe(listener)
      const payload = { sessionId: 's1', focused: true, visible: true, leaseTtlMs: 5_000 }
      const first = runtime.handleFocusHeartbeat(payload)
      await vi.advanceTimersByTimeAsync(4_000)
      expect(runtime.handleFocusHeartbeat(payload).revision).toBe(first.revision)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(listener).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(listener).toHaveBeenCalledTimes(2)
      expect(runtime.getSnapshot()).toMatchObject({ focusedSessionId: null, revision: first.revision + 1 })
    } finally {
      await runtime.dispose()
      vi.useRealTimers()
    }
  })

  it('reorders approved dynamic sections in system-prompt/assemble without double-interpolating templates and restores on undo', async () => {
    const agent = createMockAgent('s1')
    const mem = createMemoryStorage()
    const runtime = new CachelineHostRuntime({
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
      agents: { list: () => [agent], get: id => id === 's1' ? agent : undefined },
      sessions: { list: () => [agent.session], get: id => id === 's1' ? agent.session : undefined },
      storage: mem.service,
      now: () => 1_000_000,
    })
    await runtime.init()

    const makePresentation = (): DshPromptPresentation => ({
      sections: [
        { name: 'deployment:persona-prefix', text: 'Core identity {{role}}' },
        { name: 'thirdparty:live-status', text: 'branch: {{branch}}' },
        { name: 'tool:bash', text: 'Check exit codes.' },
        { name: 'tool:structured_output', text: 'Return JSON.' },
      ],
      contexts: [{ name: 'working-directory:current', text: '/repo', interpolate: false }],
      variables: { role: 'assistant', branch: 'main' },
    })

    // Default safe-context-only: unknown thirdparty:live-status must NOT move!
    const p1 = makePresentation()
    await runtime.handleSystemPromptAssemble(p1, { agent }, async () => p1)
    expect(p1.sections.map(s => s.name)).toEqual([
      'deployment:persona-prefix',
      'thirdparty:live-status',
      'tool:bash',
      'tool:structured_output',
    ])
    expect(p1.sections[0]?.text).toBe('Core identity {{role}}')

    // Approve + switch to with-approved-overrides -> moves BEFORE tool:structured_output!
    await runtime.handleAction({ type: 'set-mode', mode: 'with-approved-overrides' })
    await runtime.handleAction({ type: 'approve-dynamic-section', sectionName: 'thirdparty:live-status' })
    const p2 = makePresentation()
    await runtime.handleSystemPromptAssemble(p2, { agent }, async () => p2)
    expect(p2.sections.map(s => s.name)).toEqual([
      'deployment:persona-prefix',
      'tool:bash',
      'thirdparty:live-status',
      'tool:structured_output',
    ])
    expect(p2.sections[2]?.text).toBe('branch: {{branch}}')

    // Instant undo revokes override and restores original order
    await runtime.handleAction({ type: 'revoke-dynamic-section', sectionName: 'thirdparty:live-status' })
    const p3 = makePresentation()
    await runtime.handleSystemPromptAssemble(p3, { agent }, async () => p3)
    expect(p3.sections.map(s => s.name)).toEqual([
      'deployment:persona-prefix',
      'thirdparty:live-status',
      'tool:bash',
      'tool:structured_output',
    ])

    await runtime.dispose()
    expect(mem.closed()).toBe(true)
    expect(mem.readGlobal()).toBeTruthy()
  })

  it('captures llm/stream turns with single-counted system prompt, detects blame & tool drift, handles in-history system updates and time-context dedup', async () => {
    const agent = createMockAgent('s1')
    let nowMs = 1_000_000
    const mem = createMemoryStorage()
    const runtime = new CachelineHostRuntime({
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
      agents: { list: () => [agent], get: id => id === 's1' ? agent : undefined },
      sessions: { list: () => [agent.session], get: id => id === 's1' ? agent.session : undefined },
      storage: mem.service,
      now: () => nowMs,
      isAgentLoopRequest: opts => opts.purpose !== CACHELINE_KEEPALIVE_PURPOSE,
    })
    await runtime.init()

    // Turn 1: leading system message inside messages[] (real DSH Agent Loop shape) + time-context content blocks
    const a1: DshPromptPresentation = {
      sections: [
        { name: 'deployment:persona-prefix', text: 'Stable header' },
        { name: 'thirdparty:status', text: 'tick: 1' },
      ],
      contexts: [],
      variables: {},
    }
    await runtime.handleSystemPromptAssemble(a1, { agent }, async () => a1)
    const opt1: DshGenerateOptions = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sessionId: 's1',
      messages: [
        { role: 'system', content: 'Stable header\n\ntick: 1' },
        {
          role: 'user',
          content: [{ type: 'text', text: 'Current time: 10:00' }],
          source: {
            kind: 'time-context',
            form: 'snapshot',
            sections: [{ name: 'time-context', text: 'Current time: 10:00' }],
          },
        },
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      ],
      tools: [{ name: 'read', parameters: { a: 1, b: 2 } }],
    }
    for await (const _ of runtime.wrapLlmStream(opt1, () => chunksOf([
      { type: 'text-delta', index: 0, text: 'Hello' },
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 20_000 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]))) {}

    // Keepalive probe must pass straight through without incrementing turns
    const probeOpts: DshGenerateOptions = { ...opt1, maxTokens: 1, purpose: CACHELINE_KEEPALIVE_PURPOSE }
    for await (const _ of runtime.wrapLlmStream(probeOpts, () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]))) {}
    expect(runtime.getSnapshot('s1').sessions[0]?.ledger.turns).toBe(1)

    // Turn 2: DeepSeek-style in-history system update (messages[0] UNCHANGED, new system message appended!)
    nowMs += 10_000
    const a2: DshPromptPresentation = {
      sections: [
        { name: 'deployment:persona-prefix', text: 'Stable header' },
        { name: 'thirdparty:status', text: 'tick: 2' },
      ],
      contexts: [],
      variables: {},
    }
    await runtime.handleSystemPromptAssemble(a2, { agent }, async () => a2)
    const opt2InHistory: DshGenerateOptions = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sessionId: 's1',
      messages: [
        { role: 'system', content: 'Stable header\n\ntick: 1' }, // unchanged leading system message!
        {
          role: 'user',
          content: [{ type: 'text', text: 'Current time: 10:00' }],
          source: {
            kind: 'time-context',
            form: 'snapshot',
            sections: [{ name: 'time-context', text: 'Current time: 10:00' }],
          },
        },
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
        { role: 'system', content: 'Stable header\n\ntick: 2' }, // appended in-history system update!
      ],
      tools: [{ name: 'read', parameters: { a: 1, b: 2 } }],
    }
    for await (const _ of runtime.wrapLlmStream(opt2InHistory, () => chunksOf([
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 20_000, cacheWriteTokens: 0 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]))) {}

    // Pure append with unchanged leading system message -> zero prefix invalidation at byte 0!
    expect(runtime.getSnapshot('s1').sessions[0]?.latestBlame?.firstDifferenceByte).toBeNull()
    expect(runtime.getSnapshot('s1').sessions[0]?.latestBlame?.wastedBytes).toBe(0)

    // Turn 3: Leading system prompt actually mutates AND tool schema key order drifts!
    nowMs += 10_000
    const opt3Mutated: DshGenerateOptions = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sessionId: 's1',
      messages: [
        { role: 'system', content: 'Stable header\n\ntick: 2' }, // now matches a2!
        { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      ],
      tools: [{ name: 'read', parameters: { b: 2, a: 1 } }],
    }
    for await (const _ of runtime.wrapLlmStream(opt3Mutated, () => chunksOf([
      { type: 'usage', usage: { inputTokens: 500, outputTokens: 20, cacheReadTokens: 18_000, cacheWriteTokens: 2_000 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]))) {}

    const view = runtime.getSnapshot('s1').sessions[0]!
    expect(view.latestBlame?.culprit?.attribution.sectionName).toBe('thirdparty:status')
    expect(view.latestToolDrift?.hasDrift).toBe(true)
    expect(view.latestToolDrift?.changed).toEqual(['read'])
    expect(view.latestBreakpoints.length).toBeGreaterThan(0)

    // Live provider override immediately propagates to idle session & coordinator!
    const overrideRes = await runtime.handleAction({
      type: 'set-provider-overrides',
      overrides: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', autoKeepaliveDefault: false }],
    })
    expect(overrideRes.ok).toBe(true)
    expect(runtime.getSnapshot('s1').sessions[0]?.profile?.autoKeepaliveDefault).toBe(false)
    expect(runtime.getSnapshot('s1').sessions[0]?.evaluation.reason).toBe('auto-disabled')

    await runtime.dispose()
  })

  it('persists negative writePremiumUsd deltas cleanly and recovers from transient KV open failure', async () => {
    const agent = createMockAgent('s1')
    const mem = createMemoryStorage({ failFirstOpen: true })
    const runtime = new CachelineHostRuntime({
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
      agents: { list: () => [agent], get: id => id === 's1' ? agent : undefined },
      sessions: { list: () => [agent.session], get: id => id === 's1' ? agent.session : undefined },
      storage: mem.service,
      now: () => 1_000_000,
      isAgentLoopRequest: () => true,
    })
    // Initial load fails open transiently -> runtime boots cleanly and retries on next save!
    await runtime.init()
    expect(mem.openAttempts()).toBe(1)

    const ovRes = await runtime.handleAction({
      type: 'set-provider-overrides',
      overrides: [{
        provider: 'my-relay',
        model: 'disc',
        ttlMs: 300_000,
        pricing: { inputRate: 4, outputRate: 12, cacheReadRate: 0.4, cacheWriteRate: 2 },
      }],
    })
    expect(ovRes.ok).toBe(true)
    expect(mem.openAttempts()).toBe(2) // retried open and succeeded!

    // Record a turn on the discounted-write relay -> negative writePremiumUsd!
    for await (const _ of runtime.wrapLlmStream({
      provider: 'my-relay',
      model: 'disc',
      sessionId: 's1',
      messages: [{ role: 'user', content: 'hi' }],
    }, () => chunksOf([
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 10_000, cacheWriteTokens: 5_000 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]))) {}

    expect(runtime.getSnapshot('s1').sessions[0]?.ledger.writePremiumUsd).toBeLessThan(0)
    await runtime.dispose()

    // Reloading persisted state with negative writePremiumUsd MUST succeed without dropping ledger!
    const restored = new CachelineHostRuntime({
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
      agents: { list: () => [agent], get: id => id === 's1' ? agent : undefined },
      sessions: { list: () => [agent.session], get: id => id === 's1' ? agent.session : undefined },
      storage: mem.service,
      now: () => 1_000_000,
    })
    await restored.init()
    expect(restored.getSnapshot().globalLedger.turns).toBe(1)
    expect(restored.getSnapshot().globalLedger.writePremiumUsd).toBeLessThan(0)
    await restored.dispose()
  })

  it('ignores delayed focus heartbeats for disposed sessions and rejects overtime lock on unknown sessions', async () => {
    const live = new Map<string, DshAgent>([['s1', createMockAgent('s1')]])
    const runtime = new CachelineHostRuntime({
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
      agents: { list: () => [...live.values()], get: id => live.get(id) },
      sessions: { list: () => [...live.values()].map(a => a.session), get: id => live.get(id)?.session },
      now: () => 1_000_000,
    })
    await runtime.init()

    // Dispose s1
    live.delete('s1')
    runtime.handleSessionDisposed({ id: 's1' })
    expect(runtime.getSnapshot().sessions).toHaveLength(0)

    // Delayed heartbeat must NOT recreate s1
    runtime.handleFocusHeartbeat({ sessionId: 's1', focused: true, visible: true })
    expect(runtime.getSnapshot().sessions).toHaveLength(0)

    // Overtime lock on unknown session must be rejected cleanly
    const lockUnknown = await runtime.handleAction({ type: 'set-overtime-lock', sessionId: 'ghost', enabled: true })
    expect(lockUnknown.ok).toBe(false)
    expect(runtime.getSnapshot().sessions).toHaveLength(0)
    await runtime.dispose()
  })

  it('matches strict Cordis 4.1.0 semantics: never reads uninjected ctx.storage and yields real disposer functions from Fiber-returning ctx.inject()', async () => {
    const order: string[] = []
    const agent = createMockAgent('s1')
    const mem = createMemoryStorage()
    const rootDisposers: Array<() => void | Promise<void>> = []

    const createStrictContext = (allowedInjects: Set<string>): DshHostContext => {
      const base: DshHostContext = {
        llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
        systemPrompt: {},
        agents: { list: () => [agent], get: id => id === 's1' ? agent : undefined },
        sessions: { list: () => [agent.session], get: id => id === 's1' ? agent.session : undefined },
        get storage() {
          if (!allowedInjects.has('storage')) throw new Error('cannot get property "storage" without inject')
          return mem.service
        },
        get commands() {
          if (!allowedInjects.has('commands')) throw new Error('cannot get property "commands" without inject')
          return { register: () => () => { order.push('unreg:cmd') } }
        },
        get connection() {
          if (!allowedInjects.has('connection')) throw new Error('cannot get property "connection" without inject')
          return { fetch: { register: (r) => async () => { order.push(`unreg:route:${r.path}`) } } }
        },
        on: vi.fn((event: string) => () => { order.push(`unreg:event:${event}`) }) as unknown as DshHostContext['on'],
        effect(cb) {
          const res = cb()
          if (typeof res === 'function') {
            rootDisposers.push(res)
          } else if (res && typeof (res as Generator).next === 'function') {
            for (const item of res as Generator<unknown>) {
              // Cordis 4.1.0 throws TypeError: Invalid effect if yielded value is not a function!
              if (typeof item !== 'function') throw new TypeError('Invalid effect')
              rootDisposers.push(item as () => void | Promise<void>)
            }
          }
          return () => {}
        },
        inject(deps, cb): DshCordisFiber {
          const childDisposers: Array<() => void | Promise<void>> = []
          const childCtx = createStrictContext(new Set([...allowedInjects, ...deps]))
          childCtx.effect = (childCb) => {
            const r = childCb()
            if (typeof r === 'function') childDisposers.push(r)
            return () => {}
          }
          cb(childCtx)
          return {
            async dispose() {
              for (let i = childDisposers.length - 1; i >= 0; i--) {
                await childDisposers[i]!()
              }
            },
          }
        },
      }
      return base
    }

    const strictRoot = createStrictContext(new Set(['llm', 'systemPrompt', 'agents', 'sessions']))
    // Must NOT throw "cannot get property storage without inject" or "TypeError: Invalid effect"!
    expect(() => apply(strictRoot)).not.toThrow()

    // Unwind in LIFO order exactly like Cordis 4.1.0
    for (let i = rootDisposers.length - 1; i >= 0; i--) {
      await rootDisposers[i]!()
    }
    expect(order).toContain('unreg:cmd')
    expect(order).toContain('unreg:event:llm/stream')
    expect(order).toContain('unreg:event:system-prompt/assemble')
    expect(order.filter(item => item.startsWith('unreg:route:'))).toHaveLength(4)
  })
})
