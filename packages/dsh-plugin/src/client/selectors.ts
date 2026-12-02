import { isSectionApprovalSatisfied, isSectionImmovable } from '@dsh-cacheline/core'
import type {
  Attribution,
  BlameReport,
  BreakpointStyle,
  ContributorHealth,
  DynamicSectionApproval,
  HealthGrade,
  KeepaliveConfig,
  KeepaliveReplayMode,
  ProviderProfileOverride,
  TtlKind,
  XRaySegment,
  XRaySegmentStatus,
} from '@dsh-cacheline/core'
import type {
  CachelinePolicyView,
  CachelineStateSnapshot,
  SessionCachelineView,
  SessionSectionView,
} from '../shared/protocol.js'
import type { CachelineLinkState } from './optimistic.js'
import type { HealthKindFilter, HealthSortField } from './ui-store.js'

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
// X-Ray bar layout

export interface XRayBlock {
  readonly index: number
  /** Status of the largest member; a merged block never contains a `mutated` segment. */
  readonly status: XRaySegmentStatus
  readonly startByte: number
  readonly endByte: number
  readonly bytes: number
  readonly estimatedTokens: number
  /** Indices into the source `segments`, in byte order. */
  readonly segmentIndices: readonly number[]
  /** Representative (largest) member, used for hover, pin, and inspection. */
  readonly primaryIndex: number
  readonly leftPercent: number
  readonly widthPercent: number
}

export interface XRayLayout {
  readonly blocks: readonly XRayBlock[]
  readonly minPx: number
  readonly maxBlocks: number
  /** Source segment index → block index. */
  readonly blockOfSegment: readonly number[]
  /** Block holding the culprit's own segment; `null` when the culprit is absent (e.g. removed). */
  readonly culpritBlockIndex: number | null
  /** Horizontal caret position of `firstDifferenceByte` (the boundary), in percent of the bar. */
  readonly culpritLeftPercent: number | null
}

interface WorkBlock {
  status: XRaySegmentStatus
  startByte: number
  endByte: number
  bytes: number
  tokens: number
  members: number[]
  primary: number
  primaryBytes: number
}

const segmentBytes = (segment: XRaySegment): number => Math.max(0, segment.endByte - segment.startByte)

function mergeable(a: WorkBlock, b: WorkBlock): boolean {
  return a.status !== 'mutated' && b.status !== 'mutated'
}

function mergeBlocks(a: WorkBlock, b: WorkBlock): WorkBlock {
  const keepA = a.primaryBytes >= b.primaryBytes
  return {
    status: keepA ? a.status : b.status,
    startByte: Math.min(a.startByte, b.startByte),
    endByte: Math.max(a.endByte, b.endByte),
    bytes: a.bytes + b.bytes,
    tokens: a.tokens + b.tokens,
    members: [...a.members, ...b.members],
    primary: keepA ? a.primary : b.primary,
    primaryBytes: keepA ? a.primaryBytes : b.primaryBytes,
  }
}

/** Pass 1: collapse adjacent runs of the same status. */
function mergeSameStatusRuns(blocks: WorkBlock[], maxBlocks: number): WorkBlock[] {
  const out: WorkBlock[] = []
  let remaining = blocks.length
  for (const block of blocks) {
    const last = out.at(-1)
    if (remaining > maxBlocks && last && last.status === block.status && mergeable(last, block)) {
      out[out.length - 1] = mergeBlocks(last, block)
      remaining--
    } else {
      out.push(block)
    }
  }
  return out
}

/** Pass 2: fold slivers narrower than `minPx` into a neighbour (same status first, else the smaller one). */
function absorbSlivers(blocks: WorkBlock[], maxBlocks: number, pxPerByte: number, minPx: number): WorkBlock[] {
  const out = [...blocks]
  let changed = true
  while (changed && out.length > maxBlocks) {
    changed = false
    for (let i = 0; i < out.length && out.length > maxBlocks; i++) {
      const block = out[i]!
      if (block.status === 'mutated' || block.bytes * pxPerByte >= minPx) continue
      const left = i > 0 && mergeable(out[i - 1]!, block) ? out[i - 1]! : null
      const right = i + 1 < out.length && mergeable(block, out[i + 1]!) ? out[i + 1]! : null
      if (!left && !right) continue
      let useLeft: boolean
      if (left && right) {
        if (left.status === block.status && right.status !== block.status) useLeft = true
        else if (right.status === block.status && left.status !== block.status) useLeft = false
        else useLeft = left.bytes <= right.bytes
      } else {
        useLeft = left !== null
      }
      if (useLeft) {
        out.splice(i - 1, 2, mergeBlocks(left!, block))
        i -= 1
      } else {
        out.splice(i, 2, mergeBlocks(block, right!))
      }
      changed = true
    }
  }
  return out
}

