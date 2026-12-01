import type {
  BlameReport,
  CompiledSection,
  ContributorHealth,
  ExplicitBreakpoint,
  KeepaliveConfig,
  LedgerSummary,
  OvertimeLock,
  PromptMode,
  ProviderProfile,
  ProviderProfileOverride,
  SessionEvaluation,
  ToolSchemaDrift,
} from '@dsh-cacheline/core'

export interface SessionCachelineView {
  readonly sessionId: string
  readonly provider: string | null
  readonly model: string | null
  readonly profile: ProviderProfile | null
  readonly latestGeneration: number | null
  readonly isGenerating: boolean
  readonly evaluation: SessionEvaluation
  readonly overtimeLock: OvertimeLock | null
  readonly ledger: LedgerSummary
  readonly latestBlame: BlameReport | null
  readonly latestToolDrift: ToolSchemaDrift | null
  readonly latestSections: readonly CompiledSection[]
  readonly latestBreakpoints: readonly ExplicitBreakpoint[]
  readonly lastProbeError: string | null
  readonly lastProbeAtMs: number | null
}

export interface CachelinePolicyView {
  readonly mode: PromptMode
  readonly preserveSuffixPrecedence: boolean
  readonly approvedDynamicSections: readonly string[]
  readonly providerOverrides: readonly ProviderProfileOverride[]
  readonly keepaliveConfig: KeepaliveConfig
}

export interface CachelineStateSnapshot {
  readonly version: 1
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
}

export type CachelineActionPayload =
  | { readonly type: 'set-overtime-lock'; readonly sessionId: string; readonly enabled: boolean; readonly expiresAtMs?: number }
  | { readonly type: 'set-mode'; readonly mode: PromptMode }
  | { readonly type: 'set-preserve-suffix'; readonly preserveSuffixPrecedence: boolean }
  | { readonly type: 'approve-dynamic-section'; readonly sectionName: string }
  | { readonly type: 'revoke-dynamic-section'; readonly sectionName: string }
  | { readonly type: 'update-keepalive-config'; readonly patch: Partial<KeepaliveConfig> }
  | { readonly type: 'set-provider-overrides'; readonly overrides: readonly ProviderProfileOverride[] }
  | { readonly type: 'reset-circuit'; readonly sessionId: string }
  | { readonly type: 'trigger-keepalive'; readonly sessionId: string }
  | { readonly type: 'reset-ledger'; readonly sessionId?: string }

export interface CachelineActionResponse {
  readonly ok: boolean
  readonly message?: string
  readonly error?: string
  readonly state: CachelineStateSnapshot
}
