import { isRenderableTimestamp, type CachelineStateSnapshot, type SessionCachelineView } from '../shared/protocol.js'
import { isValidKeepaliveConfig, isValidProviderOverride } from './settings-draft.js'

/**
 * Ingress validation for host snapshots. Everything the selectors and components dereference is
 * checked here, so a malformed payload (e.g. `sessions: [null]`) is rejected at the boundary rather
 * than throwing deep inside a render.
 */

type Rec = Record<string, unknown>
type PresentationFields = 'recentProbes' | 'lastTurnAtMs' | 'latestUsage'
type WireSession = Omit<SessionCachelineView, PresentationFields> & Partial<Pick<SessionCachelineView, PresentationFields>>
type WireSnapshot = Omit<CachelineStateSnapshot, 'sessions'> & { readonly sessions: readonly WireSession[] }

const isRecord = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isNonNegativeNumber = (value: unknown): value is number => isFiniteNumber(value) && value >= 0
const isString = (value: unknown): value is string => typeof value === 'string'
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean'
const isNullable = <T>(check: (value: unknown) => value is T) => (value: unknown): value is T | null =>
  value === null || check(value)
const isOptional = <T>(check: (value: unknown) => value is T) => (value: unknown): value is T | undefined =>
  value === undefined || check(value)
const isArrayOf = <T>(check: (value: unknown) => boolean, maxLength = Infinity) => (value: unknown): value is T[] => {
  if (!Array.isArray(value) || value.length > maxLength) return false
  for (const item of value) {
    if (!check(item)) return false
  }
  return true
}