/** Pass 3: merge the smallest mergeable adjacent pair until the bar fits. */
function mergeSmallestPairs(blocks: WorkBlock[], maxBlocks: number): WorkBlock[] {
  const out = [...blocks]
  while (out.length > maxBlocks) {
    let best = -1
    let bestBytes = Number.POSITIVE_INFINITY
    for (let i = 0; i + 1 < out.length; i++) {
      if (!mergeable(out[i]!, out[i + 1]!)) continue
      const bytes = out[i]!.bytes + out[i + 1]!.bytes
      if (bytes < bestBytes) {
        bestBytes = bytes
        best = i
      }
    }
    if (best < 0) break
    out.splice(best, 2, mergeBlocks(out[best]!, out[best + 1]!))
  }
  return out
}

/**
 * Widths proportional to bytes, with every block clamped up to `minPercent` and the deficit
 * taken proportionally from the wider blocks. Always sums to exactly 100.
 */
function allocateWidths(bytes: readonly number[], minPercent: number): number[] {
  const n = bytes.length
  if (n === 0) return []
  const total = bytes.reduce((sum, value) => sum + value, 0)
  const raw = bytes.map((value) => (total > 0 ? (value / total) * 100 : 100 / n))
  if (n * minPercent >= 100) return raw.map(() => 100 / n)

  const fixed = new Set<number>()
  const widths = [...raw]
  for (;;) {
    const free = raw.map((_, i) => i).filter((i) => !fixed.has(i))
    const freeRaw = free.reduce((sum, i) => sum + raw[i]!, 0)
    const remaining = 100 - fixed.size * minPercent
    let clampedAny = false
    for (const i of free) {
      const width = freeRaw > 0 ? (raw[i]! / freeRaw) * remaining : remaining / free.length
      widths[i] = width
      if (width < minPercent) {
        fixed.add(i)
        clampedAny = true
      }
    }
    if (!clampedAny) break
  }
  for (const i of fixed) widths[i] = minPercent

  // Fold floating-point residue into the widest block so the bar never over/under-fills.
  const residue = 100 - widths.reduce((sum, value) => sum + value, 0)
  let widest = 0
  for (let i = 1; i < n; i++) if (widths[i]! > widths[widest]!) widest = i
  widths[widest] = widths[widest]! + residue
  return widths
}

export function layoutXRay(
  segments: readonly XRaySegment[],
  totalBytes: number,
  widthPx: number,
  firstDifferenceByte?: number | null,
  culpritSegmentIndex?: number | null,
): XRayLayout {
  const width = Number.isFinite(widthPx) && widthPx > 0 ? widthPx : 0
  const minPx = Math.max(6, 0.015 * width)
  const maxBlocks = Math.max(1, Math.floor(width / (minPx + 1)))
  const sumBytes = segments.reduce((sum, segment) => sum + segmentBytes(segment), 0)
  const scaleBytes = Math.max(sumBytes, Number.isFinite(totalBytes) ? totalBytes : 0)
  const pxPerByte = scaleBytes > 0 ? width / scaleBytes : 0

  let work: WorkBlock[] = segments.map((segment, index) => ({
    status: segment.status,
    startByte: segment.startByte,
    endByte: segment.endByte,
    bytes: segmentBytes(segment),
    tokens: segment.estimatedTokens,
    members: [index],
    primary: index,
    primaryBytes: segmentBytes(segment),
  }))

  if (work.length > maxBlocks) {
    work = mergeSameStatusRuns(work, maxBlocks)
    if (work.length > maxBlocks) work = absorbSlivers(work, maxBlocks, pxPerByte, minPx)
    if (work.length > maxBlocks) work = mergeSmallestPairs(work, maxBlocks)
  }

  const minPercent = width > 0 ? (minPx / width) * 100 : 0
  const widths = allocateWidths(work.map((block) => block.bytes), minPercent)
  const blockOfSegment: number[] = new Array<number>(segments.length).fill(0)
  let left = 0
  const blocks: XRayBlock[] = work.map((block, index) => {
    for (const member of block.members) blockOfSegment[member] = index
    const laid: XRayBlock = {
      index,
      status: block.status,
      startByte: block.startByte,
      endByte: block.endByte,
      bytes: block.bytes,
      estimatedTokens: block.tokens,
      segmentIndices: block.members,
      primaryIndex: block.primary,
      leftPercent: left,
      widthPercent: widths[index]!,
    }
    left += widths[index]!
    return laid
  })

  const culpritBlockIndex = culpritSegmentIndex !== undefined && culpritSegmentIndex !== null
    ? (blockOfSegment[culpritSegmentIndex] ?? null)
    : null
  let culpritLeftPercent: number | null = null
  if (typeof firstDifferenceByte === 'number' && Number.isFinite(firstDifferenceByte) && blocks.length > 0) {
    const byte = firstDifferenceByte
    const found = blocks.findIndex((block) => byte >= block.startByte && byte < block.endByte)
    if (found < 0) {
      // Before the first block, or at/after the end (a removed tail): pin the caret to that edge.
      culpritLeftPercent = byte < blocks[0]!.startByte ? 0 : 100
    } else {
      const block = blocks[found]!
      const span = block.endByte - block.startByte
      const within = span > 0 ? Math.min(1, Math.max(0, (byte - block.startByte) / span)) : 0
      culpritLeftPercent = Math.min(100, Math.max(0, block.leftPercent + within * block.widthPercent))
    }
  }

  return { blocks, minPx, maxBlocks, blockOfSegment, culpritBlockIndex, culpritLeftPercent }
}

