import type { PromptMode, ProviderProfileOverride, SectionRiskLevel, SectionRiskReasonCode } from '@dsh-cacheline/core'
import type { KeepaliveConfigKey, KeepaliveDraft, LockPreset, ProviderOverrideDraft } from './selectors.js'

export type XRayTabId = 'xray' | 'keepalive' | 'health'

export type LedgerScope = 'session' | 'global'

/** `score` ascending lists the worst entries first. */
export type HealthSortField = 'score' | 'invalidations' | 'invalidationRate' | 'wastedTokens'

export type HealthKindFilter = 'all' | 'section' | 'tool' | 'message'

/** A prompt mode that compiles (the compile switch is on). */
export type ActiveMode = Exclude<PromptMode, 'observe-only'>

/** The Overtime Lock preset this client set, with the exact deadline the host acknowledged. */
export interface LockMemo {
  readonly preset: LockPreset
  readonly expiresAtMs: number | null
}

/** The last atomic approval, scoped to the session and host instance that issued its undo token. */
export interface LastApprovalInfo {
  readonly sessionId: string
  readonly hostInstanceId: string | null
  readonly sectionName: string
  readonly sourcePlugin: string | null
  readonly undoToken: string
  /** Prompt mode right after the approval landed (the host may also have switched it). */
  readonly appliedInMode: PromptMode
  /** Risk the approved rule recorded; a live rule with another risk was replaced, spending the token. */
  readonly approvedRiskLevel?: SectionRiskLevel
  readonly approvedRiskReasons?: readonly SectionRiskReasonCode[]
}

/** Host message returned by `undo-approval`, e.g. "Override mode remains active for other approvals." */
export interface ApprovalNotice {
  readonly sessionId: string
  readonly message: string
}

/** Row indices are only meaningful within one host instance and generation of the session. */
export interface SectionSelection {
  readonly hostInstanceId: string | null
  readonly generation: number
  readonly hoveredIndex: number | null
  readonly pinnedIndex: number | null
}

/**
 * Unsaved keepalive settings. Only `dirty` keys are owned by the draft; untouched fields keep
 * following the live policy. Lives here so closing the settings dialog or switching tabs keeps it.
 */
export interface KeepaliveSettingsDraft {
  readonly values: KeepaliveDraft
  readonly dirty: readonly KeepaliveConfigKey[]
  /** `policyRevision` the draft was based on; sent as `expectedPolicyRevision`. */
  readonly basePolicyRevision: number
  /** Config values of the dirty keys when they were first edited, to detect concurrent edits. */
  readonly baseValues: Partial<Record<KeepaliveConfigKey, number>>
  /** Bumped on every edit, so a save only reconciles the exact draft it submitted. */
  readonly version: number
}

/** Unsaved provider overrides (the whole list is owned once edited). */
export interface OverridesDraft {
  readonly rows: readonly ProviderOverrideDraft[]
  readonly basePolicyRevision: number
  /** Host overrides the draft was based on, to detect concurrent edits. */
  readonly baseOverrides: readonly ProviderProfileOverride[]
  readonly nextKey: number
  readonly version: number
}

export interface CachelineUiState {
  readonly tab: XRayTabId
  readonly selectedSessionId: string | null
  readonly selectionBySession: Readonly<Record<string, SectionSelection>>
  readonly lastApproval: LastApprovalInfo | null
  readonly approvalNotice: ApprovalNotice | null
  readonly ledgerScope: LedgerScope
  readonly healthSort: HealthSortField
  readonly healthSortDesc: boolean
  readonly healthKindFilter: HealthKindFilter
  readonly healthHideA: boolean
  /** Pane that owns the open settings dialog, so several mounted panes never open two. */
  readonly settingsOwner: string | null
  readonly keepaliveDraft: KeepaliveSettingsDraft | null
  readonly overridesDraft: OverridesDraft | null
  /** Mode the compile switch returns to. Written only by `inject.ts`, once the host acknowledges it. */
  readonly lastActiveMode: ActiveMode
  /** Per session. Written only by `inject.ts`, once the host acknowledges the lock. */
  readonly lockMemo: Readonly<Record<string, LockMemo>>
  readonly lastLockPreset: LockPreset
}

