// Core is imported for types only: a value import would pull the core barrel's top-level code into
// the client bundle. The two approval helpers below are mirrored instead (parity-tested against core).
import type {
  Attribution,
  BlameReport,
  ContributorHealth,
  DynamicSectionApproval,
  HealthGrade,
  KeepaliveEconomicsReason,
  PromptMode,
  SectionRisk,
  SessionBlockReason,
  SnapshotPartKind,
  XRaySegmentStatus,
} from '@dsh-cacheline/core'
import type {
  CachelinePolicyView,
  CachelineStateSnapshot,
  SessionCachelineView,
  SessionSectionView,
} from '../shared/protocol.js'
import type { CachelineLinkState } from './optimistic.js'
import type { HealthKindFilter, HealthSortField, LastApprovalInfo, LockMemo } from './ui-store.js'

export * from './settings-draft.js'

// ---------------------------------------------------------------------------------------------
// Session lookup

/** The drawer follows the slot's session unless the user picked another live one. */
export function resolveSessionId(
  view: CachelineStateSnapshot | null,
  selectedSessionId: string | null,
  slotSessionId: string | null | undefined,
): string | null {
  if (selectedSessionId !== null && view?.sessions.some((session) => session.sessionId === selectedSessionId)) {
    return selectedSessionId
  }
  return slotSessionId ?? view?.focusedSessionId ?? null
}

export function findSession(view: CachelineStateSnapshot | null, sessionId: string | null): SessionCachelineView | null {
  if (view === null || sessionId === null) return null
  return view.sessions.find((session) => session.sessionId === sessionId) ?? null
}

// ---------------------------------------------------------------------------------------------
// Contributor identity

/** Identity of a contributor, matching `contributorKey` in `@dsh-cacheline/core` (ledger.ts). */
export function attributionKey(attribution: Attribution): string {
  const { kind, sourcePlugin, sectionName, sourceKind, label } = attribution
  return JSON.stringify([kind, sourcePlugin, sectionName, sourceKind, label])
}

type Segment = BlameReport['segments'][number]

/** First segment of `attribution`'s contributor that `prefer` accepts, else its first `allow`ed one. */
function findSegment(
  blame: BlameReport,
  attribution: Attribution,
  prefer: (segment: Segment) => boolean,
  allow: (segment: Segment) => boolean = () => true,
): number | null {
  const key = attributionKey(attribution)
  let fallback: number | null = null
  for (const [index, segment] of blame.segments.entries()) {
    if (attributionKey(segment.attribution) !== key || !allow(segment)) continue
    if (prefer(segment)) return index
    fallback ??= index
  }
  return fallback
}

/**
 * The segment that belongs to the culprit itself, matched by contributor identity — never by byte
 * position, which after a removal would point at the culprit's innocent successor. Prefers a changed
 * segment. `null` when the culprit is not in the current comparison (removed section or tail): a
 * difference at or past the end is a removal, and a segment wholly inside the matching prefix is an
 * unchanged occurrence (e.g. a surviving duplicate) that can never be the culprit.
 */
export function findCulpritSegmentIndex(blame: BlameReport | null): number | null {
  if (blame === null || blame.culprit === null) return null
  const byte = blame.firstDifferenceByte
  if (byte !== null && byte >= blame.nextBytes) return null
  return findSegment(blame, blame.culprit.attribution, (segment) =>
    (byte !== null && byte >= segment.startByte && byte < segment.endByte) || segment.status === 'mutated',
  (segment) => byte === null || segment.endByte > byte)
}

/** Segments for a health-board contributor; changed ones first. */
export function findContributorSegmentIndex(blame: BlameReport | null, attribution: Attribution): number | null {
  return blame === null ? null : findSegment(blame, attribution, (segment) =>
    segment.status === 'mutated' || segment.status === 'invalidated-downstream')
}

// ---------------------------------------------------------------------------------------------
// Status pill

export type PillState = 'empty' | 'error' | 'generating' | 'opaque' | 'unknown' | 'expired' | 'expiring' | 'warm'

export type PillErrorReason = 'incompatible' | 'connection' | 'circuit-open'

export interface PillSummary {
  readonly state: PillState
  readonly errorReason: PillErrorReason | null
  /** Remaining fraction of the cache TTL, 0..1. */
  readonly ringProgress: number
  readonly remainingMs: number | null
  readonly expiresAtMs: number | null
  readonly dueAtMs: number | null
  /** Provider-reported, token-weighted. `null` means the provider never reported cache reads. */
  readonly observedHitRate: number | null
  readonly latestTurnHitRate: number | null
  /** `null` when some usage or pricing was missing; never coerced to 0. */
  readonly netSavingsUsd: number | null
  /** Partial subtotal over the turns that could be priced. */
  readonly accountedNetSavingsUsd: number
  readonly unreportedTurns: number
  readonly unpricedTurns: number
  readonly unpricedProbes: number
  readonly turns: number
  readonly overtimeLocked: boolean
  readonly lockExpiresAtMs: number | null
  readonly lockRemainingMs: number | null
  readonly stale: boolean
}

/** Fraction of the TTL under which a sliding cache counts as about to expire. */
export const EXPIRING_FRACTION = 0.2

export const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

export function isSessionLocked(session: SessionCachelineView | null, serverNowMs: number): boolean {
  if (session === null) return false
  const lock = session.overtimeLock
  if (lock === null) return session.evaluation.overtimeLocked
  if (!lock.enabled) return false
  return lock.expiresAtMs === undefined || lock.expiresAtMs > serverNowMs
}

/** Remaining time at or under which a sliding cache counts as expiring. */
export function expiringThresholdMs(ttlMs: number | null, leadMs: number): number {
  return ttlMs !== null && ttlMs > 0 ? Math.max(leadMs, ttlMs * EXPIRING_FRACTION) : leadMs
}

