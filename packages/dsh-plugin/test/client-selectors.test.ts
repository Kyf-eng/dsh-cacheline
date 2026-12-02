import { describe, expect, it } from 'vitest'
import { DEFAULT_KEEPALIVE_CONFIG, KeepaliveCoordinator } from '@dsh-cacheline/core'
import type { KeepaliveConfig, XRaySegment } from '@dsh-cacheline/core'
import { isValidProviderOverride as hostIsValidProviderOverride } from '../src/host/storage.js'
import type { CachelineLinkState } from '../src/client/optimistic.js'
import {
  canApproveSection,
  describeApprovedRules,
  derivePillSummary,
  findContributorSegmentIndex,
  findLiveSection,
  emptyOverrideDraft,
  findCulpritSegmentIndex,
  formatBytes,
  formatCountdown,
  formatPercent,
  formatTokens,
  formatUsd,
  hasUnverifiedCustomPricing,
  isValidKeepaliveConfig,
  isValidProviderOverride,
  keepaliveDraftFrom,
  layoutXRay,
  overrideToDraft,
  selectFilteredHealthBoard,
  validateKeepaliveDraft,
  validateProviderOverride,
  validateProviderOverrides,
} from '../src/client/selectors.js'
import { createFormatter } from '../src/client/format.js'
import { en, zh } from '../src/client/locales.js'
import {
  attribution,
  BASE_MS,
  createTranslator,
  DEFAULT_CONFIG,
  ENV_ATTRIBUTION,
  makeBlame,
  makeEvaluation,
  makeHealth,
  makeLedger,
  makePolicy,
  makeProfile,
  makeRule,
  makeSection,
  makeSession,
  policyWithRules,
  segment,
} from './client-fixtures.js'

const LIVE: CachelineLinkState = { status: 'live', attempt: 0, lastError: null, everConnected: true }
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)

