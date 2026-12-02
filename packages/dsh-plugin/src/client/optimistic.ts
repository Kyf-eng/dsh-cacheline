import type { DynamicSectionApproval } from '@dsh-cacheline/core'
import type {
  CachelineActionPayload,
  CachelinePolicyView,
  CachelineStateSnapshot,
  SessionCachelineView,
} from '../shared/protocol.js'

export type LinkStatus = 'connecting' | 'live' | 'reconnecting' | 'incompatible' | 'disposed'

export type ActionKey = string

export interface PendingAction {
  readonly key: ActionKey
  readonly payload: CachelineActionPayload
  readonly startedAtMs: number
}

export interface ActionError {
  readonly message: string
  readonly atMs: number
}

/**
 * Connection status only. A new object is created only when one of these fields changes, so
 * components selecting `link` do not re-render on every snapshot.
 */
export interface CachelineLinkState {
  readonly status: LinkStatus
  readonly attempt: number
  readonly lastError: string | null
  /** Whether any valid snapshot has been admitted since the store was created. */
  readonly everConnected: boolean
}

export interface CachelineClientState {
  readonly link: CachelineLinkState
  /** Last snapshot confirmed by the host. */
  readonly server: CachelineStateSnapshot | null
  /** `server` with pending optimistic actions overlaid. */
  readonly view: CachelineStateSnapshot | null
  readonly serverNowOffsetMs: number
  /** Monotonic client time of the last admitted snapshot. */
  readonly lastEventAtMs: number | null
  readonly pending: readonly PendingAction[]
  readonly actionErrors: Readonly<Record<ActionKey, ActionError>>
}

type SetOvertimeLockAction = Extract<CachelineActionPayload, { readonly type: 'set-overtime-lock' }>
type ApproveAction = Extract<CachelineActionPayload, { readonly type: 'approve-dynamic-section' }>
type RevokeAction = Extract<CachelineActionPayload, { readonly type: 'revoke-dynamic-section' }>

/**
 * Key used to dedupe in-flight actions and attribute errors. Approve/revoke of the same
 * section+contributor share a key so the latest intent supersedes the earlier one.
 */
export function actionKeyOf(action: CachelineActionPayload): ActionKey {
  switch (action.type) {
    case 'approve-dynamic-section':
    case 'revoke-dynamic-section':
      return `dynamic-section:${action.sectionName}:${action.sourcePlugin ?? ''}`
    case 'undo-approval':
      return `undo-approval:${action.undoToken}`
    case 'set-overtime-lock':
    case 'reset-circuit':
    case 'trigger-keepalive':
      return `${action.type}:${action.sessionId}`
    case 'reset-ledger':
      return `reset-ledger:${action.sessionId ?? 'global'}`
    default:
      return action.type
  }
}

/**
 * Overlays pending actions on the server snapshot. Never mutates `server`; returns
 * the same reference when nothing applies so consumers can bail out on identity.
 */
export function applyOptimisticActions(
  server: CachelineStateSnapshot | null,
  pending: readonly PendingAction[],
): CachelineStateSnapshot | null {
  if (server === null || pending.length === 0) return server
  let view = server
  for (const { payload } of pending) view = applyAction(view, payload)
  return view
}

function applyAction(state: CachelineStateSnapshot, action: CachelineActionPayload): CachelineStateSnapshot {
  switch (action.type) {
    case 'set-mode':
      return state.policy.mode === action.mode ? state : withPolicy(state, { mode: action.mode })
    case 'set-preserve-suffix':
      return state.policy.preserveSuffixPrecedence === action.preserveSuffixPrecedence
        ? state
        : withPolicy(state, { preserveSuffixPrecedence: action.preserveSuffixPrecedence })
    case 'approve-dynamic-section':
      return applyApproval(state, action)
    case 'revoke-dynamic-section':
      return applyRevoke(state, action)
    case 'set-overtime-lock':
      return applyOvertimeLock(state, action)
    default:
      return state
  }
}

function withPolicy(state: CachelineStateSnapshot, patch: Partial<CachelinePolicyView>): CachelineStateSnapshot {
  return { ...state, policy: { ...state.policy, ...patch } }
}

const sameContributor = (rule: DynamicSectionApproval, sectionName: string, sourcePlugin: string | null): boolean =>
  rule.sectionName === sectionName && (rule.sourcePlugin ?? null) === sourcePlugin

function rulesPatch(rules: readonly DynamicSectionApproval[]): Pick<CachelinePolicyView, 'approvedSectionRules' | 'approvedDynamicSections'> {
  return {
    approvedSectionRules: rules,
    approvedDynamicSections: [...new Set(rules.map((rule) => rule.sectionName))].sort(),
  }
}

/** Mirrors the host's atomic approval: the reviewed rule and the optional mode switch land together. */
function applyApproval(state: CachelineStateSnapshot, action: ApproveAction): CachelineStateSnapshot {
  const sourcePlugin = action.sourcePlugin ?? null
  const rule: DynamicSectionApproval = {
    sectionName: action.sectionName,
    sourcePlugin,
    approvedRiskLevel: action.reviewedRiskLevel ?? 'low',
    approvedRiskReasons: [...new Set(action.reviewedRiskReasons ?? [])].sort(),
  }
  const rules = state.policy.approvedSectionRules
  const index = rules.findIndex((existing) => sameContributor(existing, action.sectionName, sourcePlugin))
  const nextRules = index < 0 ? [...rules, rule] : rules.map((existing, i) => (i === index ? rule : existing))
  const mode = action.switchModeTo ?? state.policy.mode
  return withPolicy(state, { ...rulesPatch(nextRules), mode })
}

function applyRevoke(state: CachelineStateSnapshot, action: RevokeAction): CachelineStateSnapshot {
  const rules = state.policy.approvedSectionRules
  const remaining = rules.filter((rule) => rule.sectionName !== action.sectionName
    || (action.sourcePlugin !== undefined && (rule.sourcePlugin ?? null) !== (action.sourcePlugin ?? null)))
  return remaining.length === rules.length ? state : withPolicy(state, rulesPatch(remaining))
}

function applyOvertimeLock(state: CachelineStateSnapshot, action: SetOvertimeLockAction): CachelineStateSnapshot {
  let changed = false
  const sessions = state.sessions.map((session) => {
    if (session.sessionId !== action.sessionId) return session
    const next = withOvertimeLock(session, action)
    if (next !== session) changed = true
    return next
  })
  return changed ? { ...state, sessions } : state
}

function withOvertimeLock(session: SessionCachelineView, action: SetOvertimeLockAction): SessionCachelineView {
  // Enabling installs the requested lock record so the UI reflects it immediately; the
  // host replaces it with the authoritative record on the next snapshot. Disabling clears it.
  const { enabled } = action
  const overtimeLock: SessionCachelineView['overtimeLock'] = !enabled
    ? null
    : action.expiresAtMs === undefined
      ? { enabled: true }
      : { enabled: true, expiresAtMs: action.expiresAtMs }
  const current = session.overtimeLock
  const lockUnchanged =
    overtimeLock === null
      ? current === null
      : current !== null && current.enabled && current.expiresAtMs === overtimeLock.expiresAtMs
  if (session.evaluation.overtimeLocked === enabled && lockUnchanged) return session
  return {
    ...session,
    overtimeLock,
    evaluation: { ...session.evaluation, overtimeLocked: enabled },
  }
}
