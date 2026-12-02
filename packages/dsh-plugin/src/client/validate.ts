import type { CachelineStateSnapshot } from '../shared/protocol.js'

/**
 * Ingress validation for host snapshots. Everything the selectors and components dereference is
 * checked here, so a malformed payload (e.g. `sessions: [null]`) is rejected at the boundary rather
 * than throwing deep inside a render.
 */

type Rec = Record<string, unknown>

const isRecord = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isString = (value: unknown): value is string => typeof value === 'string'
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean'
const isNullable = <T>(check: (value: unknown) => value is T) => (value: unknown): value is T | null =>
  value === null || check(value)
const isOptional = <T>(check: (value: unknown) => value is T) => (value: unknown): value is T | undefined =>
  value === undefined || check(value)
const isArrayOf = <T>(check: (value: unknown) => boolean) => (value: unknown): value is T[] =>
  Array.isArray(value) && value.every(check)

const MODES = new Set(['observe-only', 'safe-context-only', 'with-approved-overrides'])
const RISK_LEVELS = new Set(['low', 'medium', 'high'])
const GRADES = new Set(['A', 'B', 'C', 'D', 'F'])
const KINDS = new Set(['section', 'tool', 'message'])
const SEGMENT_STATUSES = new Set(['cached', 'mutated', 'invalidated-downstream', 'dynamic-tail', 'new-tail'])
const CIRCUITS = new Set(['closed', 'open', 'half-open'])
const ZONES = new Set(['static-prefix', 'dynamic', 'protected-suffix'])
const TTL_KINDS = new Set(['sliding', 'long-opaque', 'unknown'])

const isNullableNumber = isNullable(isFiniteNumber)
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
    && isOptional(isString)(value.sectionName) && isOptional(isString)(value.sourcePlugin)
    && isOptional(isString)(value.sourceKind)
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
    && isArrayOf(isRecord)(value.providerOverrides)
    && isRecord(value.keepaliveConfig) && Object.values(value.keepaliveConfig).every(isFiniteNumber)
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
  return isFiniteNumber(value.generation) && isFiniteNumber(value.nextBytes) && isFiniteNumber(value.previousBytes)
    && isFiniteNumber(value.localPrefixMatchRatio) && isFiniteNumber(value.estimatedWastedTokens)
    && isNullableNumber(value.firstDifferenceByte) && isNullableNumber(value.providerHitRate)
    && isNullableNumber(value.estimatedWastedUsd) && isBoolean(value.sameRoute)
    && isArrayOf(isSegment)(value.segments)
    && (culprit === null || (isRecord(culprit) && isAttribution(culprit.attribution)
      && isString(culprit.recommendation) && isStringArray(culprit.volatileVariables)))
}

function isSection(value: unknown): boolean {
  return isRecord(value) && isString(value.name) && isSpan(value) && isFiniteNumber(value.originalIndex)
    && ZONES.has(value.zone as string) && isRisk(value.risk) && isOptional(isString)(value.sourcePlugin)
    && isArrayOf(isRecord)(value.variables)
}

function isEconomics(value: unknown): boolean {
  return value === null || (isRecord(value) && isBoolean(value.allowed) && isString(value.reason)
    && isNullableNumber(value.nextProbeCostUsd))
}

function isEvaluation(value: unknown): boolean {
  return isRecord(value) && isBoolean(value.eligible) && (value.reason === null || isString(value.reason))
    && isBoolean(value.overtimeLocked) && CIRCUITS.has(value.circuitStatus as string)
    && isFiniteNumber(value.consecutiveCount) && isNullableNumber(value.expiresAtMs)
    && isNullableNumber(value.dueAtMs) && isEconomics(value.economics)
}

function isProfile(value: unknown): boolean {
  return value === null || (isRecord(value) && TTL_KINDS.has(value.ttlKind as string)
    && isNullableNumber(value.ttlMs) && isBoolean(value.verified) && isString(value.breakpointStyle))
}

function isLock(value: unknown): boolean {
  return value === null || (isRecord(value) && isBoolean(value.enabled) && isOptional(isFiniteNumber)(value.expiresAtMs))
}

function isSession(value: unknown): boolean {
  return isRecord(value) && isString(value.sessionId) && value.sessionId.length > 0
    && isNullable(isString)(value.provider) && isNullable(isString)(value.model)
    && isProfile(value.profile) && isNullableNumber(value.latestGeneration) && isBoolean(value.isGenerating)
    && isEvaluation(value.evaluation)
    && isRecord(value.manualProbe) && isBoolean(value.manualProbe.eligible) && isString(value.manualProbe.reason)
    && isEconomics(value.manualProbe.economics)
    && isLock(value.overtimeLock) && isLedger(value.ledger) && isBlame(value.latestBlame)
    && (value.latestToolDrift === null || (isRecord(value.latestToolDrift) && isBoolean(value.latestToolDrift.hasDrift)
      && isStringArray(value.latestToolDrift.added) && isStringArray(value.latestToolDrift.removed)
      && isStringArray(value.latestToolDrift.changed)))
    && isArrayOf(isSection)(value.latestSections)
    && isArrayOf((breakpoint) => isRecord(breakpoint) && isString(breakpoint.name) && isString(breakpoint.target))(value.latestBreakpoints)
    && isNullable(isString)(value.lastProbeError) && isNullableNumber(value.lastProbeAtMs)
}

export type SnapshotCheck =
  | { readonly kind: 'ok'; readonly snapshot: CachelineStateSnapshot }
  | { readonly kind: 'incompatible'; readonly version: unknown }
  | { readonly kind: 'invalid' }

/** Full structural check of a v1 snapshot (everything the client reads). */
export function isValidSnapshot(value: unknown): value is CachelineStateSnapshot {
  return isRecord(value) && value.version === 1
    && isString(value.hostInstanceId) && value.hostInstanceId.length > 0
    && isFiniteNumber(value.revision) && isFiniteNumber(value.policyRevision) && isFiniteNumber(value.generatedAtMs)
    && isPolicy(value.policy) && isLedger(value.globalLedger)
    && isArrayOf(isHealth)(value.healthBoard) && isArrayOf(isSession)(value.sessions)
    && isNullable(isString)(value.focusedSessionId)
}

export function checkSnapshot(value: unknown): SnapshotCheck {
  if (!isRecord(value) || !('version' in value)) return { kind: 'invalid' }
  if (value.version !== 1) return { kind: 'incompatible', version: value.version }
  return isValidSnapshot(value) ? { kind: 'ok', snapshot: value } : { kind: 'invalid' }
}