describe('layoutXRay', () => {
  it('lays out proportional widths that sum to 100', () => {
    const layout = layoutXRay([segment(0, 500, 'cached'), segment(500, 750, 'mutated'), segment(750, 1000, 'new-tail')], 1_000, 400)
    expect(layout.blocks.map((block) => block.widthPercent)).toEqual([50, 25, 25])
    expect(layout.blocks.map((block) => block.leftPercent)).toEqual([0, 50, 75])
    expect(layout.minPx).toBe(6)
    expect(layout.maxBlocks).toBe(57)
  })

  it('clamps slivers up to minPx and rebalances wider blocks proportionally', () => {
    const layout = layoutXRay(
      [segment(0, 6_000, 'cached'), segment(6_000, 6_002, 'mutated'), segment(6_002, 10_000, 'invalidated-downstream')],
      10_000,
      400,
    )
    const [a, b, c] = layout.blocks.map((block) => block.widthPercent)
    const minPercent = (6 / 400) * 100
    expect(b).toBeCloseTo(minPercent, 10)
    expect(a! + b! + c!).toBeCloseTo(100, 10)
    // The wide blocks keep their 60:40 ratio after giving up room for the sliver.
    expect(a! / c!).toBeCloseTo(6_000 / 3_998, 10)
  })

  it('merges down to maxBlocks in three passes without ever merging a mutated segment', () => {
    const statuses = ['cached', 'new-tail', 'dynamic-tail', 'invalidated-downstream'] as const
    const segments: XRaySegment[] = []
    let byte = 0
    for (let i = 0; i < 240; i++) {
      const size = i % 37 === 0 ? 900 : 3 + (i % 5)
      const status = i % 29 === 7 ? 'mutated' : statuses[i % statuses.length]!
      segments.push(segment(byte, byte + size, status))
      byte += size
    }
    const width = 300
    const layout = layoutXRay(segments, byte, width, 1_200)
    const minPercent = (layout.minPx / width) * 100

    expect(layout.maxBlocks).toBe(Math.floor(width / (layout.minPx + 1)))
    expect(layout.blocks.length).toBeLessThanOrEqual(layout.maxBlocks)
    expect(sum(layout.blocks.map((block) => block.widthPercent))).toBeCloseTo(100, 9)
    for (const block of layout.blocks) {
      expect(block.widthPercent).toBeGreaterThanOrEqual(minPercent - 1e-9)
      const members = block.segmentIndices.map((index) => segments[index]!)
      if (members.some((member) => member.status === 'mutated')) {
        expect(block.segmentIndices).toHaveLength(1)
        expect(block.status).toBe('mutated')
      }
      // Members are contiguous and in byte order.
      expect(block.segmentIndices).toEqual([...block.segmentIndices].sort((x, y) => x - y))
    }
    // Every segment maps to exactly one block.
    const covered = layout.blocks.flatMap((block) => block.segmentIndices).sort((x, y) => x - y)
    expect(covered).toEqual(segments.map((_, index) => index))
    for (const [index, blockIndex] of layout.blockOfSegment.entries()) {
      expect(layout.blocks[blockIndex]!.segmentIndices).toContain(index)
    }
    // The caret lands inside the block that holds the first differing byte.
    const caretBlock = layout.blocks.find((block) => 1_200 >= block.startByte && 1_200 < block.endByte)!
    expect(1_200).toBeGreaterThanOrEqual(caretBlock.startByte)
    expect(1_200).toBeLessThan(caretBlock.endByte)
    expect(layout.culpritLeftPercent!).toBeGreaterThanOrEqual(caretBlock.leftPercent)
    expect(layout.culpritLeftPercent!).toBeLessThanOrEqual(caretBlock.leftPercent + caretBlock.widthPercent)
  })

  it('keeps mutated segments separate even when they alone exceed maxBlocks', () => {
    const segments = Array.from({ length: 20 }, (_, i) => segment(i * 10, i * 10 + 10, 'mutated'))
    const layout = layoutXRay(segments, 200, 60)
    expect(layout.maxBlocks).toBe(8)
    expect(layout.blocks).toHaveLength(20)
    expect(sum(layout.blocks.map((block) => block.widthPercent))).toBeCloseTo(100, 9)
  })

  it('positions the caret proportionally and handles degenerate input', () => {
    const blame = makeBlame()
    const layout = layoutXRay(blame.segments, blame.nextBytes, 1_000, blame.firstDifferenceByte, findCulpritSegmentIndex(blame))
    expect(layout.culpritBlockIndex).toBe(1)
    expect(layout.culpritLeftPercent).toBeCloseTo(41, 0)
    // A removed tail puts the boundary at/after the end: caret at 100%, no block blamed.
    const tail = layoutXRay(blame.segments, blame.nextBytes, 1_000, blame.nextBytes, null)
    expect(tail.culpritLeftPercent).toBe(100)
    expect(tail.culpritBlockIndex).toBeNull()
    expect(layoutXRay([], 0, 0).blocks).toEqual([])
    const zero = layoutXRay([segment(0, 0, 'cached'), segment(0, 0, 'new-tail')], 0, 0)
    expect(zero.blocks.map((block) => block.widthPercent)).toEqual([100])
    expect(findCulpritSegmentIndex(blame)).toBe(1)
    expect(findCulpritSegmentIndex(makeBlame({ firstDifferenceByte: null }))).toBe(1)
    expect(findCulpritSegmentIndex(null)).toBeNull()
  })

  it('attributes the culprit by contributor identity, never to the successor at the first differing byte', () => {
    const clock = attribution('section', 'custom:clock', { sourcePlugin: 'clock-plugin', risk: 'low' })
    const policySegment = attribution('section', 'plan:policy', { risk: 'low' })
    // `custom:clock` was removed: the unchanged `plan:policy` now starts at the first differing byte.
    const removed = makeBlame({
      firstDifferenceByte: 4_000,
      culprit: { attribution: clock, recommendation: 'review-dynamic-section', volatileVariables: [] },
      segments: [
        segment(0, 4_000, 'cached', attribution('section', 'identity')),
        segment(4_000, 6_000, 'mutated', policySegment),
        segment(6_000, 10_000, 'invalidated-downstream', attribution('tool', 'tool:bash')),
      ],
    })
    expect(findCulpritSegmentIndex(removed)).toBeNull()
    expect(layoutXRay(removed.segments, removed.nextBytes, 400, 4_000, null).culpritBlockIndex).toBeNull()
    // Same label but a different plugin is a different contributor.
    const lookalike = makeBlame({
      culprit: { attribution: { ...ENV_ATTRIBUTION, sourcePlugin: 'plugin-x' }, recommendation: 'inspect-source', volatileVariables: [] },
    })
    expect(findCulpritSegmentIndex(lookalike)).toBeNull()
    expect(findContributorSegmentIndex(removed, policySegment)).toBe(1)
    expect(findContributorSegmentIndex(removed, clock)).toBeNull()
  })
})

