import { describe, expect, it } from 'vitest'
import {
  CachelineLedger,
  buildTurnSnapshot,
  computeContributorGrade,
  diffTurnSnapshots,
  resolveProviderProfile,
} from '../src/index.js'

const claude = resolveProviderProfile('anthropic', 'claude-sonnet-4-5')
const relay = resolveProviderProfile('my-relay', 'claude-sonnet-4-5')

describe('ledger', () => {
  it('computes token-weighted hit rate and exact net savings (read discount - write premium - keepalive spend)', () => {
    const ledger = new CachelineLedger()

    // Turn 1: cache write 20k tokens -> write premium = (3.75 - 3.00) * 20k / 1e6 = $0.015; cacheRead = 0
    ledger.recordTurn({
      sessionId: 's1',
      profile: claude,
      usage: { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 20_000 },
    })

    // Turn 2: cache read 20k tokens -> read discount = (3.00 - 0.30) * 20k / 1e6 = $0.054
    ledger.recordTurn({
      sessionId: 's1',
      profile: claude,
      usage: { inputTokens: 500, outputTokens: 200, cacheReadTokens: 20_000, cacheWriteTokens: 0 },
    })

    // Keepalive probe: 20k read + 0 write + 1 output -> (0.3 * 20_000 + 15 * 1) / 1e6 = $0.006015
    ledger.recordProbe({
      sessionId: 's1',
      profile: claude,
      usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 0 },
    })

    const summary = ledger.getSessionSummary('s1')
    expect(summary.turns).toBe(2)
    expect(summary.probes).toBe(1)
    expect(summary.unreportedTurns).toBe(0)
    expect(summary.unpricedTurns).toBe(0)
    // Weighted hit rate = 20_000 / (21_000 + 20_500)
    expect(summary.observedHitRate).toBeCloseTo(20_000 / 41_500, 8)
    expect(summary.latestTurnHitRate).toBeCloseTo(20_000 / 20_500, 8)
    expect(summary.readDiscountUsd).toBeCloseTo(0.054, 8)
    expect(summary.writePremiumUsd).toBeCloseTo(0.015, 8)
    expect(summary.keepaliveSpendUsd).toBeCloseTo(0.006015, 8)
    expect(summary.accountedNetSavingsUsd).toBeCloseTo(0.054 - 0.015 - 0.006015, 8)
    expect(summary.netSavingsUsd).toBeCloseTo(summary.accountedNetSavingsUsd, 8)
  })

  it('never pads unreported cache telemetry with zeros and sets netSavingsUsd to null when incomplete', () => {
    const ledger = new CachelineLedger()

    ledger.recordTurn({
      sessionId: 's1',
      profile: relay,
      usage: { inputTokens: 10_000, outputTokens: 500 },
    })
    ledger.recordProbe({
      sessionId: 's1',
      profile: relay,
      billedSpendUsd: -2, // invalid negative billed spend must be treated as unpriced!
    })

    const summary = ledger.getSessionSummary('s1')
    expect(summary.unreportedTurns).toBe(1)
    expect(summary.unpricedTurns).toBe(1)
    expect(summary.unpricedProbes).toBe(1)
    expect(summary.observedHitRate).toBeNull()
    expect(summary.latestTurnHitRate).toBeNull()
    expect(summary.keepaliveSpendUsd).toBe(0)
    expect(summary.netSavingsUsd).toBeNull()
  })

  it('tracks contributor health board grades A–F sorted worst-first and preserves null USD estimates', () => {
    const ledger = new CachelineLedger()

    const makeTurn = (gen: number, text: string) => buildTurnSnapshot({
      sessionId: 's1',
      generation: gen,
      capturedAtMs: gen * 1000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [
        { name: 'deployment:persona-prefix', text: 'Stable prefix.' },
        { name: 'thirdparty:noisy', text },
        { name: 'tool:bash', text: 'x'.repeat(2000) },
      ],
    })

    const t1 = makeTurn(1, 'tick: 1')
    const t2 = makeTurn(2, 'tick: 2')
    const t3 = makeTurn(3, 'tick: 3')
    const t4 = makeTurn(4, 'tick: 4')

    ledger.recordBlame(diffTurnSnapshots(t1, t2))
    ledger.recordBlame(diffTurnSnapshots(t2, t3))
    ledger.recordBlame(diffTurnSnapshots(t3, t4))

    const board = ledger.getHealthBoard()
    expect(board[0]?.attribution.sectionName).toBe('thirdparty:noisy')
    expect(board[0]?.invalidations).toBe(3)
    expect(board[0]?.grade).toBe('F')
    expect(board[0]?.estimatedWastedUsd).toBeNull()

    const stable = board.find(c => c.attribution.sectionName === 'deployment:persona-prefix')
    expect(stable?.invalidations).toBe(0)
    expect(stable?.grade).toBe('A')

    expect(computeContributorGrade({ comparedTurns: 20, invalidations: 1, estimatedWastedTokens: 50, wastedBytes: 200 })).toBe('B')
    expect(computeContributorGrade({ comparedTurns: 5, invalidations: 1, estimatedWastedTokens: 500, wastedBytes: 2000 })).toBe('C')
    expect(computeContributorGrade({ comparedTurns: 5, invalidations: 2, estimatedWastedTokens: 500, wastedBytes: 2000 })).toBe('D')
  })

  it('supports resetSession, resetAll, and defensive version-1 JSON state import/export', () => {
    const ledger = new CachelineLedger()
    ledger.recordTurn({
      sessionId: 's1',
      profile: claude,
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 10_000, cacheWriteTokens: 0 },
    })
    ledger.recordTurn({
      sessionId: 's2',
      profile: claude,
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5_000, cacheWriteTokens: 0 },
    })

    expect(ledger.listSessionIds().sort()).toEqual(['s1', 's2'])
    const state = ledger.exportState()

    const restored = new CachelineLedger()
    restored.importState(state)
    expect(restored.getGlobalSummary().turns).toBe(2)
    expect(restored.getSessionSummary('s1').turns).toBe(1)

    restored.resetSession('s1')
    expect(restored.listSessionIds()).toEqual(['s2'])
    expect(restored.getGlobalSummary().turns).toBe(2)

    restored.resetAll()
    expect(restored.getGlobalSummary().turns).toBe(0)
    expect(restored.listSessionIds()).toEqual([])

    expect(() => restored.importState({ ...state, version: 2 as unknown as 1 })).toThrow(RangeError)
  })

  it('marks probes with missing cache telemetry incomplete while preserving known subtotal, requires write telemetry on discounted-write routes, and ignores cross-route blame', () => {
    const ledger = new CachelineLedger()

    // Verified relay with discounted cache write (cacheWriteRate < inputRate)
    const discountedRelay = resolveProviderProfile('my-relay', 'disc', [{
      provider: 'my-relay',
      ttlMs: 300_000,
      pricing: { inputRate: 4, outputRate: 12, cacheReadRate: 0.4, cacheWriteRate: 2 },
    }])

    // Turn omits cacheWriteTokens -> incomplete on discounted-write route!
    ledger.recordTurn({
      sessionId: 's1',
      profile: discountedRelay,
      usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 10_000 },
    })
    expect(ledger.getSessionSummary('s1').unreportedWriteTurns).toBe(1)
    expect(ledger.getSessionSummary('s1').netSavingsUsd).toBeNull()

    // Probe reports only inputTokens: 0, outputTokens: 1 (missing cacheReadTokens) -> incomplete!
    const ledger2 = new CachelineLedger()
    ledger2.recordTurn({
      sessionId: 's1',
      profile: claude,
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 20_000, cacheWriteTokens: 0 },
    })
    ledger2.recordProbe({
      sessionId: 's1',
      profile: claude,
      usage: { inputTokens: 0, outputTokens: 1 },
    })
    const s2 = ledger2.getSessionSummary('s1')
    expect(s2.unpricedProbes).toBe(1)
    expect(s2.keepaliveSpendUsd).toBeGreaterThan(0) // known subtotal preserved
    expect(s2.netSavingsUsd).toBeNull() // never falsely exact!

    // Equal write & input rate ($2/M) on a non-OpenAI relay omitting cacheWriteTokens still marks probe incomplete!
    const equalWriteRelay = resolveProviderProfile('my-relay', 'eq-write', [{
      provider: 'my-relay',
      ttlMs: 300_000,
      pricing: { inputRate: 2, outputRate: 8, cacheReadRate: 0.2, cacheWriteRate: 2 },
    }])
    const ledger3 = new CachelineLedger()
    ledger3.recordProbe({
      sessionId: 's1',
      profile: equalWriteRelay,
      usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 20_000 },
    })
    expect(ledger3.getSessionSummary('s1').unpricedProbes).toBe(1)
    expect(ledger3.getSessionSummary('s1').netSavingsUsd).toBeNull()

    // Cross-route model switch must not penalize healthy contributors
    const snapA = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [{ name: 'deployment:persona-prefix', text: 'Prompt A' }],
    })
    const snapB = buildTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: 2000,
      provider: 'openai',
      model: 'gpt-4.1',
      sections: [{ name: 'deployment:persona-prefix', text: 'Prompt B' }],
    })
    ledger2.recordBlame(diffTurnSnapshots(snapA, snapB))
    expect(ledger2.getHealthBoard()).toEqual([])
  })
})
