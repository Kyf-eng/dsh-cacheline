import { describe, expect, it } from 'vitest'
import {
  DEFAULT_KEEPALIVE_CONFIG,
  KeepaliveCoordinator,
  evaluateKeepaliveEconomics,
  resolveProviderProfile,
} from '../src/index.js'

const claude = resolveProviderProfile('anthropic', 'claude-sonnet-4-5')
const openai = resolveProviderProfile('openai', 'gpt-4.1')
const deepseek = resolveProviderProfile('deepseek-account', 'deepseek-flash', [{
  provider: 'deepseek-account',
  model: 'deepseek-flash',
  pricing: { inputRate: 0.30, outputRate: 1.20, cacheReadRate: 0.006, cacheWriteRate: 0.30 },
}])
const customRelay = resolveProviderProfile('my-relay', 'claude-sonnet-4-5')

describe('keepalive: defaults & economics stop-loss', () => {
  it('uses user-confirmed defaults: 15k min tokens, 3 max consecutive, 3 max concurrent', () => {
    expect(DEFAULT_KEEPALIVE_CONFIG.minCachedTokens).toBe(15_000)
    expect(DEFAULT_KEEPALIVE_CONFIG.maxConsecutiveKeepalives).toBe(3)
    expect(DEFAULT_KEEPALIVE_CONFIG.maxConcurrentSessions).toBe(3)
    expect(DEFAULT_KEEPALIVE_CONFIG.maxSpendRatio).toBe(0.65)
  })

  it('allows up to 3 consecutive Anthropic keepalives well below rebuild cost and blocks the 4th', () => {
    const e0 = evaluateKeepaliveEconomics(20_000, 0, claude)
    expect(e0.allowed).toBe(true)
    expect(e0.reason).toBe('allowed')
    expect(e0.cacheRebuildCostUsd).toBeCloseTo(0.069, 6) // (3.75 - 0.30) * 20k / 1e6
    expect(e0.nextProbeCostUsd!).toBeLessThan(0.007)
    expect(e0.projectedSpendUsd!).toBeLessThan(e0.spendLimitUsd!)

    const e3 = evaluateKeepaliveEconomics(20_000, 3, claude)
    expect(e3.allowed).toBe(false)
    expect(e3.reason).toBe('consecutive-limit')

    // Nonzero consecutiveCount without priorSpendUsd must decline authorization!
    const missingPrior = evaluateKeepaliveEconomics(20_000, 1, openai)
    expect(missingPrior.allowed).toBe(false)
    expect(missingPrior.reason).toBe('invalid-input')
  })

  it('enforces strict 65% spend-limit ceiling and rejects unverified relays, no-discount pricing, and unknown append-probe overhead', () => {
    expect(evaluateKeepaliveEconomics(20_000, 0, customRelay).reason).toBe('unverified-pricing')

    const flatRelay = resolveProviderProfile('my-relay', 'flat', [{
      provider: 'my-relay',
      ttlMs: 300_000,
      pricing: { inputRate: 2, outputRate: 8, cacheReadRate: 2, cacheWriteRate: 2 },
    }])
    expect(evaluateKeepaliveEconomics(20_000, 0, flatRelay).reason).toBe('no-cache-discount')

    const appendRelayNoTokens = resolveProviderProfile('my-relay', 'claude-sonnet-4-5', [{
      provider: 'my-relay',
      ttlMs: 300_000,
      keepaliveReplayMode: 'append-probe',
      pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 },
    }])
    expect(evaluateKeepaliveEconomics(20_000, 0, appendRelayNoTokens).reason).toBe('unknown-probe-overhead')

    // On OpenAI gpt-4o (50% discount: cacheRead=1.25, cacheWrite=2.50 -> rebuild savings = 1.25/M, probe = 1.25/M):
    // 1 single probe costs 100% of rebuild savings -> mathematically unprofitable -> MUST block!
    const gpt4o = resolveProviderProfile('openai', 'gpt-4o')
    const unprofitable = evaluateKeepaliveEconomics(20_000, 0, gpt4o)
    expect(unprofitable.allowed).toBe(false)
    expect(unprofitable.reason).toBe('spend-limit')

    // Even if caller passes maxSpendRatio: 0.9, effective spendLimitUsd is capped at 0.65 and stays consistent!
    const capped = evaluateKeepaliveEconomics(20_000, 0, claude, {
      maxSpendRatio: 0.9,
      priorSpendUsd: 0.044, // rebuild = 0.069, 65% = 0.04485 -> 0.044 + ~0.006 > 0.04485
    })
    expect(capped.allowed).toBe(false)
    expect(capped.reason).toBe('spend-limit')
    expect(capped.spendLimitUsd).toBeCloseTo(0.65 * capped.cacheRebuildCostUsd!, 10)
  })
})