describe('derivePillSummary', () => {
  const policy = makePolicy()
  const timed = (remainingMs: number, patch = {}) =>
    makeSession({ evaluation: makeEvaluation({ expiresAtMs: BASE_MS + remainingMs }), ...patch })

  it('derives all eight states', () => {
    expect(derivePillSummary(null, policy, LIVE, BASE_MS).state).toBe('empty')
    expect(derivePillSummary(makeSession({ latestGeneration: null }), policy, LIVE, BASE_MS).state).toBe('empty')
    expect(derivePillSummary(null, policy, { ...LIVE, status: 'incompatible' }, BASE_MS)).toMatchObject({ state: 'error', errorReason: 'incompatible' })
    expect(derivePillSummary(null, policy, { status: 'reconnecting', attempt: 2, everConnected: false, lastError: 'HTTP 502' }, BASE_MS))
      .toMatchObject({ state: 'error', errorReason: 'connection' })
    expect(derivePillSummary(makeSession({ evaluation: makeEvaluation({ circuitStatus: 'open' }) }), policy, LIVE, BASE_MS))
      .toMatchObject({ state: 'error', errorReason: 'circuit-open' })
    expect(derivePillSummary(timed(100_000, { isGenerating: true }), policy, LIVE, BASE_MS).state).toBe('generating')
    expect(derivePillSummary(makeSession({ profile: makeProfile({ ttlKind: 'long-opaque', ttlMs: null }) }), policy, LIVE, BASE_MS))
      .toMatchObject({ state: 'opaque', ringProgress: 1 })
    expect(derivePillSummary(makeSession(), policy, LIVE, BASE_MS)).toMatchObject({ state: 'unknown', remainingMs: null, ringProgress: 0 })
    expect(derivePillSummary(timed(-1), policy, LIVE, BASE_MS)).toMatchObject({ state: 'expired', remainingMs: 0, ringProgress: 0 })
    // 20 % of a 300 s TTL = 60 s.
    expect(derivePillSummary(timed(60_000), policy, LIVE, BASE_MS)).toMatchObject({ state: 'expiring', ringProgress: 0.2 })
    expect(derivePillSummary(timed(150_000), policy, LIVE, BASE_MS)).toMatchObject({ state: 'warm', ringProgress: 0.5, remainingMs: 150_000 })
    // keepaliveLeadMs wins when it exceeds the fraction.
    const longLead = makePolicy({ keepaliveConfig: { ...DEFAULT_CONFIG, keepaliveLeadMs: 120_000 } })
    expect(derivePillSummary(timed(100_000), longLead, LIVE, BASE_MS).state).toBe('expiring')
  })

  it('never fabricates hit rate or savings', () => {
    const honest = derivePillSummary(
      makeSession({ ledger: makeLedger({ turns: 3, unreportedTurns: 2, unpricedTurns: 1, accountedNetSavingsUsd: 0.12 }) }),
      policy,
      LIVE,
      BASE_MS,
    )
    expect(honest.observedHitRate).toBeNull()
    expect(honest.netSavingsUsd).toBeNull()
    expect(honest).toMatchObject({ accountedNetSavingsUsd: 0.12, unreportedTurns: 2, unpricedTurns: 1, turns: 3 })

    const known = derivePillSummary(makeSession({ ledger: makeLedger({ observedHitRate: 0, netSavingsUsd: 0 }) }), policy, LIVE, BASE_MS)
    // A genuinely reported 0 stays 0 (distinct from null).
    expect(known.observedHitRate).toBe(0)
    expect(known.netSavingsUsd).toBe(0)
  })

  it('reports the Overtime Lock with its remaining time and stale links', () => {
    const locked = derivePillSummary(
      makeSession({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 60_000 } }),
      policy,
      { ...LIVE, status: 'reconnecting' },
      BASE_MS,
    )
    expect(locked).toMatchObject({ overtimeLocked: true, lockExpiresAtMs: BASE_MS + 60_000, lockRemainingMs: 60_000, stale: true })
    const lapsed = derivePillSummary(makeSession({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS - 1 } }), policy, LIVE, BASE_MS)
    expect(lapsed.overtimeLocked).toBe(false)
    const forever = derivePillSummary(makeSession({ overtimeLock: { enabled: true } }), policy, LIVE, BASE_MS)
    expect(forever).toMatchObject({ overtimeLocked: true, lockExpiresAtMs: null, lockRemainingMs: null, stale: false })
  })
})