/** Identity of a contributor, matching `contributorKey` in `@dsh-cacheline/core` (ledger.ts). */
export function attributionKey(attribution: Attribution): string {
  const { kind, sourcePlugin, sectionName, sourceKind, label } = attribution
  return JSON.stringify([kind, sourcePlugin, sectionName, sourceKind, label])
}

/**
 * The segment that belongs to the culprit itself, matched by contributor identity — never by byte
 * position, which after a removal would point at the culprit's innocent successor. Prefers a changed
 * segment. `null` when the culprit is not in the current comparison (removed section or tail).
 */
export function findCulpritSegmentIndex(blame: BlameReport | null): number | null {
  if (blame === null || blame.culprit === null) return null
  const key = attributionKey(blame.culprit.attribution)
  const byte = blame.firstDifferenceByte
  let fallback: number | null = null
  for (const [index, segment] of blame.segments.entries()) {
    if (attributionKey(segment.attribution) !== key) continue
    if (byte !== null && byte >= segment.startByte && byte < segment.endByte) return index
    if (segment.status === 'mutated') return index
    fallback ??= index
  }
  return fallback
}

/** Segments for a health-board contributor; changed ones first. */
export function findContributorSegmentIndex(blame: BlameReport | null, attribution: Attribution): number | null {
  if (blame === null) return null
  const key = attributionKey(attribution)
  let fallback: number | null = null
  for (const [index, segment] of blame.segments.entries()) {
    if (attributionKey(segment.attribution) !== key) continue
    if (segment.status === 'mutated' || segment.status === 'invalidated-downstream') return index
    fallback ??= index
  }
  return fallback
}

export function sameContributor(a: Attribution, b: Attribution): boolean {
  return attributionKey(a) === attributionKey(b)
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
  readonly turns: number
  readonly overtimeLocked: boolean
  readonly lockExpiresAtMs: number | null
  readonly lockRemainingMs: number | null
  readonly stale: boolean
}

/** Fraction of the TTL under which a sliding cache counts as about to expire. */
export const EXPIRING_FRACTION = 0.2

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

export function isSessionLocked(session: SessionCachelineView | null, serverNowMs: number): boolean {
  if (session === null) return false
  const lock = session.overtimeLock
  if (lock === null) return session.evaluation.overtimeLocked
  if (!lock.enabled) return false
  return lock.expiresAtMs === undefined || lock.expiresAtMs > serverNowMs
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
    const leadMs = policy?.keepaliveConfig.keepaliveLeadMs ?? 0
    const threshold = ttlMs !== null && ttlMs > 0 ? Math.max(leadMs, ttlMs * EXPIRING_FRACTION) : leadMs
    state = remainingMs <= threshold ? 'expiring' : 'warm'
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
    turns: ledger?.turns ?? 0,
    overtimeLocked,
    lockExpiresAtMs,
    lockRemainingMs: lockExpiresAtMs === null ? null : Math.max(0, lockExpiresAtMs - serverNowMs),
    stale: link.status === 'reconnecting',
  }
}

