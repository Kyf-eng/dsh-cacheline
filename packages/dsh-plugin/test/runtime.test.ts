import { describe, expect, it, vi } from 'vitest'
import {
  apply,
  CachelineHostRuntime,
  CACHELINE_KEEPALIVE_PURPOSE,
  type DshAgent,
  type DshAgentStatus,
  type DshCordisFiber,
  type DshGenerateOptions,
  type DshHostContext,
  type DshKvUnit,
  type DshPromptPresentation,
  type DshStreamChunk,
} from '../src/host/index.js'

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

function createMemoryStorage(options?: { failFirstOpen?: boolean }): {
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
    async setGlobal(value) { globalVal = structuredClone(value) },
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

describe('CachelineHostRuntime', () => {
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