describe('canApproveSection', () => {
  const session = makeSession({
    latestSections: [
      makeSection('env', 'static-prefix', 'medium', [], 0),
      makeSection('rules', 'static-prefix', 'high', ['imperative-rule'], 1),
      makeSection('dsh:identity', 'static-prefix', 'high', ['protected-anchor'], 2),
      makeSection('tool:bash', 'static-prefix', 'high', ['instruction-section'], 3),
      makeSection('memory', 'dynamic', 'low', [], 4),
      makeSection('env', 'static-prefix', 'low', [], 5, 'plugin-b'),
    ],
  })
  const live = (name: string, plugin?: string) => findLiveSection(session, name, plugin)

  it('matches live sections by name AND contributor plugin', () => {
    expect(live('env')?.originalIndex).toBe(0)
    expect(live('env', 'plugin-b')?.originalIndex).toBe(5)
    expect(live('env', 'plugin-c')).toBeNull()
  })

  it('accepts static-prefix sections that are not immovable or already covered', () => {
    expect(canApproveSection(live('env'), makePolicy())).toMatchObject({ eligible: true, highRisk: false, reason: null, needsReview: false })
    expect(canApproveSection(live('rules'), makePolicy())).toMatchObject({ eligible: true, highRisk: true })
  })

  it('rejects protected anchors, immovable, dynamic, approved, and missing sections', () => {
    expect(canApproveSection(live('dsh:identity'), makePolicy())).toMatchObject({ eligible: false, reason: 'protected' })
    expect(canApproveSection(live('tool:bash'), makePolicy())).toMatchObject({ eligible: false, reason: 'immovable' })
    expect(canApproveSection(live('memory'), makePolicy())).toMatchObject({ eligible: false, reason: 'not-static-prefix' })
    expect(canApproveSection(live('env'), policyWithRules([makeRule('env', 'medium')])))
      .toMatchObject({ eligible: false, reason: 'already-approved' })
    // A rule for another contributor does not cover this one.
    expect(canApproveSection(live('env'), policyWithRules([makeRule('env', 'medium', [], 'plugin-b')]))).toMatchObject({ eligible: true })
    expect(canApproveSection(null, makePolicy())).toMatchObject({ eligible: false, reason: 'not-live' })
  })

  it('asks for re-review when the live risk outgrew the reviewed rule', () => {
    const stale = policyWithRules([makeRule('rules', 'medium', [])])
    expect(canApproveSection(live('rules'), stale)).toMatchObject({ eligible: true, needsReview: true })
    const views = describeApprovedRules(stale, session)
    expect(views).toEqual([{ rule: makeRule('rules', 'medium', []), inactive: true, needsReview: true }])
    const active = describeApprovedRules(policyWithRules([makeRule('env', 'medium')], { mode: 'with-approved-overrides' }), session)
    expect(active).toEqual([{ rule: makeRule('env', 'medium'), inactive: false, needsReview: false }])
  })
})

