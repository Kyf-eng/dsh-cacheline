/** JSON values accepted by the tool canonicalizer and persistence APIs. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | {
  readonly [key: string]: JsonValue
}

/** Half-open range in the UTF-8 encoding of the associated text. */
export interface ByteSpan {
  readonly startByte: number
  readonly endByte: number
}

/** DSH usage reports uncached inputs separately from cache reads and writes. */
export interface TokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly totalTokens?: number
  readonly reasoningTokens?: number
}

// Providers

export type ProviderFamily = 'deepseek' | 'anthropic' | 'openai' | 'custom-relay'
export type TtlKind = 'sliding' | 'long-opaque' | 'unknown'
export type BreakpointStyle = 'implicit-prefix' | 'anthropic-cache-control' | 'none'
export type KeepaliveReplayMode = 'exact-replay' | 'append-probe'
export type PricingSource = 'official' | 'user-override' | 'unverified' | 'unknown'

/** Total prices in USD per million tokens in each mutually exclusive billing bucket. */
export interface TokenPricing {
  readonly inputRate: number
  readonly outputRate: number
  readonly cacheReadRate: number
  readonly cacheWriteRate: number
}

export interface ProviderProfile {
  /** Original route and model identifiers from the host. */
  readonly provider: string
  readonly model: string
  readonly family: ProviderFamily
  readonly ttlKind: TtlKind
  /** Estimated retention window for sliding profiles. */
  readonly ttlMs: number | null
  readonly autoKeepaliveDefault: boolean
  readonly breakpointStyle: BreakpointStyle
  readonly maxBreakpoints: number
  readonly keepaliveReplayMode: KeepaliveReplayMode
  /** Host-confirmed upper bound for the extra input of an appended probe. */
  readonly probeInputTokens?: number
  readonly pricing: TokenPricing | null
  readonly pricingSource: PricingSource
  /** True when the prices can be used to make spending decisions. */
  readonly verified: boolean
  readonly pricingUrl?: string
  /** Billing tier or other qualifications on the published prices. */
  readonly pricingNote?: string
}

/**
 * Case-insensitive route and model selectors. Use an exact string, a glob with
 * `*` (including a trailing `*` for prefixes), or omit a selector for any value.
 * Matching patches compose from broad to specific. Later entries break ties.
 */
export interface ProviderProfileOverride extends Partial<Pick<ProviderProfile,
  'ttlKind' | 'ttlMs' | 'autoKeepaliveDefault' | 'breakpointStyle' | 'maxBreakpoints'
  | 'keepaliveReplayMode' | 'probeInputTokens' | 'pricing' | 'verified'>> {
  readonly provider?: string
  readonly model?: string
}

// Prompt compiler

export type PromptMode = 'observe-only' | 'safe-context-only' | 'with-approved-overrides'
export type SectionVolatility = 'static' | 'dynamic-context' | 'unknown'
export type SectionRiskLevel = 'low' | 'medium' | 'high'
export type SectionRiskReasonCode = 'protected-anchor' | 'complete-section' | 'instruction-section'
  | 'imperative-rule' | 'positional-reference' | 'directive-language' | 'mixed-context'
  | 'unclassified' | 'declarative-context'

export interface SectionRiskReason {
  readonly code: SectionRiskReasonCode
  readonly evidence?: string
}

export interface SectionRisk {
  readonly level: SectionRiskLevel
  readonly reasons: readonly SectionRiskReason[]
}

export interface DynamicSectionApproval {
  readonly sectionName: string
  /** Contributor plugin identity when reviewed; null/undefined means unattributed/built-in. */
  readonly sourcePlugin?: string | null
  /** Maximum risk level reviewed and approved. */
  readonly approvedRiskLevel: SectionRiskLevel
  /** Sorted unique risk reason codes present at review time. */
  readonly approvedRiskReasons: readonly SectionRiskReasonCode[]
}