const MODES = new Set(['observe-only', 'safe-context-only', 'with-approved-overrides'])
const RISK_LEVELS = new Set(['low', 'medium', 'high'])
const GRADES = new Set(['A', 'B', 'C', 'D', 'F'])
const KINDS = new Set(['section', 'tool', 'message'])
const SEGMENT_STATUSES = new Set(['cached', 'mutated', 'invalidated-downstream', 'dynamic-tail', 'new-tail'])
const CIRCUITS = new Set(['closed', 'open', 'half-open'])
const ZONES = new Set(['static-prefix', 'dynamic', 'protected-suffix'])
const TTL_KINDS = new Set(['sliding', 'long-opaque', 'unknown'])
const OPTIONAL_USAGE_FIELDS = ['cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'reasoningTokens']
const PROBE_LOG_FIELDS = new Set(['atMs', 'trigger', 'status', 'cacheReadTokens', 'costUsd', 'error'])

const isNullableNumber = isNullable(isFiniteNumber)
const isNullableString = isNullable(isString)
const isOptionalString = isOptional(isString)
const isNullableTimestamp = isNullable(isRenderableTimestamp)
const isOptionalTimestamp = isOptional(isRenderableTimestamp)
const isOptionalNullableTimestamp = isOptional(isNullableTimestamp)
const isNullableNonNegativeNumber = isNullable(isNonNegativeNumber)
const isOptionalNonNegativeNumber = isOptional(isNonNegativeNumber)
const isStringArray = isArrayOf<string>(isString)

function isUsageTotals(value: unknown): boolean {
  return isRecord(value) && isFiniteNumber(value.inputTokens) && isFiniteNumber(value.outputTokens)
    && isNullableNumber(value.cacheReadTokens) && isNullableNumber(value.cacheWriteTokens)
}

function isLedger(value: unknown): boolean {
  return isRecord(value)
    && ['turns', 'probes', 'unreportedTurns', 'unreportedWriteTurns', 'unpricedTurns', 'unpricedProbes',
      'readDiscountUsd', 'writePremiumUsd', 'keepaliveSpendUsd', 'accountedNetSavingsUsd'].every((key) => isFiniteNumber(value[key]))
    && isUsageTotals(value.turnUsage) && isUsageTotals(value.probeUsage)
    && isNullableNumber(value.observedHitRate) && isNullableNumber(value.latestTurnHitRate)
    && isNullableNumber(value.netSavingsUsd)
}

function isAttribution(value: unknown): boolean {
  return isRecord(value) && KINDS.has(value.kind as string) && isString(value.label) && isString(value.confidence)
    && isOptionalString(value.sectionName) && isOptionalString(value.sourcePlugin)
    && isOptionalString(value.sourceKind)
}

function isRisk(value: unknown): boolean {
  return isRecord(value) && RISK_LEVELS.has(value.level as string)
    && isArrayOf((reason) => isRecord(reason) && isString(reason.code))(value.reasons)
}

function isApprovalRule(value: unknown): boolean {
  return isRecord(value) && isString(value.sectionName) && (value.sourcePlugin == null || isString(value.sourcePlugin))
    && RISK_LEVELS.has(value.approvedRiskLevel as string) && isStringArray(value.approvedRiskReasons)
}

function isPolicy(value: unknown): boolean {
  return isRecord(value) && MODES.has(value.mode as string) && isBoolean(value.preserveSuffixPrecedence)
    && isStringArray(value.approvedDynamicSections)
    && isArrayOf(isApprovalRule)(value.approvedSectionRules)
    && isArrayOf(isValidProviderOverride)(value.providerOverrides)
    && isValidKeepaliveConfig(value.keepaliveConfig)
}

function isHealth(value: unknown): boolean {
  return isRecord(value) && isAttribution(value.attribution) && GRADES.has(value.grade as string)
    && ['comparedTurns', 'invalidations', 'wastedBytes', 'estimatedWastedTokens'].every((key) => isFiniteNumber(value[key]))
    && isNullableNumber(value.estimatedWastedUsd)
}

function isSpan(value: Rec): boolean {
  return isFiniteNumber(value.startByte) && isFiniteNumber(value.endByte)
}

function isSegment(value: unknown): boolean {
  return isRecord(value) && isSpan(value) && SEGMENT_STATUSES.has(value.status as string)
    && isAttribution(value.attribution) && isFiniteNumber(value.estimatedTokens)
}

function isBlame(value: unknown): boolean {
  if (value === null) return true
  if (!isRecord(value)) return false
  const { culprit } = value
  return isFiniteNumber(value.generation) && isFiniteNumber(value.previousGeneration)
    && isFiniteNumber(value.nextBytes) && isFiniteNumber(value.previousBytes) && isNonNegativeNumber(value.matchingPrefixBytes)
    && isFiniteNumber(value.localPrefixMatchRatio) && isFiniteNumber(value.estimatedWastedTokens)
    && isNullableNumber(value.firstDifferenceByte) && isNullableNumber(value.providerHitRate)
    && isNullableNumber(value.estimatedWastedUsd) && isBoolean(value.sameRoute)
    && isArrayOf(isSegment)(value.segments)
    && (culprit === null || (isRecord(culprit) && isAttribution(culprit.attribution)
      && isString(culprit.recommendation) && isStringArray(culprit.volatileVariables)))
}

function isSection(value: unknown): boolean {
  return isRecord(value) && isString(value.name) && isSpan(value) && isFiniteNumber(value.originalIndex)
    && ZONES.has(value.zone as string) && isRisk(value.risk) && isOptionalString(value.sourcePlugin)
    && isArrayOf(isRecord)(value.variables)
}

function isEconomics(value: unknown): boolean {
  return value === null || (isRecord(value) && isBoolean(value.allowed) && isString(value.reason)
    && isNullableNumber(value.nextProbeCostUsd))
}

function isEvaluation(value: unknown): boolean {
  return isRecord(value) && isBoolean(value.eligible) && (value.reason === null || isString(value.reason))
    && isBoolean(value.overtimeLocked) && CIRCUITS.has(value.circuitStatus as string)
    && isFiniteNumber(value.consecutiveCount) && isNullableTimestamp(value.expiresAtMs)
    && isNullableTimestamp(value.dueAtMs) && isEconomics(value.economics)
}

function isProfile(value: unknown): boolean {
  return value === null || (isRecord(value) && TTL_KINDS.has(value.ttlKind as string)
    && isNullableNumber(value.ttlMs) && isBoolean(value.verified) && isString(value.breakpointStyle))
}

function isLock(value: unknown): boolean {
  return value === null || (isRecord(value) && isBoolean(value.enabled) && isOptionalTimestamp(value.expiresAtMs))
}

function isProbeLogEntry(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).every(key => PROBE_LOG_FIELDS.has(key))
    && isRenderableTimestamp(value.atMs)
    && (value.trigger === 'auto' || value.trigger === 'manual')
    && (value.status === 'success' || value.status === 'error' || value.status === 'aborted')
    && isNullableNonNegativeNumber(value.cacheReadTokens) && isNullableNonNegativeNumber(value.costUsd)
    && isNullableString(value.error)
}

