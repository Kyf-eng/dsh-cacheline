import type { DynamicSectionApproval, KeepaliveConfig, PromptMode, ProviderProfileOverride } from '@dsh-cacheline/core'
import type { PropsLocale, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { CachelineActionPayload, SessionSectionView } from '../shared/protocol.js'
import type { ActionKey, CachelineClientState } from './optimistic.js'
import { findSession, LOCK_PRESETS, presetOfDuration, type LockPreset } from './selectors.js'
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
  /**
   * `durationMs` of `null`/omitted keeps the lock until it is turned off; a finite one is sent as is,
   * so the host computes the deadline on its own clock. Once acknowledged, a preset duration is
   * remembered with the host's exact deadline, so the drawer can show which preset is running.
   */
  setOvertimeLock(enabled: boolean, durationMs?: number | null): Promise<DispatchResult>
  /** Always enables (or re-arms from now) the lock for the preset's duration. */
  setLockPreset(preset: LockPreset): Promise<DispatchResult>
  /** An acknowledged active mode is also remembered as the mode the compile switch returns to. */
  setMode(mode: PromptMode): Promise<DispatchResult>
  /** Off remembers the host's active mode and switches to `observe-only`; on restores the remembered mode. */
  setCompileEnabled(on: boolean): Promise<DispatchResult>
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
  /** Clears a matching undo token only once the host acknowledged the revoke. */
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
  openSettings(ownerId: string): void
  /** No-op unless `ownerId` owns the open dialog. */
  closeSettings(ownerId: string): void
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
  // Remembered preferences follow acknowledged results only; a rejected or superseded intent is dropped.
  const acked = (result: DispatchResult): boolean => result.ok && !result.superseded
  const serverMode = (): PromptMode | undefined => store.getSnapshot().server?.policy.mode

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
      async setOvertimeLock(enabled, durationMs) {
        const preset = enabled ? presetOfDuration(durationMs) : null
        // A duration, never a client-clock deadline: clock skew cannot buy the wrong amount of time.
        const result = await dispatch(enabled && typeof durationMs === 'number' && Number.isFinite(durationMs)
          ? { type: 'set-overtime-lock', sessionId: target, enabled, durationMs: Math.round(Math.max(0, durationMs)) }
          : { type: 'set-overtime-lock', sessionId: target, enabled })
        if (acked(result)) {
          // The memo matches the host's authoritative deadline by equality.
          const deadline = findSession(store.getSnapshot().server, target)?.overtimeLock?.expiresAtMs
          uiStore.rememberLock(target, preset === null ? null : { preset, expiresAtMs: preset === 'inf' ? null : deadline ?? null })
        }
        return result
      },
      setLockPreset: (preset) => actions.setOvertimeLock(true, LOCK_PRESETS[preset]),
      async setMode(mode) {
        const result = await dispatch({ type: 'set-mode', mode })
        if (mode !== 'observe-only' && acked(result)) uiStore.setLastActiveMode(mode)
        return result
      },
      async setCompileEnabled(on) {
        const current = store.getSnapshot().view?.policy.mode
        // Until "off" is acknowledged, the host's own active mode is still the one to return to.
        const host = serverMode()
        const hostActive = host !== undefined && host !== 'observe-only' ? host : null
        if (on) return current !== undefined && current !== 'observe-only' ? { ok: true } : actions.setMode(hostActive ?? uiStore.getSnapshot().lastActiveMode)
        const result = await dispatch({ type: 'set-mode', mode: 'observe-only' })
        if (hostActive !== null && acked(result)) uiStore.setLastActiveMode(hostActive)
        return result
      },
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
        if (acked(result) && options?.switchMode) uiStore.setLastActiveMode('with-approved-overrides')
        if (acked(result) && result.undoToken !== undefined) {
          const appliedInMode = serverMode() ?? (options?.switchMode ? 'with-approved-overrides' : 'safe-context-only')
          uiStore.setApprovalNotice(null)
          uiStore.setLastApproval({
            sessionId: target,
            hostInstanceId: store.getHostInstanceId(),
            sectionName: section.name,
            sourcePlugin,
            undoToken: result.undoToken,
            appliedInMode,
            approvedRiskLevel: section.risk.level,
            approvedRiskReasons: [...new Set(section.risk.reasons.map((reason) => reason.code))].sort(),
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
      async revokeRule(rule) {
        const result = await dispatch({ type: 'revoke-dynamic-section', sectionName: rule.sectionName, sourcePlugin: rule.sourcePlugin ?? null })
        const last = uiStore.getSnapshot().lastApproval
        if (acked(result) && last?.sectionName === rule.sectionName && last.sourcePlugin === (rule.sourcePlugin ?? null)) {
          uiStore.setLastApproval(null)
        }
        return result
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
      setTab: uiStore.setTab,
      selectSession: uiStore.setSelectedSessionId,
      setHovered: (generation, index) => uiStore.setHovered(target, store.getHostInstanceId(), generation, index),
      setPinned: (generation, index) => uiStore.setPinned(target, store.getHostInstanceId(), generation, index),
      setLedgerScope: uiStore.setLedgerScope,
      setHealthSort: uiStore.setHealthSort,
      setHealthKindFilter: uiStore.setHealthKindFilter,
      setHealthHideA: uiStore.setHealthHideA,
      openSettings: uiStore.openSettings,
      closeSettings: uiStore.closeSettings,
      setKeepaliveDraft: uiStore.setKeepaliveDraft,
      setOverridesDraft: uiStore.setOverridesDraft,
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