// ---------------------------------------------------------------------------------------------
// Dynamic section approval

export type ApproveBlockReason = 'not-live' | 'not-static-prefix' | 'protected' | 'immovable' | 'already-approved'

export interface ApproveEligibility {
  readonly eligible: boolean
  readonly reason: ApproveBlockReason | null
  readonly section: SessionSectionView | null
  /** High-risk sections need an explicit second confirmation before approval. */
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
 * immovable (protected anchor, complete or instruction section), and no approval already covers
 * its current risk. A rule whose reviewed risk no longer covers the live section needs re-review.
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
  if (section.risk.reasons.some(({ code }) => code === 'protected-anchor')) return block('protected')
  if (isSectionImmovable(section.risk)) return block('immovable')
  if (rule !== null && !needsReview) return block('already-approved')
  if (section.zone !== 'static-prefix' && !needsReview) return block('not-static-prefix')
  return { eligible: true, reason: null, section, highRisk, needsReview }
}

export interface ApprovedRuleView {
  readonly rule: DynamicSectionApproval
  /** Saved but not applied: overrides only apply in `with-approved-overrides` mode. */
  readonly inactive: boolean
  /** A live section with this name/plugin is no longer covered by the reviewed risk. */
  readonly needsReview: boolean
}

export function describeApprovedRules(
  policy: CachelinePolicyView,
  session: SessionCachelineView | null,
): ApprovedRuleView[] {
  const inactive = policy.mode !== 'with-approved-overrides'
  return policy.approvedSectionRules.map((rule) => {
    const live = findLiveSection(session, rule.sectionName, rule.sourcePlugin)
    return { rule, inactive, needsReview: live !== null && !isSectionApprovalSatisfied(live, rule) }
  })
}

// ---------------------------------------------------------------------------------------------
// Formatters

/** Percent digits without the `%` sign; never rounds a partial value to 0 or 100. */
export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return '—'
  const percent = Math.min(100, Math.max(0, ratio * 100))
  if (percent === 0 || percent === 100) return String(percent)
  for (let digits = 0; digits <= 2; digits++) {
    const text = percent.toFixed(digits)
    const rounded = Number(text)
    if (rounded > 0 && rounded < 100) return text
  }
  return percent < 50 ? '0.01' : '99.99'
}

const usdFormats = new Map<string, Intl.NumberFormat>()