export function derivePillSummary(
  session: SessionCachelineView | null,
  policy: CachelinePolicyView | null,
  link: CachelineLinkState,
  serverNowMs: number,
): PillSummary {
  const ledger = session?.ledger ?? null
  const evaluation = session?.evaluation ?? null
  const ttlMs = session?.profile?.ttlMs ?? null
  const expiresAtMs = evaluation?.expiresAtMs ?? null
  const remainingMs = expiresAtMs === null ? null : expiresAtMs - serverNowMs
  const lock = session?.overtimeLock ?? null
  const overtimeLocked = isSessionLocked(session, serverNowMs)
  const lockExpiresAtMs = overtimeLocked && lock?.expiresAtMs !== undefined ? lock.expiresAtMs : null

  let state: PillState
  let errorReason: PillErrorReason | null = null
  if (link.status === 'incompatible') {
    state = 'error'
    errorReason = 'incompatible'
  } else if (session === null) {
    const neverConnected = !link.everConnected && link.lastError !== null && link.status === 'reconnecting'
    state = neverConnected ? 'error' : 'empty'
    if (neverConnected) errorReason = 'connection'
  } else if (session.evaluation.circuitStatus === 'open') {
    state = 'error'
    errorReason = 'circuit-open'
  } else if (session.isGenerating) {
    state = 'generating'
  } else if (session.latestGeneration === null) {
    state = 'empty'
  } else if (session.profile?.ttlKind === 'long-opaque') {
    state = 'opaque'
  } else if (remainingMs === null) {
    state = 'unknown'
  } else if (remainingMs <= 0) {
    state = 'expired'
  } else {
    state = remainingMs <= expiringThresholdMs(ttlMs, policy?.keepaliveConfig.keepaliveLeadMs ?? 0) ? 'expiring' : 'warm'
  }

  let ringProgress: number
  if (state === 'opaque') ringProgress = 1
  else if (remainingMs === null || remainingMs <= 0) ringProgress = 0
  else if (ttlMs !== null && ttlMs > 0) ringProgress = clamp01(remainingMs / ttlMs)
  else ringProgress = 1

  return {
    state,
    errorReason,
    ringProgress,
    remainingMs: remainingMs === null ? null : Math.max(0, remainingMs),
    expiresAtMs,
    dueAtMs: evaluation?.dueAtMs ?? null,
    observedHitRate: ledger?.observedHitRate ?? null,
    latestTurnHitRate: ledger?.latestTurnHitRate ?? null,
    netSavingsUsd: ledger?.netSavingsUsd ?? null,
    accountedNetSavingsUsd: ledger?.accountedNetSavingsUsd ?? 0,
    unreportedTurns: ledger?.unreportedTurns ?? 0,
    unpricedTurns: ledger?.unpricedTurns ?? 0,
    unpricedProbes: ledger?.unpricedProbes ?? 0,
    turns: ledger?.turns ?? 0,
    overtimeLocked,
    lockExpiresAtMs,
    lockRemainingMs: lockExpiresAtMs === null ? null : Math.max(0, lockExpiresAtMs - serverNowMs),
    stale: link.status === 'reconnecting',
  }
}

// ---------------------------------------------------------------------------------------------
// Dynamic section approval

const RISK_RANK = { low: 0, medium: 1, high: 2 } as const

/** Mirror of core `isSectionImmovable` (linker.ts). */
export function isSectionImmovable(risk: SectionRisk): boolean {
  return risk.reasons.some(({ code }) => (
    code === 'complete-section' || code === 'protected-anchor' || code === 'instruction-section'
  ))
}

/** Mirror of core `isSectionApprovalSatisfied` (linker.ts). */
export function isSectionApprovalSatisfied(
  section: Pick<SessionSectionView, 'name' | 'sourcePlugin' | 'risk'>,
  rule: DynamicSectionApproval,
): boolean {
  return section.name === rule.sectionName && (section.sourcePlugin ?? null) === (rule.sourcePlugin ?? null)
    && RISK_RANK[section.risk.level] <= RISK_RANK[rule.approvedRiskLevel]
    && section.risk.reasons.every(({ code }) => rule.approvedRiskReasons.includes(code))
}

export type ApproveBlockReason = 'not-live' | 'not-static-prefix' | 'protected' | 'immovable' | 'already-approved'

export interface ApproveEligibility {
  readonly eligible: boolean
  readonly reason: ApproveBlockReason | null
  readonly section: SessionSectionView | null
  readonly highRisk: boolean
  /** An earlier approval exists but the live section's risk outgrew it. */
  readonly needsReview: boolean
}

/** A live section of the latest turn, matched by BOTH name and contributor plugin. */
export function findLiveSection(
  session: SessionCachelineView | null,
  sectionName: string,
  sourcePlugin: string | null | undefined,
): SessionSectionView | null {
  return session?.latestSections.find((candidate) =>
    candidate.name === sectionName && (candidate.sourcePlugin ?? null) === (sourcePlugin ?? null)) ?? null
}

export function findApprovalRule(
  policy: CachelinePolicyView | null,
  sectionName: string,
  sourcePlugin: string | null | undefined,
): DynamicSectionApproval | null {
  return policy?.approvedSectionRules.find((rule) =>
    rule.sectionName === sectionName && (rule.sourcePlugin ?? null) === (sourcePlugin ?? null)) ?? null
}

/**
 * A live section can be approved into the dynamic tail when it sits in the static prefix, is not
 * immovable (protected anchor or tail, complete or instruction section), and no approval already
 * covers its current risk. A rule whose reviewed risk no longer covers the live section needs
 * re-review — but never inside the protected tail, which no re-review can make movable.
 */
export function canApproveSection(
  section: SessionSectionView | null,
  policy: CachelinePolicyView | null,
): ApproveEligibility {
  const highRisk = section?.risk.level === 'high'
  const rule = section === null ? null : findApprovalRule(policy, section.name, section.sourcePlugin)
  const needsReview = section !== null && rule !== null && !isSectionApprovalSatisfied(section, rule)
  const block = (reason: ApproveBlockReason): ApproveEligibility => ({ eligible: false, reason, section, highRisk, needsReview })
  if (section === null) return block('not-live')
  if (section.zone === 'protected-suffix' || section.risk.reasons.some(({ code }) => code === 'protected-anchor')) {
    return block('protected')
  }
  if (isSectionImmovable(section.risk)) return block('immovable')
  if (rule !== null && !needsReview) return block('already-approved')
  if (section.zone !== 'static-prefix' && !needsReview) return block('not-static-prefix')
  return { eligible: true, reason: null, section, highRisk, needsReview }
}

