import { describe, expect, it, vi } from 'vitest'
import { KeepaliveCoordinator, resolveProviderProfile } from '@dsh-cacheline/core'
import {
  KeepaliveRunner,
  CACHELINE_KEEPALIVE_PURPOSE,
  type CapturedReplayRequest,
  type DshAgent,
  type DshGenerateOptions,
  type DshStreamChunk,
  type ProbeSettledEvent,
} from '../src/host/index.js'

const claude = resolveProviderProfile('anthropic', 'claude-sonnet-4-5')

function makeAgent(sessionId: string, opts?: { busy?: boolean; throwInMaintenance?: boolean }): DshAgent {
  const busy = opts?.busy ?? false
  return {
    session: { id: sessionId },
    get status() { return busy ? 'running' : 'idle' },
    async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (busy || opts?.throwInMaintenance) throw new Error('Agent busy')
      const controller = new AbortController()
      return task(controller.signal)
    },
    async whenIdle() {},
  }
}

function makeReplay(sessionId: string): CapturedReplayRequest {
  return {
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    sessionId,
    messages: [
      { role: 'system', content: 'System prompt already inside messages' },
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
    ],
    system: 'Should NOT be duplicated when system message exists',
    tools: [{ name: 'read', parameters: { type: 'object' } }],
  }
}