describe('formatters', () => {
  it('formats percents without rounding partial values to 0 or 100', () => {
    expect(formatPercent(0.873)).toBe('87')
    expect(formatPercent(0.996)).toBe('99.6')
    expect(formatPercent(0.9999)).toBe('99.99')
    expect(formatPercent(0.0004)).toBe('0.04')
    expect(formatPercent(1)).toBe('100')
    expect(formatPercent(0)).toBe('0')
    expect(formatPercent(Number.NaN)).toBe('—')
  })

  it('formats with the active DSH UI language from the locale dictionary', () => {
    const zhFmt = createFormatter(createTranslator(zh).t)
    const enFmt = createFormatter(createTranslator(en).t)
    expect(zhFmt.localeTag).toBe('zh-CN')
    expect(enFmt.localeTag).toBe('en-US')
    expect(enFmt.integer(12_345)).toBe('12,345')
    expect(zhFmt.list(['a', 'b'])).toBe('a、b')
    expect(enFmt.list(['a', 'b'])).toBe('a, b')
    expect(zhFmt.labeled('建议', '固定下来')).toBe('建议：固定下来')
    expect(enFmt.plural('xray.bytes', 1, { count: '1' })).toBe('1 byte')
    expect(enFmt.plural('xray.bytes', 2, { count: '2' })).toBe('2 bytes')
    expect(zhFmt.plural('xray.bytes', 1, { count: '1' })).toBe('1 字节')
    expect(zhFmt.usd(1.5)).toMatch(/1\.50/)
    expect(formatUsd(0.00001, 'zh-CN')).toMatch(/^<.*0\.0001$/)
    // A translator without the meta key falls back to en-US instead of the browser locale.
    expect(createFormatter((key) => key).localeTag).toBe('en-US')
  })

  it('formats USD, tokens, bytes and countdowns', () => {
    expect(formatUsd(1.5)).toBe('$1.50')
    expect(formatUsd(0.0123)).toBe('$0.012')
    expect(formatUsd(0.0021)).toBe('$0.0021')
    expect(formatUsd(-0.5)).toBe('-$0.500')
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(0.00001)).toBe('<$0.0001')
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(1_234)).toBe('1.23k')
    expect(formatTokens(100_000)).toBe('100k')
    expect(formatTokens(1_500_000)).toBe('1.5M')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1_536)).toBe('1.5 KB')
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB')
    expect(formatCountdown(0)).toBe('0:00')
    expect(formatCountdown(-5)).toBe('0:00')
    expect(formatCountdown(500)).toBe('0:01')
    expect(formatCountdown(61_000)).toBe('1:01')
    expect(formatCountdown(3_661_000)).toBe('1:01:01')
  })
})