export type ApproveTier = 'low' | 'confirm'

/** One click only for low risk that needs no re-review; everything else goes through a confirmation. */
export function approveTier(section: SessionSectionView, needsReview: boolean): ApproveTier {
  return section.risk.level === 'low' && !needsReview ? 'low' : 'confirm'
}

/** Whether `last` is the undoable approval of this rule's contributor. */
export function isUndoable(last: LastApprovalInfo | null, name: string, sourcePlugin: string | null | undefined): boolean {
  return last !== null && last.sectionName === name && last.sourcePlugin === (sourcePlugin ?? null)
}

/**
 * `last` while its rule is still the one it approved; a rule revoked (or re-reviewed with another
 * risk) elsewhere spends the token, so no stale Undo is offered for it.
 */
export function liveLastApproval(last: LastApprovalInfo | null, policy: CachelinePolicyView | null): LastApprovalInfo | null {
  const rule = last === null ? null : findApprovalRule(policy, last.sectionName, last.sourcePlugin)
  // Both reason lists are sorted and de-duplicated (host rules and the stored copy alike).
  return rule !== null && (last!.approvedRiskLevel === undefined || JSON.stringify([rule.approvedRiskLevel, rule.approvedRiskReasons])
    === JSON.stringify([last!.approvedRiskLevel, last!.approvedRiskReasons])) ? last : null
}

// ---------------------------------------------------------------------------------------------
// Formatters

/** Percent digits without the `%` sign; a partial value is never shown as 0 or 100 (`<0.01`, `>99.99`). */
export function formatPercent(ratio: number, minDigits = 0): string {
  if (!Number.isFinite(ratio)) return '—'
  const percent = Math.min(100, Math.max(0, ratio * 100))
  if (percent === 0 || percent === 100) return String(percent)
  for (let digits = minDigits; digits <= 2; digits++) {
    const text = percent.toFixed(digits)
    const rounded = Number(text)
    if (rounded > 0 && rounded < 100) return text
  }
  return percent < 50 ? '<0.01' : '>99.99'
}

const usdFormats = new Map<string, Intl.NumberFormat>()

function usdFormat(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}|${digits}`
  let format = usdFormats.get(key)
  if (format === undefined) {
    const options = { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits } as const
    try {
      format = new Intl.NumberFormat(locale, options)
    } catch {
      format = new Intl.NumberFormat('en-US', options)
    }
    usdFormats.set(key, format)
  }
  return format
}

/** USD in the active UI language's notation; never rounds a tiny non-zero amount to zero. */
export function formatUsd(amount: number, locale = 'en-US'): string {
  if (!Number.isFinite(amount)) return '—'
  const abs = Math.abs(amount)
  const digits = abs === 0 || abs >= 1 ? 2 : abs >= 0.01 ? 3 : 4
  if (abs > 0 && abs < 0.00005) return `${amount < 0 ? '-' : ''}<${usdFormat(locale, 4).format(0.0001)}`
  const text = usdFormat(locale, digits).format(abs)
  return amount < 0 ? `-${text}` : text
}

function compact(value: number, units: readonly [number, string][], base: string): string {
  for (const [size, suffix] of units) {
    if (value >= size) {
      const scaled = value / size
      const text = scaled >= 100 ? scaled.toFixed(0) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2)
      return `${text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text}${suffix}`
    }
  }
  return `${Math.round(value)}${base}`
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count)) return '—'
  const sign = count < 0 ? '-' : ''
  return sign + compact(Math.abs(count), [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']], '')
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return '—'
  const sign = bytes < 0 ? '-' : ''
  return sign + compact(Math.abs(bytes), [[1024 ** 3, ' GB'], [1024 ** 2, ' MB'], [1024, ' KB']], ' B')
}

/** `m:ss` under an hour, `h:mm:ss` beyond; rounds up so a live countdown never shows 0 early. */
export function formatCountdown(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.ceil(ms / 1000)) : 0
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = String(total % 60).padStart(2, '0')
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`
}

// ---------------------------------------------------------------------------------------------
// Hit cards

export interface ProviderHitView {
  readonly rate: number | null
  readonly readTokens: number | null
  /** inputTokens + cacheReadTokens + (cacheWriteTokens ?? 0) of the latest reported turn. */
  readonly totalTokens: number | null
  /** `earlier`: the rate belongs to the last settled turn, so no fraction is shown. */
  readonly basis: 'this-turn' | 'earlier' | 'none'
  readonly why: 'generating' | 'no-usage' | 'no-cache-fields' | null
}

/**
 * Provider-reported hit rate of the latest turn, computed like core's `computeProviderHitRate` from
 * that turn's own usage (so a ledger reset never blanks it). Only a turn without reported cache reads
 * (e.g. still streaming) falls back to an earlier turn's rate. `null` is never shown as 0%.
 */
export function deriveProviderHit(session: SessionCachelineView): ProviderHitView {
  const usage = session.latestUsage
  const read = usage?.cacheReadTokens
  const write = usage?.cacheWriteTokens ?? 0
  // Every bucket non-negative (a NaN fails too) and a finite, positive total.
  if (usage && read !== undefined && Math.min(usage.inputTokens, read, write) >= 0) {
    const total = usage.inputTokens + read + write
    if (total > 0 && Number.isFinite(total)) return { rate: read / total, readTokens: read, totalTokens: total, basis: 'this-turn', why: null }
  }
  const rate = session.latestBlame?.providerHitRate ?? session.ledger.latestTurnHitRate
  const none = { rate: null, readTokens: null, totalTokens: null } as const
  if (rate === null) {
    return { ...none, basis: 'none', why: usage === null ? (session.isGenerating ? 'generating' : 'no-usage') : 'no-cache-fields' }
  }
  return { ...none, rate, basis: 'earlier', why: null }
}

export interface LocalMatchView {
  readonly ratio: number | null
  readonly matchedBytes: number | null
  readonly totalBytes: number | null
}