const isProbeHistory = isOptional(isArrayOf(isProbeLogEntry, 8))

function isBreakpoint(value: unknown): boolean {
  return isRecord(value) && isString(value.name) && (value.target === 'tool' || value.target === 'system-section')
}

function isLatestUsage(value: unknown): boolean {
  return value == null || (isRecord(value)
    && isNonNegativeNumber(value.inputTokens) && isNonNegativeNumber(value.outputTokens)
    && OPTIONAL_USAGE_FIELDS.every(key => isOptionalNonNegativeNumber(value[key]))
    && Object.keys(value).every(key => key === 'inputTokens' || key === 'outputTokens' || OPTIONAL_USAGE_FIELDS.includes(key)))
}

function isSession(value: unknown): boolean {
  if (!isRecord(value)) return false
  const { sessionId, manualProbe, latestToolDrift } = value
  return isString(sessionId) && sessionId.length > 0
    && isNullableString(value.provider) && isNullableString(value.model)
    && isProfile(value.profile) && isNullableNumber(value.latestGeneration) && isBoolean(value.isGenerating)
    && isEvaluation(value.evaluation)
    && isRecord(manualProbe) && isBoolean(manualProbe.eligible) && isString(manualProbe.reason)
    && isEconomics(manualProbe.economics)
    && isLock(value.overtimeLock) && isLedger(value.ledger) && isBlame(value.latestBlame)
    && (latestToolDrift === null || (isRecord(latestToolDrift) && isBoolean(latestToolDrift.hasDrift)
      && isStringArray(latestToolDrift.added) && isStringArray(latestToolDrift.removed)
      && isStringArray(latestToolDrift.changed)))
    && isArrayOf(isSection)(value.latestSections)
    && isArrayOf(isBreakpoint)(value.latestBreakpoints)
    && isNullableString(value.lastProbeError) && isNullableTimestamp(value.lastProbeAtMs)
    && isProbeHistory(value.recentProbes) && isOptionalNullableTimestamp(value.lastTurnAtMs) && isLatestUsage(value.latestUsage)
}

export type SnapshotCheck =
  | { readonly kind: 'ok'; readonly snapshot: CachelineStateSnapshot }
  | { readonly kind: 'incompatible'; readonly version: unknown }
  | { readonly kind: 'invalid' }

function isWireSnapshot(value: unknown): value is WireSnapshot {
  return isRecord(value) && value.version === 1
    && isString(value.hostInstanceId) && value.hostInstanceId.length > 0
    && isFiniteNumber(value.revision) && isFiniteNumber(value.policyRevision) && isRenderableTimestamp(value.generatedAtMs)
    && isPolicy(value.policy) && isLedger(value.globalLedger)
    && isArrayOf(isHealth)(value.healthBoard) && isArrayOf(isSession)(value.sessions)
    && isNullableString(value.focusedSessionId)
}

/** Full structural check of a v1 snapshot with all presentation fields populated. */
export function isValidSnapshot(value: unknown): value is CachelineStateSnapshot {
  return isWireSnapshot(value) && value.sessions.every(session =>
    session.recentProbes !== undefined && session.lastTurnAtMs !== undefined && session.latestUsage !== undefined)
}

export function checkSnapshot(value: unknown): SnapshotCheck {
  if (!isRecord(value) || !('version' in value)) return { kind: 'invalid' }
  if (value.version !== 1) return { kind: 'incompatible', version: value.version }
  if (!isWireSnapshot(value)) return { kind: 'invalid' }

  // Early v1 hosts omit these additive fields. Preserve valid values sent by newer hosts.
  return {
    kind: 'ok',
    snapshot: {
      ...value,
      sessions: value.sessions.map(session => ({
        ...session,
        recentProbes: session.recentProbes ?? [],
        lastTurnAtMs: session.lastTurnAtMs ?? null,
        latestUsage: session.latestUsage ?? null,
      })),
    },
  }
}
