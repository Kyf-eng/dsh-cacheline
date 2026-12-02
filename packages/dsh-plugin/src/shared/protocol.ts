import type {
  BlameReport,
  ByteSpan,
  ContributorHealth,
  DynamicSectionApproval,
  ExplicitBreakpoint,
  KeepaliveConfig,
  LedgerSummary,
  ManualProbeEvaluation,
  OvertimeLock,
  PromptMode,
  PromptZone,
  ProviderProfile,
  ProviderProfileOverride,
  SectionRisk,
  SectionRiskLevel,
  SectionRiskReasonCode,
  SectionVolatility,
  SessionEvaluation,
  TokenUsage,
  ToolSchemaDrift,
} from '@dsh-cacheline/core'

export interface SessionSectionVariableView extends ByteSpan {
  readonly name: string
}

export interface SessionSectionView extends ByteSpan {
  readonly name: string
  readonly originalIndex: number
  readonly zone: PromptZone
  readonly risk: SectionRisk
  readonly volatility?: SectionVolatility
  readonly reorderSafe?: boolean
  readonly complete?: boolean
  readonly sourcePlugin?: string
  readonly variables: readonly SessionSectionVariableView[]
}

export interface SessionProbeLogEntry {
  readonly atMs: number
  readonly trigger: 'auto' | 'manual'
  readonly status: 'success' | 'error' | 'aborted'
  readonly cacheReadTokens: number | null
  readonly costUsd: number | null
  readonly error: string | null
}

export interface SessionCachelineView {
  readonly sessionId: string
  readonly provider: string | null
  readonly model: string | null
  readonly profile: ProviderProfile | null
  readonly latestGeneration: number | null
  readonly isGenerating: boolean
  readonly evaluation: SessionEvaluation
  readonly manualProbe: ManualProbeEvaluation
  readonly overtimeLock: OvertimeLock | null
  readonly ledger: LedgerSummary
  readonly latestBlame: BlameReport | null
  readonly latestToolDrift: ToolSchemaDrift | null
  readonly latestSections: readonly SessionSectionView[]
  readonly latestBreakpoints: readonly ExplicitBreakpoint[]
  readonly lastProbeError: string | null
  readonly lastProbeAtMs: number | null
  /** Up to eight in-memory probe results, most recently settled first. */
  readonly recentProbes: readonly SessionProbeLogEntry[]
  readonly lastTurnAtMs: number | null
  readonly latestUsage: TokenUsage | null
}

export interface CachelinePolicyView {
  readonly mode: PromptMode
  readonly preserveSuffixPrecedence: boolean
  readonly approvedDynamicSections: readonly string[]
  readonly approvedSectionRules: readonly DynamicSectionApproval[]
  readonly providerOverrides: readonly ProviderProfileOverride[]
  readonly keepaliveConfig: KeepaliveConfig
}

export interface CachelineStateSnapshot {
  readonly version: 1
  readonly hostInstanceId: string
  readonly revision: number
  readonly policyRevision: number
  readonly generatedAtMs: number
  readonly policy: CachelinePolicyView
  readonly globalLedger: LedgerSummary
  readonly healthBoard: readonly ContributorHealth[]
  readonly sessions: readonly SessionCachelineView[]
  readonly focusedSessionId: string | null
}

export interface FocusHeartbeatPayload {
  readonly sessionId: string | null
  readonly focused: boolean
  readonly visible: boolean
  /** Optional client-requested lease duration in ms (clamped by host). */
  readonly leaseTtlMs?: number
  /** Per-tab lease owner identifier to prevent stale tabs clobbering active leases. */
  readonly ownerId?: string
  /** Monotonic claim/release sequence number per ownerId. */
  readonly generation?: number
}

export interface FocusHeartbeatResponse {
  readonly ok: boolean
  readonly focusedSessionId: string | null
  readonly expiresAtMs: number | null
  readonly revision: number
}

/** The range of millisecond timestamps representable by a JavaScript Date. */
export function isRenderableTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15
}

export type CachelineActionPayload =
  | {
      readonly type: 'set-overtime-lock'
      readonly sessionId: string
      readonly enabled: boolean
      /** The host computes the deadline from this duration at commit. */
      readonly durationMs?: number
      readonly expiresAtMs?: number
    }
  | { readonly type: 'set-mode'; readonly mode: PromptMode }
  | { readonly type: 'set-preserve-suffix'; readonly preserveSuffixPrecedence: boolean }
  | {
      readonly type: 'approve-dynamic-section'
      readonly sectionName: string
      readonly sessionId?: string
      readonly sourcePlugin?: string | null
      readonly reviewedRiskLevel?: SectionRiskLevel
      readonly reviewedRiskReasons?: readonly SectionRiskReasonCode[]
      readonly switchModeTo?: 'with-approved-overrides'
    }
  | { readonly type: 'revoke-dynamic-section'; readonly sectionName: string; readonly sourcePlugin?: string | null }
  | { readonly type: 'undo-approval'; readonly undoToken: string }
  | { readonly type: 'update-keepalive-config'; readonly patch: Partial<KeepaliveConfig>; readonly expectedPolicyRevision?: number }
  | { readonly type: 'set-provider-overrides'; readonly overrides: readonly ProviderProfileOverride[]; readonly expectedPolicyRevision?: number }
  | { readonly type: 'reset-circuit'; readonly sessionId: string }
  | { readonly type: 'trigger-keepalive'; readonly sessionId: string }
  | { readonly type: 'reset-ledger'; readonly sessionId?: string }

export interface CachelineActionResponse {
  readonly ok: boolean
  readonly message?: string
  readonly undoToken?: string
  readonly error?: string
  readonly state: CachelineStateSnapshot
}