describe('keepalive: coordinator 4 safety gates, focus lease, concurrency cap, circuit breaker, and stale ticks', () => {
  it('enforces focus lease (auto-stops on blur/visibility hidden/macOS sleep expiry) and generating gate', () => {
    const coord = new KeepaliveCoordinator()
    const t0 = 1_000_000

    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 100, outputTokens: 50, cacheWriteTokens: 20_000 },
    }, claude)

    // Before due time (TTL 300s, lead 30s -> due at t0 + 270_000)
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: t0 + 290_000 })
    expect(coord.evaluateSession('s1', t0 + 100_000).reason).toBe('not-due')

    // At due time with valid focus lease -> eligible!
    const dueTime = t0 + 270_000
    expect(coord.evaluateSession('s1', dueTime).eligible).toBe(true)

    // While generating -> blocked!
    coord.setGenerating('s1', true)
    expect(coord.evaluateSession('s1', dueTime).reason).toBe('generating')
    coord.setGenerating('s1', false)
    // Starting generation marked previous snapshot stale!
    expect(coord.evaluateSession('s1', dueTime).reason).toBe('stale-snapshot')

    // Fresh turn 2 recorded
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: dueTime,
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 20_000 },
    }, claude)
    const due2 = dueTime + 270_000

    // Focus lease expired (e.g. Mac slept or browser closed!) -> blocked!
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: due2 - 1 })
    expect(coord.evaluateSession('s1', due2).reason).toBe('focus-required')

    // Valid lease restored -> eligible!
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: due2 + 10_000 })
    expect(coord.evaluateSession('s1', due2).eligible).toBe(true)
  })

  it('keeps DeepSeek long-opaque auto-disabled by default but allows manual Overtime Lock', () => {
    const coord = new KeepaliveCoordinator()
    const t0 = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 'ds',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 25_000 },
    }, deepseek)
    coord.updateFocusLease('ds', { focused: true, visible: true, expiresAtMs: t0 + 500_000 })

    expect(coord.evaluateSession('ds', t0 + 300_000).reason).toBe('auto-disabled')

    // Engage manual Overtime Lock -> becomes due at opaqueProbeIntervalMs (300_000)
    coord.setOvertimeLock('ds', { enabled: true })
    expect(coord.evaluateSession('ds', t0 + 300_000).eligible).toBe(true)
  })

  it('enforces global concurrency cap of 3, prioritizing focused session then earliest-due locked sessions', () => {
    const coord = new KeepaliveCoordinator()
    const base = 1_000_000

    const add = (id: string, offsetMs: number, lock: boolean) => {
      coord.recordTurnSnapshot({
        sessionId: id,
        generation: 1,
        capturedAtMs: base + offsetMs,
        usage: { inputTokens: 20_000, outputTokens: 10 },
      }, openai)
      if (lock) coord.setOvertimeLock(id, { enabled: true })
    }

    add('bg-earliest', 0, true)
    add('bg-second', 1_000, true)
    add('bg-third', 2_000, true)
    add('focused-latest', 5_000, false)

    const now = base + 275_000
    coord.updateFocusLease('focused-latest', { focused: true, visible: true, expiresAtMs: now + 20_000 })

    const selected = coord.selectDueSessions(now)
    expect(selected.map(s => s.sessionId)).toEqual(['focused-latest', 'bg-earliest', 'bg-second'])
    expect(coord.evaluateSession('bg-third', now).reason).toBe('concurrency-limit')
  })

  it('handles circuit breaker trips, half-open recovery, stale completions, and state serialization', () => {
    const coord = new KeepaliveCoordinator()
    const t0 = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 100, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, claude)
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: t0 + 900_000 })

    const t1 = t0 + 270_000
    const ticket1 = coord.beginProbe('s1', t1)
    expect(ticket1).not.toBeNull()
    expect(coord.evaluateSession('s1', t1 + 100).reason).toBe('in-flight')
    coord.completeProbe(ticket1!, { status: 'error' }, t1 + 500)

    const ticket2 = coord.beginProbe('s1', t1 + 600)
    expect(ticket2).not.toBeNull()
    coord.completeProbe(ticket2!, { status: 'error' }, t1 + 1_000)

    // 2 consecutive errors -> circuit open!
    expect(coord.evaluateSession('s1', t1 + 2_000).circuitStatus).toBe('open')
    expect(coord.evaluateSession('s1', t1 + 2_000).reason).toBe('circuit-open')

    // Reset circuit and test stale completion when new turn arrives mid-probe
    coord.resetCircuit('s1')
    const ticket3 = coord.beginProbe('s1', t1 + 3_000)
    expect(ticket3).not.toBeNull()
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: t1 + 3_500,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 22_000 },
    }, claude)
    // Stale ticket completion releases slot without incrementing generation 2's counters
    coord.completeProbe(ticket3!, { status: 'success' }, t1 + 4_000)
    expect(coord.evaluateSession('s1', t1 + 4_100).consecutiveCount).toBe(0)

    // Export / import round-trip preserves config & locks defensively
    coord.setOvertimeLock('s1', { enabled: true })
    const exported = coord.exportState()
    const restored = new KeepaliveCoordinator()
    restored.importState(exported)
    expect(restored.exportState()).toEqual(exported)
  })

  it('refreshes cached/uncached token telemetry after a partial-hit probe and blocks overspending', () => {
    const coord = new KeepaliveCoordinator({ minCachedTokens: 5_000 })
    const t0 = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 0, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, claude)
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: t0 + 900_000 })

    const t1 = t0 + 270_000
    const ticket = coord.beginProbe('s1', t1)!
    expect(ticket).not.toBeNull()
    // Partial hit: 10k cached read + 10k uncached input -> cost = $0.033015 (already ~74% of 65% cap if repeated!)
    coord.completeProbe(ticket, {
      status: 'success',
      usage: { inputTokens: 10_000, outputTokens: 1, cacheReadTokens: 10_000, cacheWriteTokens: 0 },
    }, t1 + 1_000)

    const t2 = t1 + 1_000 + 270_000
    const nextEval = coord.evaluateSession('s1', t2)
    expect(nextEval.eligible).toBe(false)
    expect(nextEval.reason).toBe('spend-limit')

    // Also verify billed error telemetry refreshes usage so a retry cannot overspend!
    const coordErr = new KeepaliveCoordinator({ minCachedTokens: 5_000 })
    coordErr.recordTurnSnapshot({
      sessionId: 's2',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 0, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, claude)
    coordErr.updateFocusLease('s2', { focused: true, visible: true, expiresAtMs: t0 + 900_000 })
    const errTicket = coordErr.beginProbe('s2', t1)!
    coordErr.completeProbe(errTicket, {
      status: 'error',
      usage: { inputTokens: 10_000, outputTokens: 1, cacheReadTokens: 10_000, cacheWriteTokens: 0 },
    }, t1 + 500)
    const retryEval = coordErr.evaluateSession('s2', t1 + 1_000)
    expect(retryEval.eligible).toBe(false)
    expect(retryEval.reason).toBe('spend-limit')
  })

  it('bounds keepalive lead for short TTLs so a successful probe schedules strictly in the future', () => {
    const shortTtlRelay = resolveProviderProfile('my-relay', 'short', [{
      provider: 'my-relay',
      ttlMs: 20_000,
      autoKeepaliveDefault: true,
      pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 },
    }])
    const coord = new KeepaliveCoordinator() // default lead is 30_000 > 20_000 TTL!
    const t0 = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 0, outputTokens: 10, cacheWriteTokens: 20_000 },
    }, shortTtlRelay)
    coord.updateFocusLease('s1', { focused: true, visible: true, expiresAtMs: t0 + 100_000 })

    const cd = coord.getSessionCountdown('s1', t0)
    expect(cd.dueAtMs).toBeGreaterThan(t0)
    expect(cd.dueAtMs).toBe(t0 + 10_000) // half of 20s TTL
    expect(coord.evaluateSession('s1', t0).reason).toBe('not-due')
  })

  it('quotes manual probes without reserving and rejects an expired sliding cache before spending', () => {
    const coord = new KeepaliveCoordinator()
    const capturedAtMs = 1_000
    const expiry = capturedAtMs + claude.ttlMs!
    coord.recordTurnSnapshot({
      sessionId: 'paid', generation: 1, capturedAtMs,
      usage: { inputTokens: 0, outputTokens: 1, cacheWriteTokens: 100_000 },
    }, claude)
    const quote = coord.evaluateManualProbe('paid', expiry - 1)
    expect(quote).toMatchObject({ eligible: true, reason: 'allowed', economics: { allowed: true } })
    expect(quote.economics?.nextProbeCostUsd).toBeCloseTo(0.030015, 8)
    expect(coord.evaluateManualProbe('paid', expiry - 1)).toEqual(quote)
    for (const now of [expiry, expiry + 1_000]) {
      expect(coord.evaluateManualProbe('paid', now)).toEqual({ eligible: false, reason: 'cache-expired', economics: null })
      expect(coord.beginManualProbe('paid', now)).toEqual({ reason: 'cache-expired' })
      expect(coord.evaluateSession('paid', now).consecutiveCount).toBe(0)
    }
  })

  it('returns the same economic denial and quote used at admission', () => {
    const coord = new KeepaliveCoordinator({ maxConsecutiveKeepalives: 0 })
    coord.recordTurnSnapshot({
      sessionId: 's', generation: 1, capturedAtMs: 0,
      usage: { inputTokens: 0, outputTokens: 1, cacheWriteTokens: 100_000 },
    }, claude)
    expect(coord.evaluateManualProbe('s', 1)).toMatchObject({
      eligible: false, reason: 'consecutive-limit', economics: { allowed: false, reason: 'consecutive-limit' },
    })
    expect(coord.beginManualProbe('s', 1)).toEqual({ reason: 'consecutive-limit' })
  })

  it('supports manual probe reservation (bypassing timing/focus while still enforcing circuit/spend/concurrency) and live profile updates', () => {
    const coord = new KeepaliveCoordinator()
    const t0 = 1_000_000
    coord.recordTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: t0,
      usage: { inputTokens: 0, outputTokens: 20, cacheWriteTokens: 20_000 },
    }, claude)

    // Before due time & unfocused -> normal beginProbe is null, but beginManualProbe reserves a real ticket!
    expect(coord.beginProbe('s1', t0 + 10_000)).toBeNull()
    const res = coord.beginManualProbe('s1', t0 + 10_000)
    expect('ticket' in res).toBe(true)
    if ('ticket' in res) {
      coord.completeProbe(res.ticket, {
        status: 'success',
        usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 0 },
      }, t0 + 11_000)
      expect(coord.evaluateSession('s1', t0 + 12_000).consecutiveCount).toBe(1)
    }

    // Live profile update disabling autoKeepaliveDefault takes effect immediately while keeping counters!
    const disabled = resolveProviderProfile('anthropic', 'claude-sonnet-4-5', [
      { provider: 'anthropic', model: 'claude-sonnet-4-5', autoKeepaliveDefault: false },
    ])
    coord.updateSessionProfile('s1', disabled)
    const afterUpdate = coord.evaluateSession('s1', t0 + 281_000)
    expect(afterUpdate.consecutiveCount).toBe(1)
    expect(afterUpdate.reason).toBe('auto-disabled')
  })
})