export interface PromptSection {
  readonly name: string
  /** DSH assembly text, or exact rendered text if no variable table is supplied. */
  readonly text: string
  readonly interpolate?: boolean
  readonly complete?: boolean
  readonly volatility?: SectionVolatility
  readonly reorderSafe?: boolean
  /** Optional contributor metadata supplied explicitly by the host or plugin. */
  readonly sourcePlugin?: string
  /** Original template when `text` already contains interpolated values. */
  readonly template?: string
}

/** Structurally compatible with DSH tool schemas. Additional JSON fields travel with the tool. */
export interface ToolSchema {
  readonly name: string
  readonly description?: string
  readonly parameters?: Readonly<Record<string, unknown>>
  readonly deferLoading?: boolean
  readonly cache_control?: JsonValue
}

export interface PromptPolicy {
  readonly mode?: PromptMode
  readonly preserveSuffixPrecedence?: boolean
  readonly approvedDynamicSections?: readonly string[]
  readonly approvedDynamicSectionRules?: readonly DynamicSectionApproval[]
  /** Additional immovable anchors. DSH built-ins are always protected. */
  readonly protectedAnchors?: readonly string[]
  /** Additional tail anchors before which dynamic sections are placed. */
  readonly protectedSuffixAnchors?: readonly string[]
  /** When supplied, interpolates DSH templates once using this exact table. */
  readonly variables?: Readonly<Record<string, string | undefined>>
}

export type PromptZone = 'static-prefix' | 'dynamic' | 'protected-suffix'

/** A variable expansion range, relative to the rendered section text. */
export interface RenderedVariable extends ByteSpan {
  readonly name: string
  readonly value: string
}

export interface CompiledSection extends PromptSection, ByteSpan {
  readonly originalIndex: number
  readonly zone: PromptZone
  readonly risk: SectionRisk
  readonly variables: readonly RenderedVariable[]
}

export interface CompiledPrompt<TTool extends ToolSchema = ToolSchema> {
  readonly mode: PromptMode
  readonly systemText: string
  readonly sections: readonly CompiledSection[]
  readonly tools: readonly TTool[]
  readonly reordered: boolean
  /** End of consecutive stable system content, excluding a following separator. */
  readonly stablePrefixEndByte: number
}

export interface ToolSchemaDrift {
  readonly hasDrift: boolean
  readonly added: readonly string[]
  readonly removed: readonly string[]
  readonly changed: readonly string[]
}

export interface EphemeralCacheControl {
  readonly type: 'ephemeral'
}

/** Indices refer to the compiled tool or section list. Section byte offsets refer to system text. */
export type ExplicitBreakpoint = {
  readonly target: 'tool'
  readonly index: number
  readonly name: string
  readonly cache_control: EphemeralCacheControl
} | {
  readonly target: 'system-section'
  readonly index: number
  readonly name: string
  readonly endByte: number
  readonly cache_control: EphemeralCacheControl
}

// Turn snapshots and attribution

export interface MessageSourceSection {
  readonly name: string
  readonly text?: string
}

/** Public DSH message source metadata and optional explicit attribution. */
export interface MessageSource {
  readonly kind: string
  readonly form?: string
  readonly sections?: readonly MessageSourceSection[]
  readonly sourcePlugin?: string
}

export interface SnapshotMessage {
  readonly role: string
  readonly content: unknown
  readonly id?: string
  readonly source?: MessageSource
  readonly sourcePlugin?: string
  /** Optional exact model-visible serialization supplied by the adapter. */
  readonly wireText?: string
}

/** Generations increase with each fresh request snapshot within a session. */
export interface KeepaliveTurnSnapshot {
  readonly sessionId: string
  readonly generation: number
  readonly capturedAtMs: number
  readonly usage?: TokenUsage
}

export interface TurnSnapshotInput<TTool extends ToolSchema = ToolSchema> extends KeepaliveTurnSnapshot {
  readonly provider: string
  readonly model: string
  readonly compiled?: CompiledPrompt<TTool>
  readonly sections?: readonly PromptSection[]
  readonly variables?: PromptPolicy['variables']
  readonly tools?: readonly TTool[]
  readonly messages?: readonly SnapshotMessage[]
}