export interface CachelineUiStore {
  getSnapshot(): CachelineUiState
  subscribe(listener: () => void): () => void
  setTab(tab: XRayTabId): void
  setSelectedSessionId(sessionId: string | null): void
  setHovered(sessionId: string, hostInstanceId: string | null, generation: number, index: number | null): void
  setPinned(sessionId: string, hostInstanceId: string | null, generation: number, index: number | null): void
  setLastApproval(info: LastApprovalInfo | null): void
  setApprovalNotice(notice: ApprovalNotice | null): void
  setLedgerScope(scope: LedgerScope): void
  /** The same field flips the direction; a new field starts worst-first. */
  setHealthSort(field: HealthSortField): void
  setHealthKindFilter(filter: HealthKindFilter): void
  setHealthHideA(hide: boolean): void
  openSettings(ownerId: string): void
  /** No-op unless `ownerId` owns the dialog. */
  closeSettings(ownerId: string): void
  setKeepaliveDraft(draft: KeepaliveSettingsDraft | null): void
  setOverridesDraft(draft: OverridesDraft | null): void
  setLastActiveMode(mode: ActiveMode): void
  /** `null` forgets the session's memo; a memo also becomes `lastLockPreset`. */
  rememberLock(sessionId: string, memo: LockMemo | null): void
  dispose(): void
}

export const DEFAULT_CACHELINE_UI_STATE: CachelineUiState = {
  tab: 'xray',
  selectedSessionId: null,
  selectionBySession: {},
  lastApproval: null,
  approvalNotice: null,
  ledgerScope: 'session',
  healthSort: 'score',
  healthSortDesc: false,
  healthKindFilter: 'all',
  healthHideA: false,
  settingsOwner: null,
  keepaliveDraft: null,
  overridesDraft: null,
  lastActiveMode: 'safe-context-only',
  lockMemo: {},
  lastLockPreset: '30m',
}

export function createCachelineUiStore(initial: Partial<CachelineUiState> = {}): CachelineUiStore {
  let state: CachelineUiState = { ...DEFAULT_CACHELINE_UI_STATE, ...initial }
  const listeners = new Set<() => void>()
  let disposed = false

  const commit = (patch: Partial<CachelineUiState>): void => {
    if (disposed) return
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }

  const set = <K extends keyof CachelineUiState>(key: K, value: CachelineUiState[K]): void => {
    if (!Object.is(state[key], value)) commit({ [key]: value })
  }
  const setter = <K extends keyof CachelineUiState>(key: K) => (value: CachelineUiState[K]): void => set(key, value)

  // Indices are only meaningful within one host instance and generation; a new one drops the
  // stale hover/pin before applying the update.
  const setSelection = (
    sessionId: string,
    hostInstanceId: string | null,
    generation: number,
    field: 'hoveredIndex' | 'pinnedIndex',
    index: number | null,
  ): void => {
    const prev = state.selectionBySession[sessionId]
    const base: SectionSelection =
      prev !== undefined && prev.generation === generation && prev.hostInstanceId === hostInstanceId
        ? prev
        : { hostInstanceId, generation, hoveredIndex: null, pinnedIndex: null }
    if (base === prev && base[field] === index) return
    commit({ selectionBySession: { ...state.selectionBySession, [sessionId]: { ...base, [field]: index } } })
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setTab: setter('tab'),
    setSelectedSessionId: setter('selectedSessionId'),
    setHovered: (sessionId, hostInstanceId, generation, index) => setSelection(sessionId, hostInstanceId, generation, 'hoveredIndex', index),
    setPinned: (sessionId, hostInstanceId, generation, index) => setSelection(sessionId, hostInstanceId, generation, 'pinnedIndex', index),
    setLastApproval: setter('lastApproval'),
    setApprovalNotice: setter('approvalNotice'),
    setLedgerScope: setter('ledgerScope'),
    setHealthSort: (field) => commit(field === state.healthSort
      ? { healthSortDesc: !state.healthSortDesc }
      : { healthSort: field, healthSortDesc: field !== 'score' }),
    setHealthKindFilter: setter('healthKindFilter'),
    setHealthHideA: setter('healthHideA'),
    openSettings: setter('settingsOwner'),
    closeSettings: (ownerId) => {
      if (state.settingsOwner === ownerId) set('settingsOwner', null)
    },
    setKeepaliveDraft: setter('keepaliveDraft'),
    setOverridesDraft: setter('overridesDraft'),
    setLastActiveMode: setter('lastActiveMode'),
    rememberLock(sessionId, memo) {
      const { [sessionId]: current, ...rest } = state.lockMemo
      if (memo === null) {
        if (current !== undefined) commit({ lockMemo: rest })
      } else {
        commit({ lockMemo: { ...rest, [sessionId]: memo }, lastLockPreset: memo.preset })
      }
    },
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}