/** Local byte-level prefix comparison; a local estimate, never provider billing. */
export function deriveLocalMatch(blame: BlameReport | null): LocalMatchView {
  if (blame === null || blame.nextBytes === 0) return { ratio: null, matchedBytes: null, totalBytes: null }
  return { ratio: blame.localPrefixMatchRatio, matchedBytes: blame.matchingPrefixBytes, totalBytes: blame.nextBytes }
}

// ---------------------------------------------------------------------------------------------
// Unified segment table and strip

export type RowStatus = 'hit' | 'diff' | 'shift' | 'collateral' | 'tail' | 'new' | 'none'
/** `moved`: observed out of its original order; `last`: active but already last; `stuck`: static content follows it. */
export type RowApproval = 'none' | 'moved' | 'last' | 'next' | 'stuck' | 'inactive' | 'review'

export interface SegmentRow {
  /** 0-based; the visible ordinal is `index + 1`. */
  readonly index: number
  /** Segment index used with `setHovered` / `setPinned`. */
  readonly selectIndex: number
  readonly status: RowStatus
  readonly kind: SnapshotPartKind
  /** Primary (largest) member; `null` in single mode. */
  readonly attribution: Attribution | null
  /** `null` for a grouped row (rendered as `seg.group.<kind>`). */
  readonly label: string | null
  readonly memberCount: number
  /** Unique labels, bytes-descending, at most 5. */
  readonly memberLabels: readonly string[]
  readonly segmentIndices: readonly number[]
  readonly startByte: number
  readonly endByte: number
  readonly bytes: number
  /** Unchanged leading bytes of a split row (cached sliver before the first difference). */
  readonly cachedBytes: number
  /** Sum of core's `ceil(bytes / 4)` estimates; `null` in single mode (never fabricated). */
  readonly estimatedTokens: number | null
  readonly section: SessionSectionView | null
  readonly variables: readonly string[]
  /** Display numbers 1..N. */
  readonly breakpoints: readonly number[]
  readonly rule: DynamicSectionApproval | null
  readonly approval: RowApproval
  /** `lastApproval` targets this row's rule. */
  readonly undoable: boolean
  readonly isCulprit: boolean
}

export interface StripCell {
  readonly rowIndex: number
  readonly rowIndices: readonly number[]
  readonly status: Exclude<RowStatus, 'none'>
  readonly bytes: number
  readonly startByte: number
  readonly endByte: number
  /** Breakpoint flag at the cell's right edge. */
  readonly breakpoint: number | null
}

export interface StripMark {
  readonly cell: number | 'end'
  /** Position of the first different byte inside the cell, 0..1 (the triangle's anchor). */
  readonly at: number
  /** Which way the label extends from the anchor, so it stays inside the strip near its edges. */
  readonly align: 'start' | 'center' | 'end'
  readonly kind: 'first-diff' | 'tail-removed'
}

export interface DetachedBreakpoint {
  readonly number: number
  readonly target: 'tool' | 'system-section'
  readonly name: string
}

export interface OrphanRule {
  readonly rule: DynamicSectionApproval
  readonly inactive: boolean
  readonly undoable: boolean
}

export interface SegmentTable {
  readonly mode: 'compare' | 'single' | 'empty'
  readonly generation: number | null
  readonly rows: readonly SegmentRow[]
  /** Empty unless `compare`. */
  readonly cells: readonly StripCell[]
  readonly mark: StripMark | null
  readonly rowOfSelect: ReadonlyMap<number, number>
  readonly culpritRow: number | null
  readonly totalBytes: number
  readonly totalTokens: number | null
  readonly hitBytes: number
  readonly collateralBytes: number
  readonly collateralTokens: number
  readonly detachedBreakpoints: readonly DetachedBreakpoint[]
  readonly orphanRules: readonly OrphanRule[]
}

export const STRIP_MAX_CELLS = 24

const ROW_STATUS: Readonly<Record<XRaySegmentStatus, RowStatus>> = {
  cached: 'hit',
  mutated: 'diff',
  'invalidated-downstream': 'collateral',
  'dynamic-tail': 'tail',
  'new-tail': 'new',
}

/** Tools, and messages without an explicit section or plugin, collapse into runs. */
const groupable = ({ kind, sectionName, sourcePlugin }: Attribution): boolean =>
  kind === 'tool' || (kind === 'message' && sectionName === undefined && sourcePlugin === undefined)

/**
 * A contributor's consecutive segments: same status, or a cached sliver followed by its change. A
 * section unit is one occurrence (`occ`, its live section index), so duplicates never coalesce.
 */
interface Unit {
  readonly attribution: Attribution
  readonly key: string
  readonly occ: number
  status: RowStatus
  members: number[]
  bytes: number
  cached: number
  tokens: number
  split: boolean
}

type RowCore = Pick<SegmentRow, 'index' | 'selectIndex' | 'status' | 'kind' | 'attribution' | 'label' | 'memberCount'
  | 'memberLabels' | 'segmentIndices' | 'startByte' | 'endByte' | 'bytes' | 'cachedBytes' | 'estimatedTokens' | 'section'>

/**
 * One table for both the strip and the segment list. Compare mode walks `blame.segments`
 * (system-text offsets, so they line up with `latestSections`) whenever a comparison exists, even an
 * empty one; single mode (turn 1) lists the compiled sections; tokens are core estimates and never
 * invented when there is no comparison.
 */
