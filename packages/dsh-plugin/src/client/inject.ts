import type { DynamicSectionApproval, KeepaliveConfig, PromptMode, ProviderProfileOverride } from '@dsh-cacheline/core'
import type { PropsLocale, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { CachelineActionPayload, SessionSectionView } from '../shared/protocol.js'
import type { ActionKey, CachelineClientState } from './optimistic.js'
import type { ServerClock } from './store-clock.js'
import type { CachelineStore, DispatchResult } from './store.js'
import type {
  CachelineUiState,
  CachelineUiStore,
  HealthKindFilter,
  HealthSortField,
  KeepaliveSettingsDraft,
  LedgerScope,
  OverridesDraft,
  XRayTabId,
} from './ui-store.js'

/** What a ledger reset clears, captured when the confirmation opens. */
export type LedgerResetTarget =
  | { readonly scope: 'session'; readonly sessionId: string }
  | { readonly scope: 'all'; readonly sessionId: null }

/** Closures handed to React through the inject face. Components never see Cordis `ctx`. */
export interface CachelineSessionActions {
  readonly sessionId: string
  /** Same actions, bound to another session (the drawer's session switcher). */
  forSession(sessionId: string): CachelineSessionActions
  openWorkbench(): void
  /** `durationMs` of `null`/omitted keeps the lock until it is turned off. */
  setOvertimeLock(enabled: boolean, durationMs?: number | null): Promise<DispatchResult>
  setMode(mode: PromptMode): Promise<DispatchResult>
  setPreserveSuffix(preserveSuffixPrecedence: boolean): Promise<DispatchResult>
  /**
   * One atomic `approve-dynamic-section` bound to the reviewed contributor and risk (and, with
   * `switchMode`, the switch to `with-approved-overrides`). Stores the returned undo token.
   */
  approveSection(section: SessionSectionView, options?: { readonly switchMode?: boolean }): Promise<DispatchResult>
  /** Undoes the last approval of this session with its host undo token. */
  undoApproval(): Promise<DispatchResult>
  dismissApproval(): void
  dismissApprovalNotice(): void
  revokeRule(rule: DynamicSectionApproval): Promise<DispatchResult>
  updateKeepaliveConfig(patch: Partial<KeepaliveConfig>, expectedPolicyRevision: number): Promise<DispatchResult>
  setProviderOverrides(overrides: readonly ProviderProfileOverride[], expectedPolicyRevision: number): Promise<DispatchResult>
  resetCircuit(): Promise<DispatchResult>
  triggerKeepalive(): Promise<DispatchResult>
  resetLedger(target: LedgerResetTarget): Promise<DispatchResult>
  clearActionError(key: ActionKey): void
  reconnect(): void
  setTab(tab: XRayTabId): void
  selectSession(sessionId: string | null): void
  setHovered(generation: number, segmentIndex: number | null): void
  setPinned(generation: number, segmentIndex: number | null): void
  setLedgerScope(scope: LedgerScope): void
  setHealthSort(field: HealthSortField): void
  setHealthKindFilter(filter: HealthKindFilter): void
  setHealthHideA(hide: boolean): void
  setSettingsOpen(open: boolean): void
  setKeepaliveDraft(draft: KeepaliveSettingsDraft | null): void
  setOverridesDraft(draft: OverridesDraft | null): void
}

/** Raw observables; DSH's SlotRenderer turns each `hooks.foo` into a `useFoo(selector, eq)` prop. */
export interface CachelineHookSources {
  readonly cacheline: CachelineStore
  readonly clock: ServerClock
  readonly ui: CachelineUiStore
}

// A type alias (not an interface) so it stays assignable to `Record<string, unknown>`.
export type CachelineInjectFace = {
  readonly hooks: CachelineHookSources
  readonly actions: CachelineSessionActions
}

export interface CachelineBoundHooks {
  readonly useCacheline: SnapshotSelectorHook<CachelineClientState>
  readonly useClock: SnapshotSelectorHook<number>
  readonly useUi: SnapshotSelectorHook<CachelineUiState>
}

export interface CachelineSlotProps extends CachelineBoundHooks, PropsLocale {
  readonly sessionId?: string
  readonly actions: CachelineSessionActions
}

export type StatusPillProps = CachelineSlotProps
export type XRayDrawerProps = CachelineSlotProps
export type DrawerTitleProps = CachelineSlotProps

export function bindSessionActions(
  store: CachelineStore,
  uiStore: CachelineUiStore,
  sessionId: string,
  openWorkbench: () => void,
): CachelineSessionActions {
  const bound = new Map<string, CachelineSessionActions>()
  const dispatch = (action: CachelineActionPayload): Promise<DispatchResult> => store.dispatch(action)

  const create = (target: string): CachelineSessionActions => {
    const actions: CachelineSessionActions = {
      sessionId: target,
      forSession(other) {
        if (other === target) return actions
        let existing = bound.get(other)
        if (existing === undefined) {
          existing = create(other)
          bound.set(other, existing)
        }
        return existing
      },
      openWorkbench,
      setOvertimeLock(enabled, durationMs) {
        if (!enabled) return dispatch({ type: 'set-overtime-lock', sessionId: target, enabled: false })
        if (durationMs === undefined || durationMs === null) {
          return dispatch({ type: 'set-overtime-lock', sessionId: target, enabled: true })
        }
        const expiresAtMs = Math.round(store.clock.rawNow() + Math.max(0, durationMs))
        return dispatch({ type: 'set-overtime-lock', sessionId: target, enabled: true, expiresAtMs })
      },
      setMode: (mode) => dispatch({ type: 'set-mode', mode }),
      setPreserveSuffix: (preserveSuffixPrecedence) => dispatch({ type: 'set-preserve-suffix', preserveSuffixPrecedence }),
      async approveSection(section, options) {
        const sourcePlugin = section.sourcePlugin ?? null
        const result = await dispatch({
          type: 'approve-dynamic-section',
          sectionName: section.name,
          sessionId: target,
          sourcePlugin,
          reviewedRiskLevel: section.risk.level,
          reviewedRiskReasons: section.risk.reasons.map((reason) => reason.code),
          ...(options?.switchMode ? { switchModeTo: 'with-approved-overrides' as const } : {}),
        })
        if (result.ok && result.undoToken !== undefined) {
          const appliedInMode = store.getSnapshot().server?.policy.mode
            ?? (options?.switchMode ? 'with-approved-overrides' : 'safe-context-only')
          uiStore.setApprovalNotice(null)
          uiStore.setLastApproval({
            sessionId: target,
            hostInstanceId: store.getHostInstanceId(),
            sectionName: section.name,
            sourcePlugin,
            undoToken: result.undoToken,
            appliedInMode,
          })
        }
        return result
      },
      async undoApproval() {
        const last = uiStore.getSnapshot().lastApproval
        if (last === null || last.sessionId !== target) return { ok: true }
        const result = await dispatch({ type: 'undo-approval', undoToken: last.undoToken })
        if (result.superseded) return result
        // Drop the token once used or rejected by the host; a network failure keeps it retryable.
        const spent = result.ok || /no longer valid/i.test(result.error ?? '')
        if (spent && uiStore.getSnapshot().lastApproval === last) uiStore.setLastApproval(null)
        if (result.ok && result.message !== undefined) uiStore.setApprovalNotice({ sessionId: target, message: result.message })
        return result
      },
      dismissApproval: () => uiStore.setLastApproval(null),
      dismissApprovalNotice: () => uiStore.setApprovalNotice(null),
      revokeRule(rule) {
        const last = uiStore.getSnapshot().lastApproval
        if (last?.sectionName === rule.sectionName && last.sourcePlugin === (rule.sourcePlugin ?? null)) uiStore.setLastApproval(null)
        return dispatch({ type: 'revoke-dynamic-section', sectionName: rule.sectionName, sourcePlugin: rule.sourcePlugin ?? null })
      },
      updateKeepaliveConfig: (patch, expectedPolicyRevision) =>
        dispatch({ type: 'update-keepalive-config', patch, expectedPolicyRevision }),
      setProviderOverrides: (overrides, expectedPolicyRevision) =>
        dispatch({ type: 'set-provider-overrides', overrides, expectedPolicyRevision }),
      resetCircuit: () => dispatch({ type: 'reset-circuit', sessionId: target }),
      triggerKeepalive: () => dispatch({ type: 'trigger-keepalive', sessionId: target }),
      resetLedger: (resetTarget) => dispatch(resetTarget.scope === 'all'
        ? { type: 'reset-ledger' }
        : { type: 'reset-ledger', sessionId: resetTarget.sessionId }),
      clearActionError: (key) => store.clearActionError(key),
      reconnect: () => store.resync('manual'),
      setTab: (tab) => uiStore.setTab(tab),
      selectSession: (id) => uiStore.setSelectedSessionId(id),
      setHovered: (generation, index) => uiStore.setHovered(target, generation, index),
      setPinned: (generation, index) => uiStore.setPinned(target, generation, index),
      setLedgerScope: (scope) => uiStore.setLedgerScope(scope),
      setHealthSort: (field) => uiStore.setHealthSort(field),
      setHealthKindFilter: (filter) => uiStore.setHealthKindFilter(filter),
      setHealthHideA: (hide) => uiStore.setHealthHideA(hide),
      setSettingsOpen: (open) => uiStore.setSettingsOpen(open),
      setKeepaliveDraft: (draft) => uiStore.setKeepaliveDraft(draft),
      setOverridesDraft: (draft) => uiStore.setOverridesDraft(draft),
    }
    return actions
  }

  const root = create(sessionId)
  bound.set(sessionId, root)
  return root
}

export interface CachelineInjectFactory {
  /** Stable face per session id, so SlotRenderer binds each hook once. */
  (sessionId: string): CachelineInjectFace
  dispose(): void
}

export function createInjectFactory(
  store: CachelineStore,
  uiStore: CachelineUiStore,
  openWorkbench: () => void,
): CachelineInjectFactory {
  const hooks: CachelineHookSources = { cacheline: store, clock: store.clock, ui: uiStore }
  const faces = new Map<string, CachelineInjectFace>()
  const factory = ((sessionId: string): CachelineInjectFace => {
    let face = faces.get(sessionId)
    if (face === undefined) {
      face = { hooks, actions: bindSessionActions(store, uiStore, sessionId, openWorkbench) }
      faces.set(sessionId, face)
    }
    return face
  }) as CachelineInjectFactory
  factory.dispose = () => faces.clear()
  return factory
}
