import { describe, expect, it } from 'vitest'
import {
  computeContributorGrade,
  DEFAULT_KEEPALIVE_CONFIG,
  isSectionApprovalSatisfied as coreIsSectionApprovalSatisfied,
  isSectionImmovable as coreIsSectionImmovable,
  KeepaliveCoordinator,
  resolveProviderProfile,
} from '@dsh-cacheline/core'
import type {
  ContributorHealth,
  DynamicSectionApproval,
  KeepaliveConfig,
  ProviderProfileOverride,
  SectionRiskLevel,
  SectionRiskReasonCode,
  SessionBlockReason,
  XRaySegment,
} from '@dsh-cacheline/core'
import { isValidProviderOverride as hostIsValidProviderOverride } from '../src/host/storage.js'
import type { CachelineLinkState } from '../src/client/optimistic.js'
import {
  approveTier,
  buildSegmentRows,
  canApproveSection,
  canonicalJson,
  draftVerification,
  derivePillSummary,
  deriveCompareNotice,
  deriveLocalMatch,
  deriveLockView,
  deriveProviderHit,
  deriveTtlView,
  describeHealth,
  emptyOverrideDraft,
  findContributorSegmentIndex,
  findCulpritSegmentIndex,
  findLiveSection,
  formatBytes,
  formatCountdown,
  formatPercent,
  formatTokens,
  formatUsd,
  hasUnverifiedCustomPricing,
  healthScore,
  isCompileOn,
  isSectionApprovalSatisfied,
  isSectionImmovable,
  isValidKeepaliveConfig,
  isValidProviderOverride,
  keepaliveDraftFrom,
  liveLastApproval,
  matchesRoute,
  overrideToDraft,
  presetOfDuration,
  selectHealthRows,
  STRIP_MAX_CELLS,
  summarizeHealth,
  validateKeepaliveDraft,
  validateProviderOverride,
  validateProviderOverrides,
  type ProviderOverrideDraft,
  type SegmentTable,
} from '../src/client/selectors.js'
import { createFormatter } from '../src/client/format.js'
import { en, zh } from '../src/client/locales.js'
import type { CachelinePolicyView, SessionSectionView } from '../src/shared/protocol.js'
import type { LastApprovalInfo } from '../src/client/ui-store.js'
import {
  attribution,
  BASE_MS,
  blameOf,
  createTranslator,
  DEFAULT_CONFIG,
  ENV_ATTRIBUTION,
  makeBlame,
  makeBreakpoint,
  makeEvaluation,
  makeHealth,
  makeLedger,
  makeManualProbe,
  makePolicy,
  makeProfile,
  makeRule,
  makeSection,
  makeSession,
  makeUsage,
  policyWithRules,
  sectionAt,
  segment,
} from './client-fixtures.js'

const LIVE: CachelineLinkState = { status: 'live', attempt: 0, lastError: null, everConnected: true }
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)

const lastApprovalFor = (sectionName: string, sourcePlugin: string | null = null): LastApprovalInfo => ({
  sessionId: 's1',
  hostInstanceId: 'host-a',
  sectionName,
  sourcePlugin,
  undoToken: 'tok-1',
  appliedInMode: 'with-approved-overrides',
})

// ---------------------------------------------------------------------------------------------
// Core mirrors