export function buildSegmentRows(
  session: SessionCachelineView,
  policy: CachelinePolicyView,
  lastApproval: LastApprovalInfo | null,
): SegmentTable {
  const blame = session.latestBlame
  const segments = blame?.segments ?? []
  const sections = session.latestSections
  const compare = blame !== null
  const rowOfSelect = new Map<number, number>()
  let core: RowCore[]
  let culpritRow: number | null = null

  if (compare) {
    // A section segment's wire span ends where its live section ends, which identifies the occurrence.
    const occurrence = ({ attribution: a, endByte }: Segment): number => {
      const at = a.kind !== 'section' ? -1 : sections.findIndex((s) => s.endByte > s.startByte && s.endByte >= endByte)
      const live = sections[at]
      return live && live.name === (a.sectionName ?? a.label) && (live.sourcePlugin ?? null) === (a.sourcePlugin ?? null) ? at : -1
    }
    const units: Unit[] = []
    for (const [index, segment] of segments.entries()) {
      const { attribution } = segment
      const key = attributionKey(attribution)
      const occ = occurrence(segment)
      const status = ROW_STATUS[segment.status]
      const bytes = Math.max(0, segment.endByte - segment.startByte)
      const unit = units.at(-1)
      // A cached sliver joins its change only across the single split boundary.
      const split = !!unit && !unit.split && unit.status === 'hit' && segments[unit.members.at(-1)!]!.endByte === segment.startByte
      const same = attribution.kind !== 'section' || (occ >= 0 ? occ === unit?.occ : split && segment.startByte === blame.matchingPrefixBytes)
      if (unit && unit.key === key && same && (unit.status === status || split)) {
        if (unit.status !== status) {
          unit.split = true
          unit.cached = unit.bytes
          unit.status = status
        }
        unit.members.push(index)
        unit.bytes += bytes
        unit.tokens += segment.estimatedTokens
      } else {
        units.push({ attribution, key, occ, status, members: [index], bytes, cached: 0, tokens: segment.estimatedTokens, split: false })
      }
    }
    const groups: Unit[][] = []
    for (const unit of units) {
      const group = groups.at(-1)
      const head = group?.[0]
      if (head && !unit.split && !head.split && groupable(unit.attribution) && groupable(head.attribution)
        && head.attribution.kind === unit.attribution.kind && head.status === unit.status) group!.push(unit)
      else groups.push([unit])
    }
    const culprit = findCulpritSegmentIndex(blame)
    const size = (i: number): number => segments[i]!.endByte - segments[i]!.startByte
    core = groups.map((group, index) => {
      const members = group.flatMap((unit) => unit.members)
      const bySize = [...group].sort((a, b) => b.bytes - a.bytes)
      const primary = bySize[0]!
      let selectIndex = members[0]!
      for (const member of members) {
        rowOfSelect.set(member, index)
        if (culprit === member) culpritRow = index
        if (size(member) > size(selectIndex)) selectIndex = member
      }
      const { attribution } = primary
      const startByte = segments[members[0]!]!.startByte
      const endByte = segments[members.at(-1)!]!.endByte
      const name = attribution.sectionName ?? attribution.label
      return {
        index,
        selectIndex,
        status: group[0]!.status,
        kind: attribution.kind,
        attribution,
        label: group.length > 1 ? null : attribution.label,
        memberCount: group.length,
        memberLabels: [...new Set(bySize.map((unit) => unit.attribution.label))].slice(0, 5),
        segmentIndices: members,
        startByte,
        endByte,
        bytes: group.reduce((sum, unit) => sum + unit.bytes, 0),
        cachedBytes: group.reduce((sum, unit) => sum + unit.cached, 0),
        estimatedTokens: group.reduce((sum, unit) => sum + unit.tokens, 0),
        section: attribution.kind !== 'section' ? null : sections[primary.occ] ?? findLiveSection(session, name, attribution.sourcePlugin),
      }
    })
    // A changed row that is not the culprit's own only shifted (its predecessor was removed).
    core = core.map((row) => (row.status === 'diff' && row.index !== culpritRow ? { ...row, status: 'shift' as const } : row))
  } else {
    core = sections.map((section, index) => {
      rowOfSelect.set(index, index)
      return {
        index,
        selectIndex: index,
        status: 'none',
        kind: 'section',
        attribution: null,
        label: section.name,
        memberCount: 1,
        memberLabels: [section.name],
        segmentIndices: [index],
        startByte: section.startByte,
        endByte: section.endByte,
        bytes: Math.max(0, section.endByte - section.startByte),
        cachedBytes: 0,
        estimatedTokens: null,
        section,
      }
    })
  }

  // Breakpoints: a system-section breakpoint ends at its section; core plans the tool breakpoint
  // on the final tool. Numbers follow strip order; unresolvable ones continue the numbering.
  const lastTool = compare ? segments.findLast((segment) => segment.attribution.kind === 'tool') : undefined
  const attached: { readonly at: number; readonly row: number }[] = []
  const loose: Omit<DetachedBreakpoint, 'number'>[] = []
  for (const breakpoint of session.latestBreakpoints) {
    const at = breakpoint.target === 'system-section' ? breakpoint.endByte : (lastTool?.endByte ?? null)
    const row = at === null ? -1 : core.findIndex((candidate) => candidate.startByte < at && at <= candidate.endByte)
    if (row < 0) loose.push({ target: breakpoint.target, name: breakpoint.name })
    else attached.push({ at: at!, row })
  }
  attached.sort((a, b) => a.at - b.at)
  const numberAt = new Map(attached.map(({ at }, i) => [at, i + 1]))

  const usedRules = new Set<DynamicSectionApproval>()
  const overrides = policy.mode === 'with-approved-overrides'
  const rows: SegmentRow[] = core.map((row) => {
    const { section } = row
    const name = row.kind !== 'section' ? null : (section?.name ?? row.attribution?.sectionName ?? row.attribution?.label ?? null)
    const plugin = section?.sourcePlugin ?? row.attribution?.sourcePlugin
    const rule = name === null ? null : findApprovalRule(policy, name, plugin)
    let approval: RowApproval = 'none'
    if (rule !== null) {
      usedRules.add(rule)
      if (section === null) approval = 'inactive'
      else if (!isSectionApprovalSatisfied(section, rule)) approval = 'review'
      else if (!overrides || section.zone === 'protected-suffix') approval = 'inactive'
      // Only observed order counts as a move: static content after it means it stopped short of the
      // end (a barrier or a `complete` section), and an unmoved section was already last.
      else if (section.zone === 'dynamic' || sections.some((other) => other.complete)) {
        approval = sections.some((other) => other.zone === 'static-prefix' && other.startByte >= section.endByte) ? 'stuck'
          : sections.indexOf(section) !== section.originalIndex ? 'moved' : 'last'
      } else approval = 'next'
    }
    return {
      ...row,
      variables: [...new Set(section?.variables.map((variable) => variable.name) ?? [])],
      breakpoints: attached.filter((entry) => entry.row === row.index).map(({ at }) => numberAt.get(at)!),
      rule,
      approval,
      undoable: rule !== null && isUndoable(lastApproval, rule.sectionName, rule.sourcePlugin),
      isCulprit: row.index === culpritRow,
    }
  })

  let cells: StripCell[] = []
  let mark: StripMark | null = null
  let hitBytes = 0
  let collateralBytes = 0
  let collateralTokens = 0
  if (compare) {
    const boundaries = new Set(attached.map(({ at }) => at))
    let cut = true
    for (const [index, segment] of segments.entries()) {
      const rowIndex = rowOfSelect.get(index)!
      const raw = ROW_STATUS[segment.status]
      const status = (raw === 'diff' ? rows[rowIndex]!.status : raw) as StripCell['status']
      const bytes = Math.max(0, segment.endByte - segment.startByte)
      if (segment.status === 'cached') hitBytes += bytes
      if (segment.status === 'invalidated-downstream') {
        collateralBytes += bytes
        collateralTokens += segment.estimatedTokens
      }
      const prev = cells.at(-1)
      if (prev && !cut && prev.rowIndex === rowIndex && prev.status === status) {
        cells[cells.length - 1] = { ...prev, bytes: prev.bytes + bytes, endByte: segment.endByte }
      } else {
        cells.push({ rowIndex, rowIndices: [rowIndex], status, bytes, startByte: segment.startByte, endByte: segment.endByte, breakpoint: null })
      }
      cut = boundaries.has(segment.endByte)
    }
    cells = cells.map((cell) => {
      const at = attached.find(({ at }) => cell.startByte < at && at <= cell.endByte)?.at
      return at === undefined ? cell : { ...cell, breakpoint: numberAt.get(at)! }
    })
    cells = mergeCells(cells)
    const byte = blame.firstDifferenceByte
    const index = byte === null ? -1 : cells.findIndex((cell) => byte < cell.endByte)
    if (byte !== null && byte >= blame.nextBytes) {
      mark = { cell: 'end', at: 1, align: 'end', kind: 'tail-removed' }
    } else if (index >= 0) {
      const { startByte, endByte } = cells[index]!
      const share = byte! / blame.nextBytes
      mark = {
        cell: index,
        at: clamp01((byte! - startByte) / Math.max(1, endByte - startByte)),
        align: share < 0.15 ? 'start' : share > 0.85 ? 'end' : 'center',
        kind: 'first-diff',
      }
    }
  }

  return {
    mode: compare ? 'compare' : rows.length > 0 ? 'single' : 'empty',
    generation: blame?.generation ?? session.latestGeneration,
    rows,
    cells,
    mark,
    rowOfSelect,
    culpritRow,
    totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    totalTokens: compare ? rows.reduce((sum, row) => sum + (row.estimatedTokens ?? 0), 0) : null,
    hitBytes,
    collateralBytes,
    collateralTokens,
    detachedBreakpoints: loose.map((entry, i) => ({ ...entry, number: attached.length + i + 1 })),
    // Absent from this turn: no row and no live section (an empty live section has no row).
    orphanRules: policy.approvedSectionRules.filter((rule) => !usedRules.has(rule)
      && findLiveSection(session, rule.sectionName, rule.sourcePlugin) === null).map((rule) => ({
      rule,
      inactive: !overrides,
      undoable: isUndoable(lastApproval, rule.sectionName, rule.sourcePlugin),
    })),
  }
}

