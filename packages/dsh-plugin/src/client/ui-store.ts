import type { PromptMode, ProviderProfileOverride } from '@dsh-cacheline/core'
import type { KeepaliveConfigKey, KeepaliveDraft, ProviderOverrideDraft } from './selectors.js'

export type XRayTabId = 'xray' | 'keepalive' | 'health'

export type LedgerScope = 'session' | 'global'

export type HealthSortField = 'grade' | 'wastedTokens' | 'invalidations' | 'invalidationRate'

export type HealthKindFilter = 'all' | 'section' | 'tool' | 'message'

/** The last atomic approval, scoped to the session and host instance that issued its undo token. */
export interface LastApprovalInfo {
  readonly sessionId: string
  readonly hostInstanceId: string | null
  readonly sectionName: string
  readonly sourcePlugin: string | null
  readonly undoToken: string
  /** Prompt mode right after the approval landed (the host may also have switched it). */
  readonly appliedInMode: PromptMode
}

/** Host message returned by `undo-approval`, e.g. "Override mode remains active for other approvals." */
export interface ApprovalNotice {
  readonly sessionId: string
  readonly message: string
}

export interface SectionSelection {
  readonly generation: number
  readonly hoveredIndex: number | null
  readonly pinnedIndex: number | null
}

/**
 * Unsaved keepalive settings. Only `dirty` keys are owned by the draft; untouched fields keep
 * following the live policy. Lives here so collapsing the settings row or switching tabs keeps it.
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
  readonly healthKindFilter: HealthKindFilter
  readonly healthHideA: boolean
  readonly settingsOpen: boolean
  readonly keepaliveDraft: KeepaliveSettingsDraft | null
  readonly overridesDraft: OverridesDraft | null
}

export interface CachelineUiStore {
  getSnapshot(): CachelineUiState
  subscribe(listener: () => void): () => void
  setTab(tab: XRayTabId): void
  setSelectedSessionId(sessionId: string | null): void
  setHovered(sessionId: string, generation: number, index: number | null): void
  setPinned(sessionId: string, generation: number, index: number | null): void
  setLastApproval(info: LastApprovalInfo | null): void
  setApprovalNotice(notice: ApprovalNotice | null): void
  setLedgerScope(scope: LedgerScope): void
  setHealthSort(field: HealthSortField): void
  setHealthKindFilter(filter: HealthKindFilter): void
  setHealthHideA(hide: boolean): void
  setSettingsOpen(open: boolean): void
  setKeepaliveDraft(draft: KeepaliveSettingsDraft | null): void
  setOverridesDraft(draft: OverridesDraft | null): void
  dispose(): void
}

export const DEFAULT_CACHELINE_UI_STATE: CachelineUiState = {
  tab: 'xray',
  selectedSessionId: null,
  selectionBySession: {},
  lastApproval: null,
  approvalNotice: null,
  ledgerScope: 'session',
  healthSort: 'grade',
  healthKindFilter: 'all',
  healthHideA: false,
  settingsOpen: false,
  keepaliveDraft: null,
  overridesDraft: null,
}

export function createCachelineUiStore(initial: Partial<CachelineUiState> = {}): CachelineUiStore {
  let state: CachelineUiState = { ...DEFAULT_CACHELINE_UI_STATE, ...initial }
  const listeners = new Set<() => void>()
  let disposed = false

  const commit = (next: CachelineUiState): void => {
    state = next
    for (const listener of [...listeners]) listener()
  }

  const set = <K extends keyof CachelineUiState>(key: K, value: CachelineUiState[K]): void => {
    if (disposed || Object.is(state[key], value)) return
    commit({ ...state, [key]: value })
  }

  // Indices are only meaningful within one generation; a new generation drops the
  // stale hover/pin before applying the update.
  const setSelection = (
    sessionId: string,
    generation: number,
    field: 'hoveredIndex' | 'pinnedIndex',
    index: number | null,
  ): void => {
    if (disposed) return
    const prev = state.selectionBySession[sessionId]
    const base: SectionSelection =
      prev !== undefined && prev.generation === generation
        ? prev
        : { generation, hoveredIndex: null, pinnedIndex: null }
    if (base === prev && base[field] === index) return
    commit({
      ...state,
      selectionBySession: { ...state.selectionBySession, [sessionId]: { ...base, [field]: index } },
    })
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
    setTab: (tab) => set('tab', tab),
    setSelectedSessionId: (sessionId) => set('selectedSessionId', sessionId),
    setHovered: (sessionId, generation, index) => setSelection(sessionId, generation, 'hoveredIndex', index),
    setPinned: (sessionId, generation, index) => setSelection(sessionId, generation, 'pinnedIndex', index),
    setLastApproval: (info) => set('lastApproval', info),
    setApprovalNotice: (notice) => set('approvalNotice', notice),
    setLedgerScope: (scope) => set('ledgerScope', scope),
    setHealthSort: (field) => set('healthSort', field),
    setHealthKindFilter: (filter) => set('healthKindFilter', filter),
    setHealthHideA: (hide) => set('healthHideA', hide),
    setSettingsOpen: (open) => set('settingsOpen', open),
    setKeepaliveDraft: (draft) => set('keepaliveDraft', draft),
    setOverridesDraft: (draft) => set('overridesDraft', draft),
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}