describe('core mirrors', () => {
  const LEVELS: readonly SectionRiskLevel[] = ['low', 'medium', 'high']
  const SUBSETS: readonly (readonly SectionRiskReasonCode[])[] = [
    [],
    ['imperative-rule'],
    ['complete-section'],
    ['instruction-section'],
    ['imperative-rule', 'positional-reference'],
    ['protected-anchor', 'mixed-context'],
    ['declarative-context', 'unclassified', 'directive-language'],
  ]

  it('isSectionImmovable and isSectionApprovalSatisfied equal core over levels × reasons × plugins', () => {
    let checked = 0
    for (const level of LEVELS) {
      for (const codes of SUBSETS) {
        const risk = { level, reasons: codes.map((code) => ({ code })) }
        expect(isSectionImmovable(risk), JSON.stringify(risk)).toBe(coreIsSectionImmovable(risk))
        for (const sectionPlugin of [undefined, 'p'] as const) {
          const section = { name: 'env', risk, ...(sectionPlugin === undefined ? {} : { sourcePlugin: sectionPlugin }) }
          for (const ruleLevel of LEVELS) {
            for (const ruleCodes of SUBSETS) {
              for (const rulePlugin of [undefined, null, 'p'] as const) {
                const rule: DynamicSectionApproval = {
                  sectionName: 'env',
                  ...(rulePlugin === undefined ? {} : { sourcePlugin: rulePlugin }),
                  approvedRiskLevel: ruleLevel,
                  approvedRiskReasons: [...ruleCodes].sort(),
                }
                expect(isSectionApprovalSatisfied(section, rule)).toBe(coreIsSectionApprovalSatisfied(section, rule))
                checked++
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(3 * 7 * 2 * 3 * 7 * 3)
    // A different name never satisfies.
    expect(isSectionApprovalSatisfied({ name: 'other', risk: { level: 'low', reasons: [] } }, makeRule('env'))).toBe(false)
  })

  it('matchesRoute agrees with resolveProviderProfile on exact, *, prefix, suffix, infix, case and whitespace', () => {
    const patterns = ['claude-sonnet-4-5', '*', 'claude-*', '*-4-5', 'claude-*-4-5', '*sonnet*', 'CLAUDE-*', '  claude-*  ', 'gpt-*', 'claude**5', 'a*b*c', 'ab*b', '']
    const values = ['claude-sonnet-4-5', 'Claude-Opus-4-5', ' gpt-4o ', 'abc', 'abxbc', 'ab', 'abb', 'claude-5']
    const TTL = 123_456
    for (const pattern of patterns) {
      for (const value of values) {
        const byModel = resolveProviderProfile('relay', value, [{ model: pattern, ttlMs: TTL }]).ttlMs === TTL
        const byProvider = resolveProviderProfile(value, 'some-model', [{ provider: pattern, ttlMs: TTL }]).ttlMs === TTL
        expect(matchesRoute(value, pattern), `${JSON.stringify(pattern)} ~ ${JSON.stringify(value)}`).toBe(byModel)
        expect(matchesRoute(value, pattern)).toBe(byProvider)
      }
    }
    expect(matchesRoute('anything', undefined)).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------
// Hit cards

describe('deriveProviderHit', () => {
  it('shows this turn’s reported fraction, counting a missing cache write as 0', () => {
    const full = deriveProviderHit(makeSession({
      latestUsage: makeUsage({ inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0 }),
      latestBlame: makeBlame({ providerHitRate: 0.9 }),
    }))
    expect(full).toEqual({ rate: 0.9, readTokens: 9_000, totalTokens: 10_000, basis: 'this-turn', why: null })
    expect(full.readTokens! / full.totalTokens!).toBe(full.rate)

    const noWrite = deriveProviderHit(makeSession({
      latestUsage: { inputTokens: 1_000, outputTokens: 1, cacheReadTokens: 3_000 },
      ledger: makeLedger({ latestTurnHitRate: 0.75 }),
    }))
    expect(noWrite).toMatchObject({ rate: 0.75, readTokens: 3_000, totalTokens: 4_000, basis: 'this-turn' })
  })

  it('keeps a reported 0 as a real 0%, distinct from unknown', () => {
    const zero = deriveProviderHit(makeSession({
      latestUsage: makeUsage({ inputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 5_000 }),
      latestBlame: makeBlame({ providerHitRate: 0 }),
    }))
    expect(zero).toMatchObject({ rate: 0, readTokens: 0, totalTokens: 10_000, basis: 'this-turn' })
  })

  it('labels an earlier turn’s rate while this one generates, without a fraction', () => {
    const generating = deriveProviderHit(makeSession({
      isGenerating: true,
      latestUsage: null,
      ledger: makeLedger({ latestTurnHitRate: 0.4 }),
    }))
    expect(generating).toEqual({ rate: 0.4, readTokens: null, totalTokens: null, basis: 'earlier', why: null })
  })

  it('explains unknown rates and never turns them into 0', () => {
    expect(deriveProviderHit(makeSession({ latestUsage: null }))).toEqual({
      rate: null, readTokens: null, totalTokens: null, basis: 'none', why: 'no-usage',
    })
    expect(deriveProviderHit(makeSession({ latestUsage: null, isGenerating: true })).why).toBe('generating')
    const noCache = deriveProviderHit(makeSession({ latestUsage: { inputTokens: 1_000, outputTokens: 10 } }))
    expect(noCache).toMatchObject({ rate: null, basis: 'none', why: 'no-cache-fields' })
  })

  it('uses the ledger rate on the first turn (no comparison yet)', () => {
    const first = deriveProviderHit(makeSession({
      latestBlame: null,
      latestUsage: makeUsage({ inputTokens: 500, cacheReadTokens: 500 }),
      ledger: makeLedger({ latestTurnHitRate: 0.5 }),
    }))
    expect(first).toMatchObject({ rate: 0.5, readTokens: 500, totalTokens: 1_000, basis: 'this-turn' })
  })
})

describe('deriveLocalMatch', () => {
  it('is a local byte comparison, null without a comparison or bytes', () => {
    expect(deriveLocalMatch(null)).toEqual({ ratio: null, matchedBytes: null, totalBytes: null })
    expect(deriveLocalMatch(makeBlame({ nextBytes: 0 }))).toEqual({ ratio: null, matchedBytes: null, totalBytes: null })
    expect(deriveLocalMatch(makeBlame())).toEqual({ ratio: 0.41, matchedBytes: 4_100, totalBytes: 10_000 })
  })
})

// ---------------------------------------------------------------------------------------------
// Segment table and strip

const ID = attribution('section', 'identity', { risk: 'low' })
const BASH = attribution('tool', 'Tool (bash)')
const READ = attribution('tool', 'Tool (read)')
const USER = attribution('message', 'Message (user)')
const ASSISTANT = attribution('message', 'Message (assistant)')
const MEMORY = attribution('message', 'memory', { sectionName: 'memory' })
const CLOCK = attribution('section', 'clock', { sourcePlugin: 'clock-plugin' })

/** identity (hit) · env split (cached sliver + change) · tools · messages · memory · clock tail · new user. */
function richSession(patch: Parameters<typeof makeSession>[0] = {}) {
  const blame = blameOf([
    segment(0, 1_000, 'cached', ID),
    segment(1_000, 1_200, 'cached', ENV_ATTRIBUTION),
    segment(1_200, 1_400, 'mutated', ENV_ATTRIBUTION),
    segment(1_400, 2_400, 'invalidated-downstream', BASH),
    segment(2_400, 3_400, 'invalidated-downstream', READ),
    segment(3_400, 3_600, 'invalidated-downstream', USER),
    segment(3_600, 3_800, 'invalidated-downstream', ASSISTANT),
    segment(3_800, 4_000, 'invalidated-downstream', MEMORY),
    segment(4_000, 4_100, 'dynamic-tail', CLOCK),
    segment(4_100, 4_500, 'new-tail', USER),
  ], { firstDifferenceByte: 1_200 })
  return makeSession({
    latestBlame: blame,
    latestSections: [
      sectionAt('identity', 0, 1_000),
      sectionAt('env', 1_000, 1_400, 'static-prefix', 'medium'),
      sectionAt('clock', 4_000, 4_100, 'dynamic', 'low', [], 'clock-plugin'),
    ],
    ...patch,
  })
}

describe('buildSegmentRows', () => {
  it('maps every core status, merges a split section and collapses tool / message runs', () => {
    const table = buildSegmentRows(richSession(), makePolicy(), null)
    expect(table.mode).toBe('compare')
    expect(table.generation).toBe(2)
    expect(table.rows.map((row) => [row.status, row.kind, row.label, row.segmentIndices])).toEqual([
      ['hit', 'section', 'identity', [0]],
      ['diff', 'section', 'env', [1, 2]],
      ['collateral', 'tool', null, [3, 4]],
      ['collateral', 'message', null, [5, 6]],
      ['collateral', 'message', 'memory', [7]],
      ['tail', 'section', 'clock', [8]],
      ['new', 'message', 'Message (user)', [9]],
    ])
    const env = table.rows[1]!
    expect(env).toMatchObject({ cachedBytes: 200, bytes: 400, isCulprit: true, memberCount: 1, startByte: 1_000, endByte: 1_400 })
    expect(env.section?.name).toBe('env')
    expect(table.rows[2]).toMatchObject({ memberCount: 2, memberLabels: ['Tool (bash)', 'Tool (read)'], cachedBytes: 0, section: null })
    // The largest member drives hover / pin.
    expect(env.selectIndex).toBe(1)
    expect(table.culpritRow).toBe(1)
    // Every segment resolves to its row (health drill-in pins arbitrary segments).
    expect([...table.rowOfSelect.entries()]).toEqual([[0, 0], [1, 1], [2, 1], [3, 2], [4, 2], [5, 3], [6, 3], [7, 4], [8, 5], [9, 6]])
    // Totals: exact bytes, core token estimates, hit and collateral sums.
    expect(table).toMatchObject({ totalBytes: 4_500, hitBytes: 1_200, collateralBytes: 2_600, collateralTokens: 650 })
    expect(table.totalTokens).toBe(sum(richSession().latestBlame!.segments.map((s) => s.estimatedTokens)))
    expect(table.rows.every((row) => row.estimatedTokens !== null)).toBe(true)
  })

  it('keeps a split tool out of the cached tool group', () => {
    const a = attribution('tool', 'a')
    const b = attribution('tool', 'b')
    const c = attribution('tool', 'c')
    const d = attribution('tool', 'd')
    const table = buildSegmentRows(makeSession({
      latestBlame: blameOf([
        segment(0, 500, 'cached', a),
        segment(500, 1_000, 'cached', b),
        segment(1_000, 1_200, 'cached', c),
        segment(1_200, 1_500, 'mutated', c),
        segment(1_500, 2_000, 'invalidated-downstream', d),
      ], { firstDifferenceByte: 1_200, culprit: { attribution: c, recommendation: 'inspect-source', volatileVariables: [] } }),
    }), makePolicy(), null)
    expect(table.rows.map((row) => [row.status, row.label, row.segmentIndices, row.cachedBytes])).toEqual([
      ['hit', null, [0, 1], 0],
      ['diff', 'c', [2, 3], 200],
      ['collateral', 'd', [4], 0],
    ])
  })

  it('finds the culprit by identity: a removed culprit leaves a shift row and no culprit row', () => {
    const removed = makeSession({
      latestBlame: blameOf([
        segment(0, 4_000, 'cached', ID),
        segment(4_000, 6_000, 'mutated', attribution('section', 'plan:policy')),
        segment(6_000, 10_000, 'invalidated-downstream', BASH),
      ], { firstDifferenceByte: 4_000, culprit: { attribution: CLOCK, recommendation: 'review-dynamic-section', volatileVariables: [] } }),
    })
    const table = buildSegmentRows(removed, makePolicy(), null)
    expect(table.culpritRow).toBeNull()
    expect(table.rows.map((row) => row.status)).toEqual(['hit', 'shift', 'collateral'])
    expect(table.rows.some((row) => row.isCulprit)).toBe(false)
  })

  it('numbers breakpoints by byte order: sections by endByte, tools on the last tool, the rest detached', () => {
    const table = buildSegmentRows(richSession({
      latestBreakpoints: [
        makeBreakpoint('tool', 'read', 0, 1),
        makeBreakpoint('system-section', 'identity', 1_000, 0),
        makeBreakpoint('system-section', 'ghost', 99_999, 7),
      ],
    }), makePolicy(), null)
    expect(table.rows[0]!.breakpoints).toEqual([1])
    expect(table.rows[2]!.breakpoints).toEqual([2])
    expect(table.detachedBreakpoints).toEqual([{ number: 3, target: 'system-section', name: 'ghost' }])
    expect(table.cells.filter((cell) => cell.breakpoint !== null).map((cell) => [cell.endByte, cell.breakpoint])).toEqual([[1_000, 1], [3_400, 2]])
  })

  it('lists sections only on turn 1, without token estimates, and resolves section breakpoints there', () => {
    const table = buildSegmentRows(makeSession({
      latestBlame: null,
      latestSections: [sectionAt('identity', 0, 800), sectionAt('memory', 802, 1_000, 'dynamic')],
      latestBreakpoints: [makeBreakpoint('system-section', 'identity', 800, 0), makeBreakpoint('tool', 'bash', 0, 3)],
    }), makePolicy(), null)
    expect(table).toMatchObject({ mode: 'single', generation: 2, cells: [], mark: null, totalTokens: null, totalBytes: 998, culpritRow: null })
    expect(table.rows.map((row) => [row.status, row.label, row.selectIndex, row.estimatedTokens, row.attribution, row.breakpoints])).toEqual([
      ['none', 'identity', 0, null, null, [1]],
      ['none', 'memory', 1, null, null, []],
    ])
    expect(table.detachedBreakpoints).toEqual([{ number: 2, target: 'tool', name: 'bash' }])
  })

  it('is empty without sections or a comparison', () => {
    const table = buildSegmentRows(makeSession(), makePolicy(), null)
    expect(table).toMatchObject({ mode: 'empty', rows: [], cells: [], mark: null, totalBytes: 0 })
  })

  it('derives approval chips: review, inactive, moved, stuck, next; undoable; orphan rules', () => {
    const sections = [
      sectionAt('env', 0, 100, 'static-prefix', 'medium'),
      sectionAt('memory', 100, 200, 'dynamic'),
      sectionAt('later', 200, 300, 'static-prefix'),
      sectionAt('clock', 300, 400, 'dynamic'),
    ]
    const session = makeSession({ latestSections: sections })
    const rules = [makeRule('env', 'medium'), makeRule('memory'), makeRule('clock'), makeRule('ghost')]
    const approvals = (policy: CachelinePolicyView, last: LastApprovalInfo | null = null) =>
      buildSegmentRows(session, policy, last).rows.map((row) => row.approval)

    const overrides = policyWithRules(rules, { mode: 'with-approved-overrides' })
    // memory is dynamic but a static section follows it, so it did not move; clock is last.
    expect(approvals(overrides)).toEqual(['next', 'stuck', 'none', 'moved'])
    expect(approvals(policyWithRules(rules))).toEqual(['inactive', 'inactive', 'none', 'inactive'])
    expect(approvals(policyWithRules([makeRule('env', 'low')], { mode: 'with-approved-overrides' }))).toEqual(['review', 'none', 'none', 'none'])

    const table = buildSegmentRows(session, overrides, lastApprovalFor('clock'))
    expect(table.rows.map((row) => row.undoable)).toEqual([false, false, false, true])
    expect(table.rows[3]!.rule).toEqual(makeRule('clock'))
    expect(table.orphanRules).toEqual([{ rule: makeRule('ghost'), inactive: false, undoable: false }])
    expect(buildSegmentRows(session, policyWithRules(rules), lastApprovalFor('ghost')).orphanRules)
      .toEqual([{ rule: makeRule('ghost'), inactive: true, undoable: true }])
  })
})

describe('strip cells', () => {
  /** 60 cached, the culprit, then 89 invalidated sections of varying size (150 segments). */
  function bigSession(breakpointAt?: number) {
    const segments: XRaySegment[] = []
    let at = 0
    for (let i = 0; i < 150; i++) {
      const bytes = 100 + ((i * 37) % 400)
      const status = i < 60 ? 'cached' : i === 60 ? 'mutated' : 'invalidated-downstream'
      segments.push(segment(at, at + bytes, status, attribution('section', `s${i}`)))
      at += bytes
    }
    const culprit = segments[60]!
    return makeSession({
      latestBlame: blameOf(segments, {
        firstDifferenceByte: culprit.startByte,
        culprit: { attribution: culprit.attribution, recommendation: 'inspect-source', volatileVariables: [] },
      }),
      latestBreakpoints: breakpointAt === undefined ? [] : [makeBreakpoint('system-section', `s${breakpointAt}`, segments[breakpointAt]!.endByte, breakpointAt)],
    })
  }

  it(`fits ${STRIP_MAX_CELLS} cells from 150 segments without merging the difference or crossing a breakpoint`, () => {
    const session = bigSession(20)
    const table = buildSegmentRows(session, makePolicy(), null)
    expect(table.rows).toHaveLength(150)
    expect(table.cells.length).toBeLessThanOrEqual(STRIP_MAX_CELLS)
    const diff = table.cells.filter((cell) => cell.status === 'diff')
    const culprit = session.latestBlame!.segments[60]!
    expect(diff).toEqual([expect.objectContaining({ startByte: culprit.startByte, endByte: culprit.endByte, rowIndices: [60] })])
    const boundary = session.latestBlame!.segments[20]!.endByte
    expect(table.cells.find((cell) => cell.endByte === boundary)?.breakpoint).toBe(1)
    expect(sum(table.cells.map((cell) => cell.bytes))).toBe(table.totalBytes)
    expect(new Set(table.cells.flatMap((cell) => cell.rowIndices)).size).toBe(150)
  })

  it('cuts a merged run at a breakpoint, and a split section yields a hit cell then a diff cell', () => {
    const a = attribution('tool', 'a')
    const b = attribution('tool', 'b')
    const run = buildSegmentRows(makeSession({
      latestBlame: blameOf([segment(0, 500, 'cached', a), segment(500, 1_000, 'cached', b)], { firstDifferenceByte: null, culprit: null }),
      latestBreakpoints: [makeBreakpoint('system-section', 'x', 500)],
    }), makePolicy(), null)
    expect(run.rows).toHaveLength(1)
    expect(run.cells.map((cell) => [cell.startByte, cell.endByte, cell.breakpoint])).toEqual([[0, 500, 1], [500, 1_000, null]])

    const rich = buildSegmentRows(richSession(), makePolicy(), null)
    expect(rich.cells.map((cell) => [cell.rowIndex, cell.status])).toEqual([
      [0, 'hit'], [1, 'hit'], [1, 'diff'], [2, 'collateral'], [3, 'collateral'], [4, 'collateral'], [5, 'tail'], [6, 'new'],
    ])
  })

  it('places the first-difference mark at the start, centre or end, the tail removal at the end, and none when identical', () => {
    const mark = (firstDifferenceByte: number | null, nextBytes?: number) => {
      const blame = blameOf([
        segment(0, 100, 'cached', ID),
        segment(100, 900, firstDifferenceByte !== null && firstDifferenceByte < 900 && firstDifferenceByte >= 100 ? 'mutated' : 'cached', ENV_ATTRIBUTION),
        segment(900, 1_000, 'new-tail', USER),
      ], { firstDifferenceByte, culprit: null, ...(nextBytes === undefined ? {} : { nextBytes }) })
      return buildSegmentRows(makeSession({ latestBlame: blame }), makePolicy(), null).mark
    }
    expect(mark(10)).toEqual({ cell: 0, at: 0.1, align: 'start', kind: 'first-diff' })
    expect(mark(500)).toEqual({ cell: 1, at: 0.5, align: 'center', kind: 'first-diff' })
    expect(mark(950)).toEqual({ cell: 2, at: 0.5, align: 'end', kind: 'first-diff' })
    expect(mark(1_000)).toEqual({ cell: 'end', at: 1, align: 'end', kind: 'tail-removed' })
    expect(mark(null)).toBeNull()
  })

  it('anchors the triangle on the first different byte, not the middle of a wide changed cell', () => {
    // A 10% cached prefix and a 90% changed cell: the difference is at 10% of the strip.
    const blame = blameOf([segment(0, 100, 'cached', ENV_ATTRIBUTION), segment(100, 1_000, 'mutated', ENV_ATTRIBUTION)], {
      firstDifferenceByte: 100,
      culprit: { attribution: ENV_ATTRIBUTION, recommendation: 'review-dynamic-section', volatileVariables: [] },
    })
    const table = buildSegmentRows(makeSession({ latestBlame: blame }), makePolicy(), null)
    expect(table.cells.map((cell) => cell.status)).toEqual(['hit', 'diff'])
    expect(table.mark).toEqual({ cell: 1, at: 0, align: 'start', kind: 'first-diff' })
  })
})

// ---------------------------------------------------------------------------------------------
// Compare notice

describe('deriveCompareNotice', () => {
  const ENV_LOW = attribution('section', 'env', { risk: 'low' })

  function notice(options: {
    readonly section?: SessionSectionView | null
    readonly policy?: CachelinePolicyView
    readonly last?: LastApprovalInfo | null
    readonly culpritStatus?: XRaySegment['status']
    readonly collateral?: boolean
    readonly culprit?: typeof ENV_LOW
  } = {}) {
    const culprit = options.culprit ?? ENV_LOW
    const segments = [
      segment(0, 1_000, 'cached', ID),
      segment(1_000, 1_200, options.culpritStatus ?? 'mutated', culprit),
      ...(options.collateral === false ? [] : [segment(1_200, 2_000, 'invalidated-downstream', BASH)]),
    ]
    const session = makeSession({
      latestBlame: blameOf(segments, {
        firstDifferenceByte: 1_000,
        culprit: { attribution: culprit, recommendation: 'review-dynamic-section', volatileVariables: [] },
      }),
      latestSections: options.section === undefined ? [sectionAt('env', 1_000, 1_200)] : options.section === null ? [] : [options.section],
    })
    const policy = options.policy ?? makePolicy()
    const last = options.last ?? null
    const table: SegmentTable = buildSegmentRows(session, policy, last)
    return deriveCompareNotice(session, policy, table, last)
  }

  it('returns null without a comparison, identical / unknown / removed otherwise', () => {
    const empty = makeSession()
    expect(deriveCompareNotice(empty, makePolicy(), buildSegmentRows(empty, makePolicy(), null), null)).toBeNull()
    // Same length: byte-identical; longer: the same prefix with new content appended.
    const identicalSession = makeSession({ latestBlame: makeBlame({ firstDifferenceByte: null, culprit: null, previousBytes: 10_000 }) })
    expect(deriveCompareNotice(identicalSession, makePolicy(), buildSegmentRows(identicalSession, makePolicy(), null), null)).toEqual({ kind: 'identical' })
    const appendedSession = makeSession({ latestBlame: makeBlame({ firstDifferenceByte: null, culprit: null }) })
    expect(deriveCompareNotice(appendedSession, makePolicy(), buildSegmentRows(appendedSession, makePolicy(), null), null)).toEqual({ kind: 'appended' })
    const unknownSession = makeSession({ latestBlame: makeBlame({ culprit: null }) })
    expect(deriveCompareNotice(unknownSession, makePolicy(), buildSegmentRows(unknownSession, makePolicy(), null), null)).toEqual({ kind: 'unknown' })
    // The culprit is absent from this turn: its unchanged successor starts at the first difference.
    const removed = makeSession({ latestBlame: makeBlame({ culprit: { attribution: CLOCK, recommendation: 'inspect-source', volatileVariables: [] } }) })
    expect(deriveCompareNotice(removed, makePolicy(), buildSegmentRows(removed, makePolicy(), null), null))
      .toEqual({ kind: 'removed', label: 'clock', tail: false })
    const tailRemoved = makeSession({ latestBlame: makeBlame({ firstDifferenceByte: 10_000, culprit: { attribution: CLOCK, recommendation: 'inspect-source', volatileVariables: [] } }) })
    expect(deriveCompareNotice(tailRemoved, makePolicy(), buildSegmentRows(tailRemoved, makePolicy(), null), null))
      .toEqual({ kind: 'removed', label: 'clock', tail: true })
  })

  it('treats a dynamic tail as expected, or as mid-prompt with a fix only in observe-only without a rule', () => {
    expect(notice({ culpritStatus: 'dynamic-tail', collateral: false })).toEqual({ kind: 'tail', label: 'env' })
    expect(notice({ culpritStatus: 'dynamic-tail' })).toEqual({ kind: 'mid', label: 'env', fix: null })
    expect(notice({ culpritStatus: 'dynamic-tail', policy: makePolicy({ mode: 'observe-only' }) }))
      .toEqual({ kind: 'mid', label: 'env', fix: 'enable-compile' })
    expect(notice({ culpritStatus: 'dynamic-tail', policy: policyWithRules([makeRule('env')], { mode: 'observe-only' }) }))
      .toEqual({ kind: 'mid', label: 'env', fix: null })
  })

  it('never offers approval for tools or messages', () => {
    expect(notice({ culprit: BASH })).toEqual({ kind: 'part', partKind: 'tool', label: 'Tool (bash)' })
    expect(notice({ culprit: USER })).toEqual({ kind: 'part', partKind: 'message', label: 'Message (user)' })
  })

  it('tiers approvable sections: low in one click, confirm for medium, high and re-review', () => {
    expect(notice()).toMatchObject({ kind: 'approvable', tier: 'low', needsReview: false, section: { name: 'env' } })
    expect(notice({ section: sectionAt('env', 1_000, 1_200, 'static-prefix', 'medium', ['directive-language']) }))
      .toMatchObject({ kind: 'approvable', tier: 'confirm', needsReview: false })
    expect(notice({ section: sectionAt('env', 1_000, 1_200, 'static-prefix', 'high', ['imperative-rule']) }))
      .toMatchObject({ kind: 'approvable', tier: 'confirm' })
    expect(notice({
      section: sectionAt('env', 1_000, 1_200, 'static-prefix', 'medium', ['positional-reference']),
      policy: policyWithRules([makeRule('env', 'low')]),
    })).toMatchObject({ kind: 'approvable', tier: 'confirm', needsReview: true })
  })

  it('reports approved rules as active / inactive and undoable by token', () => {
    const rule = makeRule('env')
    expect(notice({ policy: policyWithRules([rule], { mode: 'with-approved-overrides' }) }))
      .toEqual({ kind: 'approved', section: sectionAt('env', 1_000, 1_200), rule, active: true, undoable: false })
    expect(notice({ policy: policyWithRules([rule]), last: lastApprovalFor('env') }))
      .toMatchObject({ kind: 'approved', active: false, undoable: true })
  })

  it('blocks protected, immovable, not-static-prefix and not-live sections', () => {
    expect(notice({ section: sectionAt('env', 1_000, 1_200, 'static-prefix', 'high', ['protected-anchor']) }))
      .toMatchObject({ kind: 'blocked', reason: 'protected', label: 'env' })
    expect(notice({ section: sectionAt('env', 1_000, 1_200, 'static-prefix', 'high', ['complete-section']) }))
      .toMatchObject({ kind: 'blocked', reason: 'immovable' })
    expect(notice({ section: sectionAt('env', 1_000, 1_200, 'dynamic') })).toMatchObject({ kind: 'blocked', reason: 'not-static-prefix' })
    expect(notice({ section: null })).toEqual({ kind: 'blocked', label: 'env', section: null, reason: 'not-live' })
  })
})

// ---------------------------------------------------------------------------------------------
// Compile, Overtime Lock and TTL

describe('compile, lock and TTL views', () => {
  it('derives the compile switch from the mode', () => {
    expect(isCompileOn('observe-only')).toBe(false)
    expect(isCompileOn('safe-context-only')).toBe(true)
    expect(isCompileOn('with-approved-overrides')).toBe(true)
  })

  it('maps preset durations', () => {
    expect([900_000, 1_800_000, 3_600_000].map(presetOfDuration)).toEqual(['15m', '30m', '1h'])
    expect(presetOfDuration(null)).toBe('inf')
    expect(presetOfDuration(undefined)).toBe('inf')
    expect(presetOfDuration(123)).toBeNull()
  })

  it('infers the pressed preset only from an exact memo or an open-ended lock', () => {
    const deadline = BASE_MS + 3_600_000
    const finite = makeSession({ overtimeLock: { enabled: true, expiresAtMs: deadline } })
    expect(deriveLockView(makeSession({ overtimeLock: { enabled: true } }), undefined, true)).toMatchObject({ preset: 'inf', expiresAtMs: null })
    expect(deriveLockView(finite, { preset: '1h', expiresAtMs: deadline }, true)).toMatchObject({ preset: '1h', expiresAtMs: deadline, expired: false })
    // A lock of unknown origin (reload, another client) highlights no preset.
    expect(deriveLockView(finite, { preset: '1h', expiresAtMs: deadline - 1 }, true).preset).toBeNull()
    expect(deriveLockView(finite, undefined, true).preset).toBeNull()
    expect(deriveLockView(finite, { preset: '1h', expiresAtMs: deadline }, false)).toMatchObject({ preset: null, expired: true, expiresAtMs: null })
    expect(deriveLockView(makeSession(), undefined, false)).toMatchObject({ preset: null, expired: false })
  })

  it('reports why a running lock will not renew, ignoring transient reasons', () => {
    const lock = { enabled: true } as const
    const blocked = (reason: SessionBlockReason) =>
      deriveLockView(makeSession({ overtimeLock: lock, evaluation: makeEvaluation({ eligible: false, reason }) }), undefined, true).blockedReason
    expect(blocked('spend-limit')).toBe('spend-limit')
    expect(blocked('circuit-open')).toBe('circuit-open')
    for (const transient of ['not-due', 'in-flight', 'generating'] as const) expect(blocked(transient)).toBeNull()
    expect(deriveLockView(makeSession({ overtimeLock: lock, evaluation: makeEvaluation({ eligible: true, reason: null }) }), undefined, true).blockedReason).toBeNull()
  })

  it('derives the TTL card state, keeping, blocked reason and TTL source', () => {
    const policy = makePolicy()
    expect(deriveTtlView(makeSession({ latestGeneration: null }), policy).state).toBe('none')
    expect(deriveTtlView(makeSession({ profile: makeProfile({ ttlKind: 'long-opaque', ttlMs: null }) }), policy).state).toBe('opaque')
    expect(deriveTtlView(makeSession(), policy)).toMatchObject({ state: 'unknown', ttlMs: 300_000 })
    expect(deriveTtlView(makeSession({ evaluation: makeEvaluation({ expiresAtMs: BASE_MS + 1 }) }), policy))
      .toMatchObject({ state: 'timed', expiresAtMs: BASE_MS + 1 })

    expect(deriveTtlView(makeSession({ evaluation: makeEvaluation({ eligible: true, reason: null }) }), policy)).toMatchObject({ keeping: true, blocked: null })
    expect(deriveTtlView(makeSession({ evaluation: makeEvaluation({ reason: 'in-flight' }) }), policy).keeping).toBe(true)
    expect(deriveTtlView(makeSession({ evaluation: makeEvaluation({ reason: 'cache-expired' }) }), policy))
      .toMatchObject({ keeping: false, blocked: 'cache-expired' })
    // Kept warm, but the next renewal will fail the same economics check as a manual one.
    const economics = { allowed: false, reason: 'spend-limit', cacheRebuildCostUsd: 0.01, nextProbeCostUsd: 0.01, projectedSpendUsd: 0.02, spendLimitUsd: 0.01 } as const
    expect(deriveTtlView(makeSession({ manualProbe: makeManualProbe({ eligible: false, reason: 'spend-limit', economics }) }), policy))
      .toMatchObject({ keeping: true, blocked: 'spend-limit' })
    expect(deriveTtlView(makeSession({ manualProbe: makeManualProbe({ eligible: false, reason: 'in-flight', economics: null }) }), policy).blocked).toBeNull()

    expect(deriveTtlView(makeSession(), policy).source).toBe('builtin')
    expect(deriveTtlView(makeSession(), makePolicy({ providerOverrides: [{ model: ' DeepSeek-* ', ttlMs: 600_000 }] })).source).toBe('settings')
    expect(deriveTtlView(makeSession(), makePolicy({ providerOverrides: [{ provider: 'deepseek', ttlKind: 'long-opaque' }] })).source).toBe('settings')
    expect(deriveTtlView(makeSession(), makePolicy({ providerOverrides: [{ model: 'gpt-*', ttlMs: 600_000 }] })).source).toBe('builtin')
    expect(deriveTtlView(makeSession(), makePolicy({ providerOverrides: [{ model: 'deepseek-*', pricing: null }] })).source).toBe('builtin')
    expect(deriveTtlView(makeSession({ profile: null }), policy).source).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Health board

describe('health board', () => {
  const BAND: Readonly<Record<ContributorHealth['grade'], readonly [number, number]>> = {
    A: [100, 100], B: [75, 89], C: [55, 74], D: [35, 54], F: [0, 34],
  }

  /** Deterministic LCG so failures reproduce. */
  function random(seed: number) {
    let state = seed
    return () => {
      state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296
      return state / 4_294_967_296
    }
  }

  function randomEntry(next: () => number): ContributorHealth {
    const comparedTurns = Math.floor(next() * 40)
    const invalidations = Math.floor(next() * (comparedTurns + 1))
    const wastedBytes = invalidations === 0 ? 0 : Math.floor(next() ** 3 * 2_500_000)
    const estimatedWastedTokens = Math.floor(wastedBytes / (2 + next() * 4))
    const counters = { comparedTurns, invalidations, wastedBytes, estimatedWastedTokens }
    return { ...makeHealth('x', 'A', counters), grade: computeContributorGrade(counters) }
  }

  it('keeps every score inside the band of the host grade, A at 100', () => {
    const next = random(42)
    const seen = new Set<string>()
    for (let i = 0; i < 500; i++) {
      const entry = randomEntry(next)
      const score = healthScore(entry)
      const [lo, hi] = BAND[entry.grade]
      seen.add(entry.grade)
      expect(score, JSON.stringify(entry)).toBeGreaterThanOrEqual(lo)
      expect(score, JSON.stringify(entry)).toBeLessThanOrEqual(hi)
    }
    expect([...seen].sort()).toEqual(['A', 'B', 'C', 'D', 'F'])
    expect(healthScore(makeHealth('a', 'A', { invalidations: 0 }))).toBe(100)
  })

  it('never raises the score for more waste within a grade', () => {
    for (const grade of ['B', 'C', 'D', 'F'] as const) {
      let previous = Number.POSITIVE_INFINITY
      for (const tokens of [0, 500, 2_000, 9_000, 20_000, 60_000, 400_000, 1_000_000]) {
        const score = healthScore(makeHealth('x', grade, { estimatedWastedTokens: tokens, wastedBytes: tokens * 4 }))
        expect(score).toBeLessThanOrEqual(previous)
        previous = score
      }
    }
  })

  it('explains entries from the counters only, with moved and low-confidence suffixes', () => {
    const policy = policyWithRules([makeRule('env')], { mode: 'with-approved-overrides' })
    const reason = (entry: ContributorHealth, p: CachelinePolicyView | null = null) => describeHealth(entry, p)
    expect(reason(makeHealth('x', 'A', { comparedTurns: 0, invalidations: 0 })).code).toBe('none')
    expect(reason(makeHealth('x', 'A', { comparedTurns: 8, invalidations: 0 }))).toMatchObject({ code: 'stable', turns: 8, count: 0 })
    expect(reason(makeHealth('x', 'F', { comparedTurns: 10, invalidations: 9 })).code).toBe('always')
    expect(reason(makeHealth('x', 'D', { comparedTurns: 8, invalidations: 2, estimatedWastedTokens: 40_000, wastedBytes: 0 })).code).toBe('heavy')
    expect(reason(makeHealth('x', 'C', { comparedTurns: 10, invalidations: 2, estimatedWastedTokens: 1_000, wastedBytes: 0 })).code).toBe('often')
    expect(reason(makeHealth('env', 'D'), policy).moved).toBe(true)
    expect(reason(makeHealth('env', 'D'), policyWithRules([makeRule('env')])).moved).toBe(false)
    expect(reason(makeHealth('env', 'D', { kind: 'tool' }), policy).moved).toBe(false)
    expect(reason(makeHealth('x', 'C', { confidence: 'section-name-only' })).lowConfidence).toBe(true)
    expect(reason(makeHealth('x', 'C')).lowConfidence).toBe(false)
  })

  const board = [
    makeHealth('env', 'D', { invalidations: 4, comparedTurns: 5, estimatedWastedTokens: 900 }),
    makeHealth('identity', 'A', { invalidations: 0, estimatedWastedTokens: 0, wastedBytes: 0 }),
    makeHealth('tool:bash', 'F', { kind: 'tool', invalidations: 3, comparedTurns: 3, estimatedWastedTokens: 200 }),
    makeHealth('user#2', 'B', { kind: 'message', invalidations: 6, comparedTurns: 20, estimatedWastedTokens: 5_000, confidence: 'unknown' }),
    makeHealth('memo', 'C', { invalidations: 1, comparedTurns: 5, estimatedWastedTokens: 900 }),
  ]

  it('summarizes the whole board (never filtered)', () => {
    expect(summarizeHealth(board)).toEqual({
      tracked: 5,
      wastedTokens: 7_000,
      attention: 3,
      counts: { A: 1, B: 1, C: 1, D: 1, F: 1 },
    })
    expect(summarizeHealth([])).toEqual({ tracked: 0, wastedTokens: 0, attention: 0, counts: { A: 0, B: 0, C: 0, D: 0, F: 0 } })
  })

  it('sorts by every field in both directions with the waste / label tie-break', () => {
    const labels = (sort: 'score' | 'invalidations' | 'invalidationRate' | 'wastedTokens', desc: boolean) =>
      selectHealthRows(board, { sort, desc, kind: 'all', hideA: false }, null).map((row) => row.entry.attribution.label)
    expect(labels('score', false)).toEqual(['tool:bash', 'env', 'memo', 'user#2', 'identity'])
    expect(labels('score', true)).toEqual(['identity', 'user#2', 'memo', 'env', 'tool:bash'])
    expect(labels('invalidations', true)).toEqual(['user#2', 'env', 'tool:bash', 'memo', 'identity'])
    expect(labels('invalidations', false)).toEqual(['identity', 'memo', 'tool:bash', 'env', 'user#2'])
    expect(labels('invalidationRate', true)).toEqual(['tool:bash', 'env', 'user#2', 'memo', 'identity'])
    expect(labels('wastedTokens', true)).toEqual(['user#2', 'env', 'memo', 'tool:bash', 'identity'])
    // Equal waste ties break by label.
    expect(labels('wastedTokens', false).slice(2, 4)).toEqual(['env', 'memo'])
    const row = selectHealthRows(board, { sort: 'score', desc: false, kind: 'all', hideA: false }, null)[0]!
    expect(row).toMatchObject({ rate: 1, score: healthScore(board[2]!), reason: { code: 'always' } })
  })

  it('filters by kind and hides A grades without mutating the input', () => {
    const labels = (kind: 'all' | 'section' | 'tool' | 'message', hideA: boolean) =>
      selectHealthRows(board, { sort: 'score', desc: false, kind, hideA }, null).map((row) => row.entry.attribution.label)
    expect(labels('section', true)).toEqual(['env', 'memo'])
    expect(labels('tool', false)).toEqual(['tool:bash'])
    expect(labels('message', false)).toEqual(['user#2'])
    expect(labels('all', true)).not.toContain('identity')
    expect(board.map((entry) => entry.attribution.label)).toEqual(['env', 'identity', 'tool:bash', 'user#2', 'memo'])
  })
})

// ---------------------------------------------------------------------------------------------
// Culprit identity

describe('contributor identity', () => {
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
    expect(findCulpritSegmentIndex(makeBlame())).toBe(1)
    expect(findCulpritSegmentIndex(null)).toBeNull()
    // Same label but a different plugin is a different contributor.
    const lookalike = makeBlame({
      culprit: { attribution: { ...ENV_ATTRIBUTION, sourcePlugin: 'plugin-x' }, recommendation: 'inspect-source', volatileVariables: [] },
    })
    expect(findCulpritSegmentIndex(lookalike)).toBeNull()
    expect(findContributorSegmentIndex(removed, policySegment)).toBe(1)
    expect(findContributorSegmentIndex(removed, clock)).toBeNull()
    expect(findContributorSegmentIndex(null, clock)).toBeNull()
    expect(findLiveSection(makeSession({ latestSections: [makeSection('custom:clock', 'dynamic', 'low', [], 0, 'clock-plugin')] }), 'custom:clock', 'clock-plugin'))
      .not.toBeNull()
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
    expect(approveTier(live('rules')!, true)).toBe('confirm')
    expect(approveTier(live('env', 'plugin-b')!, false)).toBe('low')
    expect(approveTier(live('env', 'plugin-b')!, true)).toBe('confirm')
    expect(approveTier(live('env')!, false)).toBe('confirm')
  })
})


describe('formatters', () => {
  it('formats percents without rounding partial values to 0 or 100, with optional minimum digits', () => {
    expect(formatPercent(0.873)).toBe('87')
    expect(formatPercent(0.996)).toBe('99.6')
    expect(formatPercent(0.9999)).toBe('99.99')
    expect(formatPercent(0.0004)).toBe('0.04')
    expect(formatPercent(1)).toBe('100')
    expect(formatPercent(0)).toBe('0')
    expect(formatPercent(Number.NaN)).toBe('—')
    expect(formatPercent(0.873, 1)).toBe('87.3')
    expect(formatPercent(0.5, 1)).toBe('50.0')
    expect(formatPercent(0.9996, 1)).toBe('99.96')
    expect(formatPercent(0.0004, 1)).toBe('0.04')
    // A partial value below / above the last rounding step is bounded, never a false exact value.
    expect(formatPercent(1e-6)).toBe('<0.01')
    expect(formatPercent(1 - 1e-6, 1)).toBe('>99.99')
    for (const ratio of [0.00001, 0.0003, 0.9995, 0.99999]) {
      expect(formatPercent(ratio, 1)).not.toMatch(/^(0\.0|100\.0)$/)
    }
  })

  it('formats with the active DSH UI language from the locale dictionary', () => {
    const zhFmt = createFormatter(createTranslator(zh).t)
    const enFmt = createFormatter(createTranslator(en).t)
    expect(zhFmt.localeTag).toBe('zh-CN')
    expect(enFmt.localeTag).toBe('en-US')
    expect(enFmt.integer(12_345)).toBe('12,345')
    expect(zhFmt.list(['a', 'b'])).toBe('a、b')
    expect(enFmt.list(['a', 'b'])).toBe('a, b')
    expect(zhFmt.clauses(['a', null, false, '', 'b'])).toBe('a，b')
    expect(zhFmt.labeled('风险', '高')).toBe('风险：高')
    expect(enFmt.plural('seg.count', 1, { count: 1 })).toBe('1 segment')
    expect(enFmt.plural('seg.count', 2, { count: 2 })).toBe('2 segments')
    expect(zhFmt.plural('seg.count', 1, { count: 1 })).toBe('1 段')
    expect(enFmt.percent(0.873, 1)).toBe('87.3')
    expect(zhFmt.usd(1.5)).toMatch(/1\.50/)
    expect(formatUsd(0.00001, 'zh-CN')).toMatch(/^<.*0\.0001$/)
    // A translator without the meta key falls back to en-US instead of the browser locale.
    expect(createFormatter((key) => key).localeTag).toBe('en-US')
  })

  it('formats durations in the largest unit and signed USD amounts', () => {
    const zhFmt = createFormatter(createTranslator(zh).t)
    const enFmt = createFormatter(createTranslator(en).t)
    expect(enFmt.duration(300_000)).toBe('5 min')
    expect(zhFmt.duration(300_000)).toBe('5 分钟')
    expect(enFmt.duration(3_600_000)).toBe('1 h')
    expect(zhFmt.duration(5_400_000)).toBe('1.5 小时')
    expect(enFmt.duration(90_000)).toBe('1.5 min')
    expect(enFmt.duration(30_000)).toBe('30 s')
    // The sign always follows the value itself.
    expect(enFmt.signedUsd(1.65)).toBe('+$1.65')
    expect(enFmt.signedUsd(-0.07)).toBe('−$0.070')
    expect(enFmt.signedUsd(0)).toBe('$0.00')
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
      verified: 'true',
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

  it('keeps verification tri-state: inherit omits it, explicit unchecked custom prices never authorize spend', () => {
    const custom = {
      ...emptyOverrideDraft('a'),
      model: 'relay-*',
      pricingMode: 'set' as const,
      pricing: { inputRate: '3', outputRate: '15', cacheReadRate: '0.3', cacheWriteRate: '3.75' },
      // The editor turns `inherit` into an explicit `false` when custom prices are chosen.
      verified: 'false' as const,
    }
    expect(emptyOverrideDraft('a').verified).toBe('inherit')
    expect(draftVerification(emptyOverrideDraft('a'))).toBeNull()
    expect(draftVerification(custom)).toBe(false)
    expect(draftVerification({ ...custom, verified: 'inherit' })).toBe(true)
    expect(draftVerification({ ...custom, pricingMode: 'clear', verified: 'inherit' })).toBe(false)
    expect(hasUnverifiedCustomPricing(custom)).toBe(true)
    const result = validateProviderOverride(custom)
    expect(result).toEqual({
      ok: true,
      value: { model: 'relay-*', pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 }, verified: false },
    })
    expect(result.ok && hostIsValidProviderOverride(result.value)).toBe(true)
    expect(validateProviderOverride(emptyOverrideDraft('b'))).toEqual({ ok: true, value: {} })
  })

  it('round-trips inherit / explicit null / numeric pricing and TTL verbatim, and flags spending', () => {
    const overrides = [
      { model: 'deepseek-*', ttlKind: 'sliding', ttlMs: 600_000, autoKeepaliveDefault: false, maxBreakpoints: 2, probeInputTokens: 8, verified: false },
      { provider: 'relay', verified: true, pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0.1, cacheWriteRate: 1.25 } },
      { model: 'cleared', ttlMs: null, pricing: null, verified: false },
      { model: 'legacy' },
    ] as const
    const drafts = overrides.map((override, i) => overrideToDraft(override, `k${i}`))
    expect(drafts.map((draft) => [draft.ttlMode, draft.pricingMode, draft.verified])).toEqual([
      ['set', 'inherit', 'false'], ['inherit', 'set', 'true'], ['clear', 'clear', 'false'], ['inherit', 'inherit', 'inherit'],
    ])
    const result = validateProviderOverrides(drafts)
    expect(result).toEqual({ ok: true, overrides, spendsMoney: true })
    // Untouched rows are the exact host objects (field presence and key order included).
    expect(result.ok && result.overrides.every((override, i) => override === overrides[i])).toBe(true)
    const invalid = validateProviderOverrides([{ ...emptyOverrideDraft('bad'), ttlKind: 'sliding' }])
    expect(invalid).toEqual({ ok: false, errors: { bad: { ttlMs: 'ttl-required' } } })
  })

  it('round-trips edited rows with the same resolveProviderProfile semantics', () => {
    const route = (provider: string, model: string, list: readonly ProviderProfileOverride[]) => resolveProviderProfile(provider, model, list)
    const resaved = (override: ProviderProfileOverride, patch: Partial<ProviderOverrideDraft>) => {
      const result = validateProviderOverride({ ...overrideToDraft(override, 'k'), ...patch })
      if (!result.ok) throw new Error(JSON.stringify(result.errors))
      return result.value
    }
    // A TTL-only Anthropic override that inherits verification keeps official verified pricing after an edit.
    const ttlOnly = { provider: 'anthropic', ttlMs: 600_000 }
    const edited = resaved(ttlOnly, { ttlMs: '900000' })
    expect(edited).toEqual({ provider: 'anthropic', ttlMs: 900_000 })
    expect(route('anthropic', 'claude-sonnet-4-5', [edited])).toMatchObject({ verified: true, pricingSource: 'official', ttlMs: 900_000 })
    expect(route('anthropic', 'claude-sonnet-4-5', [ttlOnly])).toMatchObject({ verified: true, pricingSource: 'official' })

    // Explicit empty selectors only match an empty route; an edit elsewhere keeps them exact.
    const emptyRoute = { provider: '', model: '', ttlMs: 120_000 }
    const kept = resaved(emptyRoute, { ttlMs: '180000' })
    expect(kept).toEqual({ provider: '', model: '', ttlMs: 180_000 })
    for (const [provider, model] of [['', ''], ['anthropic', 'claude-sonnet-4-5']] as const) {
      expect(route(provider, model, [kept]).ttlMs).toBe(route(provider, model, [{ ...emptyRoute, ttlMs: 180_000 }]).ttlMs)
    }
    expect(route('', '', [kept]).ttlMs).toBe(180_000)
    expect(route('anthropic', 'claude-sonnet-4-5', [kept]).ttlMs).toBe(300_000)
    // Clearing a real selector still means "all".
    expect(resaved({ provider: 'relay', ttlMs: 60_000 }, { provider: '' })).toEqual({ ttlMs: 60_000 })
  })

  it('compares override lists independently of object key order, keeping array order', () => {
    const a = [{ provider: 'relay', pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0.1, cacheWriteRate: 1 } }, { model: 'm' }]
    const reordered = [{ pricing: { cacheWriteRate: 1, cacheReadRate: 0.1, outputRate: 2, inputRate: 1 }, provider: 'relay' }, { model: 'm' }]
    expect(canonicalJson(a)).toBe(canonicalJson(reordered))
    expect(canonicalJson(a)).not.toBe(canonicalJson([...a].reverse()))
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

// ---------------------------------------------------------------------------------------------
// Stage 3 Fix Wave B regressions

describe('fix wave B selectors', () => {
  const DUP = attribution('section', 'dup', { risk: 'low' })
  const MID = attribution('section', 'mid', { risk: 'low' })
  const culpritOf = (attr: typeof DUP) => ({ attribution: attr, recommendation: 'review-dynamic-section', volatileVariables: [] }) as const

  it('never lets re-review approve a protected-suffix section', () => {
    const section = sectionAt('notes', 100, 200, 'protected-suffix', 'high', ['imperative-rule'])
    const policy = policyWithRules([makeRule('notes', 'low')])
    expect(canApproveSection(section, policy)).toMatchObject({ eligible: false, reason: 'protected', needsReview: true })
    // The same outgrown rule still re-reviews a static-prefix section.
    expect(canApproveSection({ ...section, zone: 'static-prefix' }, policy)).toMatchObject({ eligible: true, needsReview: true })
  })

  it('reports a removed final duplicate as a tail removal, never blaming the cached survivor', () => {
    // Previous [dup, mid, dup] → next [dup, mid]: the difference sits at the end of the next prompt.
    const session = makeSession({
      latestSections: [sectionAt('dup', 0, 10), sectionAt('mid', 12, 20)],
      latestBlame: blameOf([segment(0, 10, 'cached', DUP), segment(10, 20, 'cached', MID)], {
        previousBytes: 32, matchingPrefixBytes: 20, firstDifferenceByte: 20, culprit: culpritOf(DUP),
      }),
    })
    expect(findCulpritSegmentIndex(session.latestBlame)).toBeNull()
    const table = buildSegmentRows(session, makePolicy(), null)
    expect(table.culpritRow).toBeNull()
    expect(table.mark).toMatchObject({ cell: 'end', kind: 'tail-removed' })
    expect(deriveCompareNotice(session, makePolicy(), table, null)).toEqual({ kind: 'removed', label: 'dup', tail: true })
  })

  it('never matches a culprit segment that lies wholly inside the matching prefix', () => {
    const blame = blameOf([segment(0, 10, 'cached', DUP), segment(10, 20, 'cached', MID), segment(20, 30, 'mutated', ID)], {
      matchingPrefixBytes: 20, firstDifferenceByte: 20, culprit: culpritOf(DUP),
    })
    expect(findCulpritSegmentIndex(blame)).toBeNull()
    const session = makeSession({ latestBlame: blame, latestSections: [sectionAt('dup', 0, 10), sectionAt('mid', 12, 20), sectionAt('identity', 22, 30)] })
    expect(deriveCompareNotice(session, makePolicy(), buildSegmentRows(session, makePolicy(), null), null))
      .toEqual({ kind: 'removed', label: 'dup', tail: false })
  })

  it('keeps two occurrences of one section as two rows, joining only a split within one occurrence', () => {
    const sections = [sectionAt('dup', 0, 10), sectionAt('dup', 12, 30)]
    const session = makeSession({
      latestSections: sections,
      latestBlame: blameOf([segment(0, 10, 'cached', DUP), segment(10, 15, 'cached', DUP), segment(15, 30, 'mutated', DUP)], {
        matchingPrefixBytes: 15, firstDifferenceByte: 15, culprit: culpritOf(DUP),
      }),
    })
    const table = buildSegmentRows(session, makePolicy(), null)
    expect(table.rows.map((row) => [row.status, row.bytes, row.cachedBytes, row.segmentIndices])).toEqual([
      ['hit', 10, 0, [0]],
      ['diff', 20, 5, [1, 2]],
    ])
    expect(table.rows[0]!.section).toBe(sections[0])
    expect(table.rows[1]!.section).toBe(sections[1])
    expect(table.culpritRow).toBe(1)
  })

  it('computes the provider hit from this turn’s usage, surviving a ledger reset and never mixing turns', () => {
    const reset = makeSession({ ledger: makeLedger(), latestBlame: null, latestUsage: makeUsage({ inputTokens: 0, cacheReadTokens: 100_000, cacheWriteTokens: 0 }) })
    expect(deriveProviderHit(reset)).toEqual({ rate: 1, readTokens: 100_000, totalTokens: 100_000, basis: 'this-turn', why: null })
    // Numerator, denominator and rate all come from the same usage.
    const mixed = makeSession({ latestBlame: makeBlame({ providerHitRate: 0.4 }), ledger: makeLedger({ latestTurnHitRate: 0.2 }), latestUsage: makeUsage() })
    expect(deriveProviderHit(mixed)).toMatchObject({ rate: 0.9, readTokens: 9_000, totalTokens: 10_000, basis: 'this-turn' })
    // A turn without cache reads (still streaming) falls back to the earlier rate, without a fraction.
    const streaming = makeSession({ isGenerating: true, latestUsage: null, ledger: makeLedger({ latestTurnHitRate: 0.2 }) })
    expect(deriveProviderHit(streaming)).toMatchObject({ rate: 0.2, basis: 'earlier', readTokens: null })
    expect(deriveProviderHit(makeSession({ latestUsage: makeUsage({ inputTokens: Number.NaN }) })).basis).toBe('none')
  })

  it('lets the circuit outrank not-due, keeps generating turns warm, and arms an opaque cache under the lock', () => {
    const policy = makePolicy()
    const open = makeSession({ evaluation: makeEvaluation({ reason: 'not-due', circuitStatus: 'open' }) })
    expect(deriveTtlView(open, policy)).toMatchObject({ keeping: false, blocked: 'circuit-open' })
    expect(deriveTtlView(makeSession({ evaluation: makeEvaluation({ circuitStatus: 'half-open' }) }), policy))
      .toMatchObject({ keeping: false, blocked: 'circuit-half-open' })
    expect(deriveTtlView(makeSession({ evaluation: makeEvaluation({ reason: 'generating' }) }), policy)).toMatchObject({ keeping: true, blocked: null })
    const opaque = makeSession({
      profile: makeProfile({ ttlKind: 'long-opaque', ttlMs: null }),
      overtimeLock: { enabled: true },
      evaluation: makeEvaluation({ overtimeLocked: true, eligible: true, reason: null, dueAtMs: BASE_MS + 1 }),
    })
    expect(deriveTtlView(opaque, policy)).toMatchObject({ state: 'opaque', keeping: true, blocked: null })
    // The lock status names the open circuit too, even before the due time.
    expect(deriveLockView({ ...open, overtimeLock: { enabled: true } }, undefined, true).blockedReason).toBe('circuit-open')
  })

  it('treats a zero-byte comparison as a comparison, and a live empty approved section as present', () => {
    const removedAll = makeSession({
      latestSections: [sectionAt('empty', 0, 0)],
      latestBlame: blameOf([], { previousBytes: 500, nextBytes: 0, matchingPrefixBytes: 0, firstDifferenceByte: 0, localPrefixMatchRatio: 1, culprit: culpritOf(DUP) }),
    })
    const policy = policyWithRules([makeRule('empty'), makeRule('gone')])
    const table = buildSegmentRows(removedAll, policy, null)
    expect(table).toMatchObject({ mode: 'compare', rows: [], cells: [], mark: { cell: 'end', kind: 'tail-removed' } })
    expect(deriveCompareNotice(removedAll, policy, table, null)).toEqual({ kind: 'removed', label: 'dup', tail: true })
    expect(table.orphanRules.map(({ rule }) => rule.sectionName)).toEqual(['gone'])
  })

  it('claims a move only when the compiled order shows one', () => {
    const chip = (sections: SessionSectionView[], name = 'env') => buildSegmentRows(
      makeSession({ latestSections: sections }),
      policyWithRules([makeRule(name)], { mode: 'with-approved-overrides' }),
      null,
    ).rows.find((row) => row.label === name)!.approval
    const at = (name: string, zone: SessionSectionView['zone'], index: number, originalIndex: number, extra: Partial<SessionSectionView> = {}) =>
      ({ ...sectionAt(name, index * 10, index * 10 + 8, zone), originalIndex, ...extra })
    expect(chip([at('a', 'static-prefix', 0, 1), at('env', 'dynamic', 1, 0)])).toBe('moved')
    expect(chip([at('a', 'static-prefix', 0, 0), at('env', 'dynamic', 1, 1)])).toBe('last')
    expect(chip([at('env', 'dynamic', 0, 0), at('a', 'static-prefix', 1, 1)])).toBe('stuck')
    expect(chip([at('env', 'static-prefix', 0, 0), at('a', 'static-prefix', 1, 1)])).toBe('next')
    // A `complete` section disables reordering, so the rule cannot promise the next turn either.
    expect(chip([at('env', 'static-prefix', 0, 0), at('a', 'static-prefix', 1, 1, { complete: true })])).toBe('stuck')
    expect(chip([at('env', 'protected-suffix', 0, 0)])).toBe('inactive')
  })

  it('drops an undo whose rule was revoked or replaced elsewhere', () => {
    const last = { ...lastApprovalFor('env'), approvedRiskLevel: 'medium' as const, approvedRiskReasons: ['directive-language' as const] }
    expect(liveLastApproval(last, policyWithRules([makeRule('env', 'medium', ['directive-language'])]))).toBe(last)
    expect(liveLastApproval(last, policyWithRules([]))).toBeNull()
    expect(liveLastApproval(last, policyWithRules([makeRule('env', 'high', ['imperative-rule'])]))).toBeNull()
    expect(liveLastApproval(last, policyWithRules([makeRule('env', 'medium', ['directive-language'], 'other')]))).toBeNull()
  })
})