export type SnapshotPartKind = 'section' | 'tool' | 'message'
export type AttributionConfidence = 'explicit' | 'built-in' | 'section-name-only' | 'unknown'

export interface Attribution {
  readonly kind: SnapshotPartKind
  readonly label: string
  readonly confidence: AttributionConfidence
  readonly sectionName?: string
  readonly sourcePlugin?: string
  readonly sourceKind?: string
  readonly sourceForm?: string
  readonly risk?: SectionRiskLevel
}

export interface AttributionSpan extends ByteSpan {
  readonly attribution: Attribution
}

export interface SnapshotPart extends AttributionSpan {
  /** Identity used to align comparable parts during diagnostics. */
  readonly key: string
  readonly dynamic: boolean
  readonly attributionSpans?: readonly AttributionSpan[]
  readonly template?: string
  /** Variable ranges in snapshot coordinates. */
  readonly variables?: readonly RenderedVariable[]
}

export interface TurnSnapshot extends KeepaliveTurnSnapshot {
  readonly provider: string
  readonly model: string
  /** Local diagnostic representation of system, tools, and messages in that order. */
  readonly prefixText: string
  readonly byteLength: number
  readonly parts: readonly SnapshotPart[]
  readonly providerHitRate: number | null
}

export type XRaySegmentStatus = 'cached' | 'mutated' | 'invalidated-downstream' | 'dynamic-tail' | 'new-tail'

export interface XRaySegment extends AttributionSpan {
  readonly status: XRaySegmentStatus
  readonly estimatedTokens: number
}

export type BlameRecommendation = 'fix-variable-or-plugin' | 'review-dynamic-section' | 'inspect-source'

export interface PrefixCulprit {
  readonly attribution: Attribution
  readonly previousAttribution?: Attribution
  readonly recommendation: BlameRecommendation
  readonly volatileVariables: readonly string[]
}

export interface DiffTurnOptions {
  /** Optional route price for estimating the cost of invalidated local tokens. */
  readonly pricing?: TokenPricing
  readonly bytesPerToken?: number
}

export interface BlameReport {
  readonly sessionId: string
  readonly previousGeneration: number
  readonly generation: number
  readonly sameRoute: boolean
  readonly previousBytes: number
  readonly nextBytes: number
  readonly matchingPrefixBytes: number
  readonly firstDifferenceByte: number | null
  /** Fraction of the next local snapshot covered by the identical byte prefix. */
  readonly localPrefixMatchRatio: number
  readonly providerHitRate: number | null
  readonly culprit: PrefixCulprit | null
  readonly wastedBytes: number
  readonly estimatedWastedTokens: number
  readonly estimatedWastedUsd: number | null
  readonly segments: readonly XRaySegment[]
  readonly contributors: readonly Attribution[]
}

// Keepalive scheduling and economics

export interface KeepaliveConfig {
  readonly minCachedTokens: number
  readonly maxConsecutiveKeepalives: number
  readonly maxConcurrentSessions: number
  readonly maxSpendRatio: number
  readonly keepaliveLeadMs: number
  readonly opaqueProbeIntervalMs: number
  readonly circuitFailureThreshold: number
  readonly circuitCooldownMs: number
}

export interface KeepaliveEconomicsOptions extends Partial<KeepaliveConfig> {
  readonly uncachedTokens?: number
  /** Spend already incurred or reserved for this generation. */
  readonly priorSpendUsd?: number
}

export type KeepaliveEconomicsReason = 'allowed' | 'invalid-input' | 'unverified-pricing'
  | 'no-cache-discount' | 'unknown-probe-overhead' | 'consecutive-limit' | 'spend-limit'

export interface KeepaliveEconomics {
  readonly allowed: boolean
  readonly reason: KeepaliveEconomicsReason
  readonly cacheRebuildCostUsd: number | null
  readonly nextProbeCostUsd: number | null
  readonly projectedSpendUsd: number | null
  readonly spendLimitUsd: number | null
}

export interface FocusLease {
  readonly focused: boolean
  readonly visible: boolean
  /** The lease is valid at this timestamp and expires immediately afterward. */
  readonly expiresAtMs: number
}