/**
 * Merges the smallest adjacent pair until the strip fits. A first-difference cell never merges and no
 * merge crosses a breakpoint; same-status pairs go first and the larger member keeps its status.
 */
function mergeCells(input: StripCell[]): StripCell[] {
  const cells = [...input]
  const fixed = (cell: StripCell) => cell.status === 'diff' || cell.status === 'shift'
  while (cells.length > STRIP_MAX_CELLS) {
    let best = -1
    let bestScore = Number.POSITIVE_INFINITY
    for (let i = 0; i + 1 < cells.length; i++) {
      const a = cells[i]!
      const b = cells[i + 1]!
      if (fixed(a) || fixed(b) || a.breakpoint !== null) continue
      // Different-status pairs rank after every same-status pair.
      const score = a.bytes + b.bytes + (a.status === b.status ? 0 : Number.MAX_SAFE_INTEGER / 2)
      if (score < bestScore) {
        bestScore = score
        best = i
      }
    }
    if (best < 0) break
    const a = cells[best]!
    const b = cells[best + 1]!
    const major = a.bytes >= b.bytes ? a : b
    cells.splice(best, 2, {
      rowIndex: major.rowIndex,
      rowIndices: [...new Set([...a.rowIndices, ...b.rowIndices])],
      status: major.status,
      bytes: a.bytes + b.bytes,
      startByte: a.startByte,
      endByte: b.endByte,
      breakpoint: b.breakpoint,
    })
  }
  return cells
}

// ---------------------------------------------------------------------------------------------
// Compare notice (action banner)

export type CompareNotice =
  | { readonly kind: 'identical' | 'appended' }
  | { readonly kind: 'tail'; readonly label: string }
  | { readonly kind: 'mid'; readonly label: string; readonly fix: 'enable-compile' | null }
  | { readonly kind: 'removed'; readonly label: string; readonly tail: boolean }
  | { readonly kind: 'part'; readonly partKind: 'tool' | 'message'; readonly label: string }
  | { readonly kind: 'approvable'; readonly section: SessionSectionView; readonly tier: ApproveTier; readonly needsReview: boolean }
  | {
      readonly kind: 'approved'
      readonly section: SessionSectionView
      readonly rule: DynamicSectionApproval
      readonly active: boolean
      readonly undoable: boolean
    }
  | {
      readonly kind: 'blocked'
      readonly label: string
      readonly section: SessionSectionView | null
      readonly reason: Exclude<ApproveBlockReason, 'already-approved'>
    }
  | { readonly kind: 'unknown' }