describe('draft validators match the host rules', () => {
  const candidates: unknown[] = [
    {},
    { provider: 'relay', model: 'claude-*' },
    { ttlKind: 'sliding' },
    { ttlKind: 'sliding', ttlMs: null },
    { ttlKind: 'sliding', ttlMs: 300_000 },
    { ttlKind: 'sliding', ttlMs: 0 },
    { ttlKind: 'sliding', ttlMs: 1.5 },
    { ttlKind: 'long-opaque' },
    { ttlKind: 'forever' },
    { ttlMs: -1 },
    { autoKeepaliveDefault: 'yes' },
    { breakpointStyle: 'anthropic-cache-control', maxBreakpoints: 4 },
    { maxBreakpoints: 2.5 },
    { keepaliveReplayMode: 'exact-replay', probeInputTokens: 12 },
    { probeInputTokens: -3 },
    { pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 } },
    { pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3 } },
    { pricing: { inputRate: 3, outputRate: 15, cacheReadRate: -1, cacheWriteRate: 3.75 } },
    { pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75, extra: 1 } },
    { pricing: null },
    { verified: true },
    { verified: 'true' },
    { unknownField: 1 },
    null,
    [],
  ]

  it('isValidProviderOverride agrees with src/host/storage.ts on every candidate', () => {
    for (const candidate of candidates) {
      expect(isValidProviderOverride(candidate), JSON.stringify(candidate)).toBe(hostIsValidProviderOverride(candidate))
    }
  })

  it('validates provider override drafts', () => {
    expect(validateProviderOverride({ ...emptyOverrideDraft('a'), ttlKind: 'sliding' }))
      .toEqual({ ok: false, errors: { ttlMs: 'ttl-required' } })
    expect(validateProviderOverride({ ...emptyOverrideDraft('a'), ttlKind: 'sliding', ttlMode: 'clear' }))
      .toEqual({ ok: false, errors: { ttlMs: 'ttl-required' } })
    expect(validateProviderOverride({ ...emptyOverrideDraft('a'), ttlKind: 'sliding', ttlMode: 'set', ttlMs: '1.5' }))
      .toEqual({ ok: false, errors: { ttlMs: 'positive-integer' } })
    expect(validateProviderOverride({ ...emptyOverrideDraft('a'), ttlMode: 'set', ttlMs: '0' }))
      .toEqual({ ok: false, errors: { ttlMs: 'positive-integer' } })
    expect(validateProviderOverride({ ...emptyOverrideDraft('a'), ttlMode: 'set', ttlMs: '' }))
      .toEqual({ ok: false, errors: { ttlMs: 'required' } })
    expect(validateProviderOverride({
      ...emptyOverrideDraft('a'),
      pricingMode: 'set',
      pricing: { inputRate: '3', outputRate: '', cacheReadRate: '-1', cacheWriteRate: 'x' },
    })).toEqual({
      ok: false,
      errors: { 'pricing.outputRate': 'required', 'pricing.cacheReadRate': 'non-negative', 'pricing.cacheWriteRate': 'number' },
    })

    const valid = validateProviderOverride({
      ...emptyOverrideDraft('a'),
      provider: ' relay ',
      model: 'claude-*',
      ttlKind: 'sliding',
      ttlMode: 'set',
      ttlMs: '300000',
      pricingMode: 'set',
      pricing: { inputRate: '3', outputRate: '15', cacheReadRate: '0.3', cacheWriteRate: '3.75' },
      verified: true,
    })
    expect(valid).toEqual({
      ok: true,
      value: {
        provider: 'relay',
        model: 'claude-*',
        ttlKind: 'sliding',
        ttlMs: 300_000,
        pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 },
        verified: true,
      },
    })
    expect(valid.ok && hostIsValidProviderOverride(valid.value)).toBe(true)
  })

  it('always serializes verified explicitly, so an unchecked custom price can never authorize spend', () => {
    const custom = {
      ...emptyOverrideDraft('a'),
      model: 'relay-*',
      pricingMode: 'set' as const,
      pricing: { inputRate: '3', outputRate: '15', cacheReadRate: '0.3', cacheWriteRate: '3.75' },
    }
    expect(custom.verified).toBe(false)
    expect(hasUnverifiedCustomPricing(custom)).toBe(true)
    const result = validateProviderOverride(custom)
    expect(result).toEqual({
      ok: true,
      value: { model: 'relay-*', pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 }, verified: false },
    })
    expect(result.ok && hostIsValidProviderOverride(result.value)).toBe(true)
    expect(validateProviderOverride(emptyOverrideDraft('b'))).toEqual({ ok: true, value: { verified: false } })
  })

  it('round-trips inherit / explicit null / numeric pricing and TTL, and flags spending', () => {
    const overrides = [
      { model: 'deepseek-*', ttlKind: 'sliding', ttlMs: 600_000, autoKeepaliveDefault: false, maxBreakpoints: 2, probeInputTokens: 8, verified: false },
      { provider: 'relay', verified: true, pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0.1, cacheWriteRate: 1.25 } },
      { model: 'cleared', ttlMs: null, pricing: null, verified: false },
    ] as const
    const drafts = overrides.map((override, i) => overrideToDraft(override, `k${i}`))
    expect(drafts.map((draft) => [draft.ttlMode, draft.pricingMode])).toEqual([['set', 'inherit'], ['inherit', 'set'], ['clear', 'clear']])
    const result = validateProviderOverrides(drafts)
    expect(result).toEqual({ ok: true, overrides, spendsMoney: true })
    // A legacy override without `verified` is shown unchecked and saved as an explicit `false`.
    expect(validateProviderOverrides([overrideToDraft({ model: 'x' }, 'k')])).toEqual({ ok: true, overrides: [{ model: 'x', verified: false }], spendsMoney: false })
    const invalid = validateProviderOverrides([{ ...emptyOverrideDraft('bad'), ttlKind: 'sliding' }])
    expect(invalid).toEqual({ ok: false, errors: { bad: { ttlMs: 'ttl-required' } } })
  })

  it('validates keepalive drafts like the core coordinator and sends only changed keys', () => {
    const draft = keepaliveDraftFrom(DEFAULT_CONFIG)
    expect(validateKeepaliveDraft(draft, DEFAULT_CONFIG)).toEqual({ ok: true, config: DEFAULT_CONFIG, patch: {} })

    const changed = validateKeepaliveDraft({ ...draft, maxConsecutiveKeepalives: '5', maxSpendRatio: '0.5' }, DEFAULT_CONFIG)
    expect(changed).toMatchObject({ ok: true, patch: { maxConsecutiveKeepalives: 5, maxSpendRatio: 0.5 } })
    expect(() => new KeepaliveCoordinator(DEFAULT_KEEPALIVE_CONFIG).updateConfig(changed.ok ? changed.patch : {})).not.toThrow()

    expect(validateKeepaliveDraft({ ...draft, maxConsecutiveKeepalives: '2.5', keepaliveLeadMs: '-1', minCachedTokens: '', circuitCooldownMs: 'abc' }, DEFAULT_CONFIG))
      .toEqual({
        ok: false,
        errors: { maxConsecutiveKeepalives: 'integer', keepaliveLeadMs: 'non-negative', minCachedTokens: 'required', circuitCooldownMs: 'number' },
      })
  })

  it('isValidKeepaliveConfig agrees with KeepaliveCoordinator.updateConfig', () => {
    const variants: Partial<Record<keyof KeepaliveConfig, unknown>>[] = [
      {},
      { maxConsecutiveKeepalives: 2.5 },
      { maxConcurrentSessions: -1 },
      { circuitFailureThreshold: 1.1 },
      { maxSpendRatio: 0.3 },
      { keepaliveLeadMs: Number.POSITIVE_INFINITY },
      { opaqueProbeIntervalMs: Number.NaN },
      { minCachedTokens: 1.5 },
      { circuitCooldownMs: '5' },
    ]
    for (const variant of variants) {
      const config = { ...DEFAULT_KEEPALIVE_CONFIG, ...variant }
      let coreAccepts = true
      try {
        new KeepaliveCoordinator(DEFAULT_KEEPALIVE_CONFIG).updateConfig(config as KeepaliveConfig)
      } catch {
        coreAccepts = false
      }
      expect(isValidKeepaliveConfig(config), JSON.stringify(variant)).toBe(coreAccepts)
    }
  })
})