function usdFormat(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}|${digits}`
  let format = usdFormats.get(key)
  if (format === undefined) {
    try {
      format = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits })
    } catch {
      format = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits })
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
// Draft validation (mirrors `src/host/storage.ts` and the core keepalive config checks)

export const KEEPALIVE_CONFIG_KEYS = [
  'minCachedTokens',
  'maxConsecutiveKeepalives',
  'maxConcurrentSessions',
  'maxSpendRatio',
  'keepaliveLeadMs',
  'opaqueProbeIntervalMs',
  'circuitFailureThreshold',
  'circuitCooldownMs',
] as const satisfies readonly (keyof KeepaliveConfig)[]

// Compile-time guard: the list above must name every KeepaliveConfig key.
type MissingKeepaliveKey = Exclude<keyof KeepaliveConfig, (typeof KEEPALIVE_CONFIG_KEYS)[number]>
const _keepaliveKeysComplete: [MissingKeepaliveKey] extends [never] ? true : never = true
void _keepaliveKeysComplete

export type KeepaliveConfigKey = (typeof KEEPALIVE_CONFIG_KEYS)[number]

export const KEEPALIVE_INTEGER_KEYS: ReadonlySet<KeepaliveConfigKey> = new Set([
  'maxConsecutiveKeepalives',
  'maxConcurrentSessions',
  'circuitFailureThreshold',
])

export type KeepaliveDraft = { readonly [K in KeepaliveConfigKey]: string }

export type DraftFieldError =
  | 'required' | 'number' | 'non-negative' | 'integer' | 'positive-integer' | 'ttl-required' | 'invalid'

export type KeepaliveDraftResult =
  | { readonly ok: true; readonly config: KeepaliveConfig; readonly patch: Partial<KeepaliveConfig> }
  | { readonly ok: false; readonly errors: Partial<Record<KeepaliveConfigKey, DraftFieldError>> }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0
}

function hasOnlyFields(value: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(value).every((field) => fields.includes(field))
}

/** Same rules as the host's persisted-config check and `KeepaliveCoordinator.updateConfig`. */
export function isValidKeepaliveConfig(value: unknown): value is KeepaliveConfig {
  return isRecord(value)
    && KEEPALIVE_CONFIG_KEYS.every((key) => isNonNegativeNumber(value[key]))
    && Number.isSafeInteger(value.maxConsecutiveKeepalives)
    && Number.isSafeInteger(value.maxConcurrentSessions)
    && Number.isSafeInteger(value.circuitFailureThreshold)
}

export function keepaliveDraftFrom(config: KeepaliveConfig): KeepaliveDraft {
  const draft = {} as Record<KeepaliveConfigKey, string>
  for (const key of KEEPALIVE_CONFIG_KEYS) draft[key] = String(config[key])
  return draft
}

function parseDraftNumber(text: string, integer: boolean): number | DraftFieldError {
  const trimmed = text.trim()
  if (trimmed === '') return 'required'
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return 'number'
  if (value < 0) return 'non-negative'
  if (integer && !Number.isSafeInteger(value)) return 'integer'
  return value
}

/** Validates every field and returns only the keys that differ from `current`. */
export function validateKeepaliveDraft(draft: KeepaliveDraft, current: KeepaliveConfig): KeepaliveDraftResult {
  const errors: Partial<Record<KeepaliveConfigKey, DraftFieldError>> = {}
  const config = { ...current } as Record<KeepaliveConfigKey, number>
  const patch: Partial<Record<KeepaliveConfigKey, number>> = {}
  for (const key of KEEPALIVE_CONFIG_KEYS) {
    const parsed = parseDraftNumber(draft[key], KEEPALIVE_INTEGER_KEYS.has(key))
    if (typeof parsed === 'string') {
      errors[key] = parsed
      continue
    }
    config[key] = parsed
    if (!Object.is(parsed, current[key])) patch[key] = parsed
  }
  if (Object.keys(errors).length > 0 || !isValidKeepaliveConfig(config)) return { ok: false, errors }
  return { ok: true, config, patch }
}

function isPricing(value: unknown): boolean {
  return isRecord(value)
    && hasOnlyFields(value, 'inputRate', 'outputRate', 'cacheReadRate', 'cacheWriteRate')
    && [value.inputRate, value.outputRate, value.cacheReadRate, value.cacheWriteRate].every(isNonNegativeNumber)
}

/** Client mirror of the host's strict `isValidProviderOverride` (`src/host/storage.ts`). */
export function isValidProviderOverride(value: unknown): value is ProviderProfileOverride {
  if (!isRecord(value) || !hasOnlyFields(
    value,
    'provider', 'model', 'ttlKind', 'ttlMs', 'autoKeepaliveDefault',
    'breakpointStyle', 'maxBreakpoints', 'keepaliveReplayMode',
    'probeInputTokens', 'pricing', 'verified',
  )) return false

  const {
    provider, model, ttlKind, ttlMs, autoKeepaliveDefault, breakpointStyle,
    maxBreakpoints, keepaliveReplayMode, probeInputTokens, pricing, verified,
  } = value
  if (ttlKind === 'sliding' && (ttlMs === undefined || ttlMs === null)) return false
  return (provider === undefined || typeof provider === 'string')
    && (model === undefined || typeof model === 'string')
    && (ttlKind === undefined || ttlKind === 'sliding' || ttlKind === 'long-opaque' || ttlKind === 'unknown')
    && (ttlMs === undefined || ttlMs === null || (isFiniteNumber(ttlMs) && Number.isSafeInteger(ttlMs) && ttlMs > 0))
    && (autoKeepaliveDefault === undefined || typeof autoKeepaliveDefault === 'boolean')
    && (breakpointStyle === undefined || breakpointStyle === 'implicit-prefix'
      || breakpointStyle === 'anthropic-cache-control' || breakpointStyle === 'none')
    && (maxBreakpoints === undefined || (isNonNegativeNumber(maxBreakpoints) && Number.isSafeInteger(maxBreakpoints)))
    && (keepaliveReplayMode === undefined || keepaliveReplayMode === 'exact-replay' || keepaliveReplayMode === 'append-probe')
    && (probeInputTokens === undefined || (isNonNegativeNumber(probeInputTokens) && Number.isSafeInteger(probeInputTokens)))
    && (pricing === undefined || pricing === null || isPricing(pricing))
    && (verified === undefined || typeof verified === 'boolean')
}

export interface PricingDraft {
  readonly inputRate: string
  readonly outputRate: string
  readonly cacheReadRate: string
  readonly cacheWriteRate: string
}

/** `inherit` omits the field, `clear` sends an explicit `null`, `set` sends the typed value. */
export type TriState = 'inherit' | 'clear' | 'set'

/** Editable row; empty strings mean "leave unset" so the override only patches what the user typed. */
export interface ProviderOverrideDraft {
  readonly key: string
  readonly provider: string
  readonly model: string
  readonly ttlKind: '' | TtlKind
  readonly ttlMode: TriState
  readonly ttlMs: string
  readonly autoKeepaliveDefault: '' | 'on' | 'off'
  readonly breakpointStyle: '' | BreakpointStyle
  readonly maxBreakpoints: string
  readonly keepaliveReplayMode: '' | KeepaliveReplayMode
  readonly probeInputTokens: string
  readonly pricingMode: TriState
  readonly pricing: PricingDraft
  /** Always serialized explicitly, so an unchecked custom price can never authorize spending. */
  readonly verified: boolean
}

export type ProviderOverrideField =
  | Exclude<keyof ProviderOverrideDraft, 'key' | 'pricing' | 'ttlMode' | 'pricingMode' | 'verified'>
  | `pricing.${keyof PricingDraft}`

export type ProviderOverrideResult =
  | { readonly ok: true; readonly value: ProviderProfileOverride }
  | { readonly ok: false; readonly errors: Partial<Record<ProviderOverrideField, DraftFieldError>> }

const numberText = (value: number | null | undefined): string => (value === undefined || value === null ? '' : String(value))

const triStateOf = (value: unknown): TriState => (value === undefined ? 'inherit' : value === null ? 'clear' : 'set')

export function emptyPricingDraft(): PricingDraft {
  return { inputRate: '', outputRate: '', cacheReadRate: '', cacheWriteRate: '' }
}

export function overrideToDraft(override: ProviderProfileOverride, key: string): ProviderOverrideDraft {
  return {
    key,
    provider: override.provider ?? '',
    model: override.model ?? '',
    ttlKind: override.ttlKind ?? '',
    ttlMode: triStateOf(override.ttlMs),
    ttlMs: numberText(override.ttlMs),
    autoKeepaliveDefault: override.autoKeepaliveDefault === undefined ? '' : override.autoKeepaliveDefault ? 'on' : 'off',
    breakpointStyle: override.breakpointStyle ?? '',
    maxBreakpoints: numberText(override.maxBreakpoints),
    keepaliveReplayMode: override.keepaliveReplayMode ?? '',
    probeInputTokens: numberText(override.probeInputTokens),
    pricingMode: triStateOf(override.pricing),
    pricing: override.pricing
      ? {
          inputRate: String(override.pricing.inputRate),
          outputRate: String(override.pricing.outputRate),
          cacheReadRate: String(override.pricing.cacheReadRate),
          cacheWriteRate: String(override.pricing.cacheWriteRate),
        }
      : emptyPricingDraft(),
    verified: override.verified === true,
  }
}

export function emptyOverrideDraft(key: string): ProviderOverrideDraft {
  return overrideToDraft({}, key)
}

export function validateProviderOverride(draft: ProviderOverrideDraft): ProviderOverrideResult {
  const errors: Partial<Record<ProviderOverrideField, DraftFieldError>> = {}
  const value: Record<string, unknown> = {}
  const provider = draft.provider.trim()
  const model = draft.model.trim()
  if (provider) value.provider = provider
  if (model) value.model = model
  if (draft.ttlKind) value.ttlKind = draft.ttlKind

  const sliding = draft.ttlKind === 'sliding'
  if (draft.ttlMode === 'set') {
    const text = draft.ttlMs.trim()
    const ttl = Number(text)
    if (text === '') errors.ttlMs = sliding ? 'ttl-required' : 'required'
    else if (!Number.isSafeInteger(ttl) || ttl <= 0) errors.ttlMs = 'positive-integer'
    else value.ttlMs = ttl
  } else {
    if (draft.ttlMode === 'clear') value.ttlMs = null
    // The host rejects a sliding TTL kind without a concrete TTL.
    if (sliding) errors.ttlMs = 'ttl-required'
  }

  if (draft.autoKeepaliveDefault) value.autoKeepaliveDefault = draft.autoKeepaliveDefault === 'on'
  if (draft.breakpointStyle) value.breakpointStyle = draft.breakpointStyle
  if (draft.keepaliveReplayMode) value.keepaliveReplayMode = draft.keepaliveReplayMode

  for (const field of ['maxBreakpoints', 'probeInputTokens'] as const) {
    if (draft[field].trim() === '') continue
    const parsed = parseDraftNumber(draft[field], true)
    if (typeof parsed === 'string') errors[field] = parsed
    else value[field] = parsed
  }

  if (draft.pricingMode === 'clear') {
    value.pricing = null
  } else if (draft.pricingMode === 'set') {
    const pricing: Record<string, number> = {}
    for (const field of ['inputRate', 'outputRate', 'cacheReadRate', 'cacheWriteRate'] as const) {
      const parsed = parseDraftNumber(draft.pricing[field], false)
      if (typeof parsed === 'string') errors[`pricing.${field}`] = parsed
      else pricing[field] = parsed
    }
    value.pricing = pricing
  }

  value.verified = Boolean(draft.verified)

  if (Object.keys(errors).length > 0) return { ok: false, errors }
  // Defence in depth: the assembled value must pass the exact host rule.
  if (!isValidProviderOverride(value)) return { ok: false, errors: { ttlKind: 'invalid' } }
  return { ok: true, value }
}

export type ProviderOverridesResult =
  | { readonly ok: true; readonly overrides: readonly ProviderProfileOverride[]; readonly spendsMoney: boolean }
  | { readonly ok: false; readonly errors: Readonly<Record<string, Partial<Record<ProviderOverrideField, DraftFieldError>>>> }

/** Validates every row (keyed by `draft.key`); `spendsMoney` flags any `verified: true` override. */
export function validateProviderOverrides(drafts: readonly ProviderOverrideDraft[]): ProviderOverridesResult {
  const overrides: ProviderProfileOverride[] = []
  const errors: Record<string, Partial<Record<ProviderOverrideField, DraftFieldError>>> = {}
  for (const draft of drafts) {
    const result = validateProviderOverride(draft)
    if (result.ok) overrides.push(result.value)
    else errors[draft.key] = result.errors
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return { ok: true, overrides, spendsMoney: overrides.some((override) => override.verified === true) }
}

/** Custom prices entered without the "verified" check: saved, but never used to authorize spend. */
export function hasUnverifiedCustomPricing(draft: ProviderOverrideDraft): boolean {
  return draft.pricingMode === 'set' && !draft.verified
}

// ---------------------------------------------------------------------------------------------
// Health board

export interface HealthBoardQuery {
  readonly sort: HealthSortField
  readonly kind: HealthKindFilter
  readonly hideA: boolean
}

/** Worst grade first. */
const GRADE_RANK: Readonly<Record<HealthGrade, number>> = { F: 0, D: 1, C: 2, B: 3, A: 4 }

export function invalidationRate(entry: ContributorHealth): number {
  return entry.comparedTurns > 0 ? entry.invalidations / entry.comparedTurns : 0
}

export function isLowConfidence(entry: ContributorHealth): boolean {
  const { confidence } = entry.attribution
  return confidence === 'unknown' || confidence === 'section-name-only'
}

export function selectFilteredHealthBoard(
  board: readonly ContributorHealth[],
  query: HealthBoardQuery,
): ContributorHealth[] {
  const rows = board.filter((entry) =>
    (query.kind === 'all' || entry.attribution.kind === query.kind) && !(query.hideA && entry.grade === 'A'))
  const byWaste = (a: ContributorHealth, b: ContributorHealth): number =>
    b.estimatedWastedTokens - a.estimatedWastedTokens || a.attribution.label.localeCompare(b.attribution.label)
  const compare: Record<HealthSortField, (a: ContributorHealth, b: ContributorHealth) => number> = {
    grade: (a, b) => GRADE_RANK[a.grade] - GRADE_RANK[b.grade] || byWaste(a, b),
    wastedTokens: byWaste,
    invalidations: (a, b) => b.invalidations - a.invalidations || byWaste(a, b),
    invalidationRate: (a, b) => invalidationRate(b) - invalidationRate(a) || byWaste(a, b),
  }
  return rows.sort(compare[query.sort])
}