/** What the first difference means and what (if anything) the user can do about it. */
export function deriveCompareNotice(
  session: SessionCachelineView,
  policy: CachelinePolicyView,
  table: SegmentTable,
  lastApproval: LastApprovalInfo | null,
): CompareNotice | null {
  const blame = session.latestBlame
  if (blame === null) return null
  const byte = blame.firstDifferenceByte
  if (byte === null) return { kind: blame.nextBytes > blame.previousBytes ? 'appended' : 'identical' }
  if (blame.culprit === null) return { kind: 'unknown' }
  const { attribution } = blame.culprit
  const { label, kind } = attribution
  const index = findCulpritSegmentIndex(blame)
  if (index === null) return { kind: 'removed', label, tail: byte >= blame.nextBytes }
  const name = attribution.sectionName ?? label
  if (blame.segments[index]!.status === 'dynamic-tail') {
    if (table.collateralBytes === 0) return { kind: 'tail', label }
    const fix = policy.mode === 'observe-only' && findApprovalRule(policy, name, attribution.sourcePlugin) === null
    return { kind: 'mid', label, fix: fix ? 'enable-compile' : null }
  }
  if (kind !== 'section') return { kind: 'part', partKind: kind, label }
  const live = (table.culpritRow === null ? null : table.rows[table.culpritRow]?.section)
    ?? findLiveSection(session, name, attribution.sourcePlugin)
  if (live === null) return { kind: 'blocked', label, section: null, reason: 'not-live' }
  const eligibility = canApproveSection(live, policy)
  if (eligibility.eligible) {
    return { kind: 'approvable', section: live, tier: approveTier(live, eligibility.needsReview), needsReview: eligibility.needsReview }
  }
  if (eligibility.reason === 'already-approved') {
    const rule = findApprovalRule(policy, live.name, live.sourcePlugin)!
    return {
      kind: 'approved',
      section: live,
      rule,
      active: policy.mode === 'with-approved-overrides',
      undoable: isUndoable(lastApproval, rule.sectionName, rule.sourcePlugin),
    }
  }
  return { kind: 'blocked', label, section: live, reason: eligibility.reason as Exclude<ApproveBlockReason, 'already-approved'> }
}

// ---------------------------------------------------------------------------------------------
// Compile master switch and Overtime Lock

export const isCompileOn = (mode: PromptMode): boolean => mode !== 'observe-only'

export type LockPreset = '15m' | '30m' | '1h' | 'inf'

export const LOCK_PRESETS: Readonly<Record<LockPreset, number | null>> = {
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  inf: null,
}

export const LOCK_PRESET_KEYS = Object.keys(LOCK_PRESETS) as LockPreset[]

/** `null`/`undefined` is the open-ended lock; any other non-preset duration is `null`. */
export function presetOfDuration(ms: number | null | undefined): LockPreset | null {
  if (ms === null || ms === undefined) return 'inf'
  return LOCK_PRESET_KEYS.find((preset) => LOCK_PRESETS[preset] === ms) ?? null
}

export interface LockView {
  readonly preset: LockPreset | null
  readonly expired: boolean
  readonly expiresAtMs: number | null
  readonly blockedReason: SessionBlockReason | null
}

const TRANSIENT_REASONS: ReadonlySet<string> = new Set(['not-due', 'in-flight', 'generating'])

/**
 * A finite lock only highlights the preset this client remembers setting with exactly this deadline;
 * a lock of unknown origin highlights none (no guessing from the remaining time).
 */
export function deriveLockView(session: SessionCachelineView, memo: LockMemo | undefined, locked: boolean): LockView {
  const lock = session.overtimeLock
  const { evaluation } = session
  const deadline = lock?.expiresAtMs
  // An open circuit blocks renewal even while core still reports the earlier `not-due`.
  const reason = evaluation.circuitStatus === 'open' ? 'circuit-open' : evaluation.eligible ? null : evaluation.reason
  return {
    preset: !locked ? null : deadline === undefined ? 'inf' : memo?.expiresAtMs === deadline ? memo.preset : null,
    expired: !locked && lock !== null && lock.enabled && deadline !== undefined,
    expiresAtMs: locked && deadline !== undefined ? deadline : null,
    blockedReason: locked && reason !== null && !TRANSIENT_REASONS.has(reason) ? reason : null,
  }
}

// ---------------------------------------------------------------------------------------------
// TTL card

export interface TtlView {
  /** Expiry visibility only; whether renewal is armed is `keeping`. */
  readonly state: 'none' | 'opaque' | 'unknown' | 'timed'
  readonly expiresAtMs: number | null
  readonly ttlMs: number | null
  readonly keeping: boolean
  readonly source: 'builtin' | 'settings' | null
  readonly blocked: SessionBlockReason | KeepaliveEconomicsReason | 'circuit-half-open' | null
}

/** Mirror of core `matchesSelector` (providers.ts): case-insensitive exact or `*` glob. */
export function matchesRoute(value: string, selector: string | undefined): boolean {
  if (selector === undefined) return true
  const subject = value.trim().toLowerCase()
  const pattern = selector.trim().toLowerCase()
  if (!pattern.includes('*')) return subject === pattern
  const parts = pattern.split(/\*+/)
  const prefix = parts.shift() ?? ''
  const suffix = parts.pop() ?? ''
  if (!subject.startsWith(prefix) || !subject.endsWith(suffix)) return false
  let offset = prefix.length
  const end = subject.length - suffix.length
  for (const part of parts) {
    const found = subject.indexOf(part, offset)
    if (found === -1 || found + part.length > end) return false
    offset = found + part.length
  }
  return offset <= end
}

/**
 * The circuit breaker outranks core's earlier `not-due`; a streaming reply refreshes the cache itself,
 * so `generating` still counts as kept warm.
 */