describe('selectFilteredHealthBoard', () => {
  const board = [
    makeHealth('env', 'D', { invalidations: 4, comparedTurns: 5, estimatedWastedTokens: 900 }),
    makeHealth('identity', 'A', { invalidations: 0, estimatedWastedTokens: 0 }),
    makeHealth('tool:bash', 'F', { kind: 'tool', invalidations: 3, comparedTurns: 3, estimatedWastedTokens: 200 }),
    makeHealth('user#2', 'B', { kind: 'message', invalidations: 6, comparedTurns: 20, estimatedWastedTokens: 5_000, confidence: 'unknown' }),
  ]
  const labels = (rows: ReturnType<typeof selectFilteredHealthBoard>) => rows.map((row) => row.attribution.label)

  it('sorts by grade, wasted tokens, invalidations and invalidation rate', () => {
    expect(labels(selectFilteredHealthBoard(board, { sort: 'grade', kind: 'all', hideA: false }))).toEqual(['tool:bash', 'env', 'user#2', 'identity'])
    expect(labels(selectFilteredHealthBoard(board, { sort: 'wastedTokens', kind: 'all', hideA: false }))).toEqual(['user#2', 'env', 'tool:bash', 'identity'])
    expect(labels(selectFilteredHealthBoard(board, { sort: 'invalidations', kind: 'all', hideA: false }))).toEqual(['user#2', 'env', 'tool:bash', 'identity'])
    expect(labels(selectFilteredHealthBoard(board, { sort: 'invalidationRate', kind: 'all', hideA: false }))).toEqual(['tool:bash', 'env', 'user#2', 'identity'])
  })

  it('filters by kind and hides A grades without mutating the input', () => {
    expect(labels(selectFilteredHealthBoard(board, { sort: 'grade', kind: 'section', hideA: true }))).toEqual(['env'])
    expect(labels(selectFilteredHealthBoard(board, { sort: 'grade', kind: 'tool', hideA: false }))).toEqual(['tool:bash'])
    expect(labels(board)).toEqual(['env', 'identity', 'tool:bash', 'user#2'])
  })
})