describe('KeepaliveRunner', () => {
  it('runs a silent 1-token keepalive stream inside agent.runMaintenance without duplicating system prompt', async () => {
    const coord = new KeepaliveCoordinator()
    let nowMs = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: nowMs,
      usage: { inputTokens: 0, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, claude)
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: nowMs + 400_000 })

    const capturedCalls: DshGenerateOptions[] = []
    const settled: ProbeSettledEvent[] = []
    const agent = makeAgent('s1')

    const runner = new KeepaliveRunner({
      llm: {
        stream(options) {
          capturedCalls.push(options)
          return (async function* (): AsyncIterable<DshStreamChunk> {
            yield { type: 'text-delta', index: 0, text: '.' }
            yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 0 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
      agents: { list: () => [agent], get: id => id === 's1' ? agent : undefined },
      coordinator: coord,
      getReplaySnapshot: id => id === 's1' ? { request: makeReplay('s1'), profile: claude, generation: 1 } : undefined,
      onProbeSettled: event => settled.push(event),
      now: () => nowMs,
      probeTimeoutMs: 5_000,
    })

    nowMs += 270_000
    runner.tick()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(capturedCalls).toHaveLength(1)
    expect(capturedCalls[0]?.maxTokens).toBe(1)
    expect(capturedCalls[0]?.purpose).toBe(CACHELINE_KEEPALIVE_PURPOSE)
    expect(capturedCalls[0]?.system).toBeUndefined()
    expect(settled).toHaveLength(1)
    expect(settled[0]?.status).toBe('success')
    expect(coord.evaluateSession('s1', nowMs + 1_000).consecutiveCount).toBe(1)

    await runner.dispose()
  })

  it('appends DSH RequestUserInput content-block array for append-probe routes', async () => {
    const appendProfile = resolveProviderProfile('my-relay', 'claude-sonnet-4-5', [{
      provider: 'my-relay',
      ttlMs: 300_000,
      keepaliveReplayMode: 'append-probe',
      probeInputTokens: 4,
      pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 },
    }])
    const coord = new KeepaliveCoordinator()
    const t0 = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 0, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, appendProfile)

    let sentOptions: DshGenerateOptions | undefined
    const agent = makeAgent('s1')
    const runner = new KeepaliveRunner({
      llm: {
        stream(options) {
          sentOptions = options
          return (async function* (): AsyncIterable<DshStreamChunk> {
            yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 0 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
      agents: { list: () => [agent], get: () => agent },
      coordinator: coord,
      getReplaySnapshot: () => ({ request: makeReplay('s1'), profile: appendProfile, generation: 1 }),
      onProbeSettled: () => {},
      now: () => t0 + 10_000,
    })

    const res = await runner.triggerManual('s1')
    expect(res.status).toBe('success')
    const lastMsg = sentOptions?.messages.at(-1)
    expect(lastMsg).toEqual({ role: 'user', content: [{ type: 'text', text: '.' }] })
    await runner.dispose()
  })

  it('never burns a ticket or trips circuit breaker when agent.runMaintenance throws synchronously (busy race)', async () => {
    const coord = new KeepaliveCoordinator()
    const t0 = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 0, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, claude)
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: t0 + 400_000 })

    const agent = makeAgent('s1', { throwInMaintenance: true })
    const llmStream = vi.fn()
    const runner = new KeepaliveRunner({
      llm: { stream: llmStream },
      agents: { list: () => [agent], get: () => agent },
      coordinator: coord,
      getReplaySnapshot: () => ({ request: makeReplay('s1'), profile: claude, generation: 1 }),
      onProbeSettled: () => {},
      now: () => t0 + 270_000,
    })

    const outcome = await runner.triggerManual('s1')
    expect(outcome).toEqual({ status: 'skipped', reason: 'busy' })
    expect(llmStream).not.toHaveBeenCalled()
    expect(coord.evaluateSession('s1', t0 + 270_000).consecutiveCount).toBe(0)
    expect(coord.evaluateSession('s1', t0 + 270_000).circuitStatus).toBe('closed')
    await runner.dispose()
  })

  it('escapes promptly when an uncooperative adapter ignores AbortSignal on timeout or caller cancellation', async () => {
    const coord = new KeepaliveCoordinator()
    const t0 = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 0, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, claude)

    const agent = makeAgent('s1')
    const settled: ProbeSettledEvent[] = []
    let returnCalled = false
    const runner = new KeepaliveRunner({
      llm: {
        stream() {
          // Deliberately ignores AbortSignal and hangs forever!
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => new Promise<IteratorResult<DshStreamChunk>>(() => {}),
                return: () => {
                  returnCalled = true
                  return new Promise<IteratorResult<DshStreamChunk>>(() => {})
                },
              }
            },
          }
        },
      },
      agents: { list: () => [agent], get: () => agent },
      coordinator: coord,
      getReplaySnapshot: () => ({ request: makeReplay('s1'), profile: claude, generation: 1 }),
      onProbeSettled: e => settled.push(e),
      now: () => t0 + 10_000,
      probeTimeoutMs: 5_000,
      iteratorCleanupTimeoutMs: 30,
    })

    const caller = new AbortController()
    const pending = runner.triggerManual('s1', caller.signal)
    setTimeout(() => caller.abort(new Error('caller cancelled')), 20)
    const outcome = await pending

    expect(outcome.status).toBe('aborted')
    expect(returnCalled).toBe(true)
    expect(settled).toHaveLength(1)
    expect(settled[0]?.status).toBe('aborted')
    await runner.dispose()
  })

  it('handles real DSH discriminated finish.reason { kind: error | aborted, failure } chunks and enforces circuit breaker on manual ping', async () => {
    const coord = new KeepaliveCoordinator({ circuitFailureThreshold: 2 })
    let nowMs = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: nowMs,
      usage: { inputTokens: 0, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, claude)
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: nowMs + 600_000 })

    const agent = makeAgent('s1')
    const runner = new KeepaliveRunner({
      llm: {
        stream() {
          return (async function* (): AsyncIterable<DshStreamChunk> {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UPSTREAM', message: '502 Bad Gateway' } } }
          })()
        },
      },
      agents: { list: () => [agent], get: () => agent },
      coordinator: coord,
      getReplaySnapshot: () => ({ request: makeReplay('s1'), profile: claude, generation: 1 }),
      onProbeSettled: () => {},
      now: () => nowMs,
    })

    nowMs += 270_000
    const r1 = await runner.triggerManual('s1')
    expect(r1.status).toBe('error')
    if (r1.status === 'error') expect(r1.error).toContain('502 Bad Gateway')

    nowMs += 1_000
    const r2 = await runner.triggerManual('s1')
    expect(r2.status).toBe('error')

    expect(coord.evaluateSession('s1', nowMs + 500).circuitStatus).toBe('open')

    // Manual ping MUST respect open circuit breaker rather than bypassing accounting!
    const r3 = await runner.triggerManual('s1')
    expect(r3).toEqual({ status: 'skipped', reason: 'circuit-open' })
    await runner.dispose()
  })
})