export function deriveTtlView(session: SessionCachelineView, policy: CachelinePolicyView): TtlView {
  const { evaluation, manualProbe, profile, provider, model } = session
  const circuit = evaluation.circuitStatus === 'closed' ? null : evaluation.circuitStatus === 'open' ? 'circuit-open' : 'circuit-half-open'
  const keeping = circuit === null && (evaluation.eligible || TRANSIENT_REASONS.has(evaluation.reason!))
  const fromSettings = provider !== null && model !== null && policy.providerOverrides.some((override) =>
    (override.ttlMs !== undefined || override.ttlKind !== undefined)
    && matchesRoute(provider, override.provider) && matchesRoute(model, override.model))
  return {
    state: session.latestGeneration === null ? 'none'
      : profile?.ttlKind === 'long-opaque' ? 'opaque'
        : evaluation.expiresAtMs === null ? 'unknown' : 'timed',
    expiresAtMs: evaluation.expiresAtMs,
    ttlMs: profile?.ttlMs ?? null,
    keeping,
    source: fromSettings ? 'settings' : profile !== null ? 'builtin' : null,
    // While kept warm, the next automatic renewal fails the same economics check as a manual one.
    blocked: circuit ?? (!keeping ? evaluation.reason
      : !manualProbe.eligible && manualProbe.economics !== null && !manualProbe.economics.allowed
        ? manualProbe.reason as SessionBlockReason
        : null),
  }
}

// ---------------------------------------------------------------------------------------------
// Health board

export interface HealthReason {
  readonly code: 'stable' | 'none' | 'always' | 'often' | 'heavy'
  readonly turns: number
  readonly count: number
  /** A section with an approval rule while overrides apply. */
  readonly moved: boolean
  readonly lowConfidence: boolean
}

export interface HealthRowView {
  readonly entry: ContributorHealth
  readonly key: string
  readonly score: number
  readonly rate: number
  readonly reason: HealthReason
}

export interface HealthOverview {
  readonly tracked: number
  readonly wastedTokens: number
  readonly attention: number
  readonly counts: Readonly<Record<HealthGrade, number>>
}

export interface HealthBoardQuery {
  readonly sort: HealthSortField
  readonly desc: boolean
  readonly kind: HealthKindFilter
  readonly hideA: boolean
}

export const HEALTH_GRADES: readonly HealthGrade[] = ['A', 'B', 'C', 'D', 'F']

type Range = readonly [number, number]

/** Score band (high → low) and the rate / token / byte ranges of `computeContributorGrade`. */
const BANDS: Readonly<Record<Exclude<HealthGrade, 'A'>, readonly [number, number, Range, Range, Range]>> = {
  B: [89, 75, [0, 0.1], [0, 1e3], [0, 4e3]],
  C: [74, 55, [0.1, 0.25], [1e3, 1e4], [4e3, 4e4]],
  D: [54, 35, [0.25, 0.5], [1e4, 5e4], [4e4, 2e5]],
  F: [34, 0, [0.5, 1], [5e4, 5e5], [2e5, 2e6]],
}

const frac = (value: number, [lo, hi]: Range): number => clamp01((value - lo) / (hi - lo))

export function invalidationRate(entry: ContributorHealth): number {
  return entry.comparedTurns > 0 ? entry.invalidations / entry.comparedTurns : 0
}

export function isLowConfidence(entry: ContributorHealth): boolean {
  const { confidence } = entry.attribution
  return confidence === 'unknown' || confidence === 'section-name-only'
}

/** Rate fraction and waste fraction of an entry inside its grade's band. */
function bandFractions(entry: ContributorHealth): readonly [number, number] {
  const [, , rate, tokens, bytes] = BANDS[entry.grade === 'A' ? 'B' : entry.grade]
  return [frac(invalidationRate(entry), rate), Math.max(frac(entry.estimatedWastedTokens, tokens), frac(entry.wastedBytes, bytes))]
}

/** The host grade is authoritative; the score only orders entries inside the grade's band. */
export function healthScore(entry: ContributorHealth): number {
  if (entry.grade === 'A') return 100
  const [hi, lo] = BANDS[entry.grade]
  return Math.round(hi - Math.max(...bandFractions(entry)) * (hi - lo))
}

/** A plain-language reason derived from the counters only; never a guessed cause. */
export function describeHealth(entry: ContributorHealth, policy: CachelinePolicyView | null): HealthReason {
  const { attribution, comparedTurns: turns, invalidations: count } = entry
  const [rateFraction, wasteFraction] = bandFractions(entry)
  const code = turns === 0 ? 'none'
    : count === 0 ? 'stable'
      : invalidationRate(entry) >= 0.9 && turns >= 3 ? 'always'
        : wasteFraction > rateFraction ? 'heavy' : 'often'
  return {
    code,
    turns,
    count,
    moved: attribution.kind === 'section' && policy?.mode === 'with-approved-overrides'
      && findApprovalRule(policy, attribution.sectionName ?? attribution.label, attribution.sourcePlugin) !== null,
    lowConfidence: isLowConfidence(entry),
  }
}

/** Overview of the whole board (never filtered). */
export function summarizeHealth(board: readonly ContributorHealth[]): HealthOverview {
  const counts = { A: 0, B: 0, C: 0, D: 0, F: 0 }
  let wastedTokens = 0
  for (const entry of board) {
    counts[entry.grade]++
    wastedTokens += entry.estimatedWastedTokens
  }
  return { tracked: board.length, wastedTokens, attention: counts.C + counts.D + counts.F, counts }
}

export function selectHealthRows(
  board: readonly ContributorHealth[],
  query: HealthBoardQuery,
  policy: CachelinePolicyView | null,
): HealthRowView[] {
  const rows = board
    .filter((entry) => (query.kind === 'all' || entry.attribution.kind === query.kind) && !(query.hideA && entry.grade === 'A'))
    .map((entry) => ({
      entry,
      key: attributionKey(entry.attribution),
      score: healthScore(entry),
      rate: invalidationRate(entry),
      reason: describeHealth(entry, policy),
    }))
  const value = (row: HealthRowView): number => query.sort === 'score' ? row.score
    : query.sort === 'invalidations' ? row.entry.invalidations
      : query.sort === 'invalidationRate' ? row.rate : row.entry.estimatedWastedTokens
  const sign = query.desc ? -1 : 1
  return rows.sort((a, b) => sign * (value(a) - value(b))
    || b.entry.estimatedWastedTokens - a.entry.estimatedWastedTokens
    || a.entry.attribution.label.localeCompare(b.entry.attribution.label))
}