export interface OvertimeLock {
  readonly enabled: boolean
  readonly expiresAtMs?: number
}

export type KeepaliveCircuitStatus = 'closed' | 'open' | 'half-open'
export type SessionBlockReason = 'no-snapshot' | 'generating' | 'stale-snapshot' | 'in-flight'
  | 'insufficient-cache' | 'auto-disabled' | 'focus-required' | 'unknown-ttl' | 'cache-expired'
  | 'not-due' | 'circuit-open' | 'concurrency-limit' | Exclude<KeepaliveEconomicsReason, 'allowed'>

export interface SessionCountdown {
  readonly dueAtMs: number | null
  readonly expiresAtMs: number | null
  readonly remainingMs: number | null
}

export interface ManualProbeEvaluation {
  readonly eligible: boolean
  readonly reason: SessionBlockReason | 'allowed'
  readonly economics: KeepaliveEconomics | null
}

export interface SessionEvaluation extends SessionCountdown {
  readonly sessionId: string
  readonly generation: number | null
  readonly eligible: boolean
  readonly reason: SessionBlockReason | null
  readonly focused: boolean
  readonly overtimeLocked: boolean
  readonly cachedTokens: number | null
  readonly consecutiveCount: number
  readonly circuitStatus: KeepaliveCircuitStatus
  readonly economics: KeepaliveEconomics | null
}

/** Reservation returned by `beginProbe` and passed back at probe completion. */
export interface ProbeTicket {
  readonly id: number
  readonly sessionId: string
  readonly generation: number
  readonly startedAtMs: number
}

export interface ProbeResult {
  readonly status: 'success' | 'error' | 'aborted'
  readonly usage?: TokenUsage
}

export interface KeepaliveState {
  readonly version: 1
  readonly config: KeepaliveConfig
  readonly locks: readonly { readonly sessionId: string; readonly lock: OvertimeLock }[]
}

// Ledger

export interface LedgerUsageInput {
  readonly sessionId: string
  readonly usage?: TokenUsage
  readonly profile?: ProviderProfile
}

export interface LedgerProbeInput extends LedgerUsageInput {
  /** Settled cost if the host has it independently of token usage. */
  readonly billedSpendUsd?: number
}

export interface LedgerUsageTotals {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number | null
  readonly cacheWriteTokens: number | null
}

export interface LedgerSummary {
  readonly turns: number
  readonly probes: number
  readonly unreportedTurns: number
  readonly unreportedWriteTurns: number
  readonly unpricedTurns: number
  readonly unpricedProbes: number
  readonly turnUsage: LedgerUsageTotals
  readonly probeUsage: LedgerUsageTotals
  /** Token-weighted rate over turns that reported cache reads. */
  readonly observedHitRate: number | null
  readonly latestTurnHitRate: number | null
  readonly readDiscountUsd: number
  readonly writePremiumUsd: number
  readonly keepaliveSpendUsd: number
  readonly accountedNetSavingsUsd: number
  /** Null when required usage or pricing was unavailable. */
  readonly netSavingsUsd: number | null
}

export type HealthGrade = 'A' | 'B' | 'C' | 'D' | 'F'

export interface ContributorHealth {
  readonly attribution: Attribution
  readonly comparedTurns: number
  readonly invalidations: number
  readonly wastedBytes: number
  readonly estimatedWastedTokens: number
  readonly estimatedWastedUsd: number | null
  readonly grade: HealthGrade
}

/** Serializable totals plus the counts needed to continue a weighted hit-rate calculation. */
export interface LedgerTotalsState extends Omit<LedgerSummary,
  'observedHitRate' | 'accountedNetSavingsUsd' | 'netSavingsUsd'> {
  readonly reportedInputTokens: number
  readonly incompleteSavingsTurns: number
}

export interface LedgerState {
  readonly version: 1
  readonly global: LedgerTotalsState
  readonly sessions: readonly { readonly sessionId: string; readonly totals: LedgerTotalsState }[]
  readonly contributors: readonly Omit<ContributorHealth, 'grade'>[]
}
