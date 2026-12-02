import { useRef, useSyncExternalStore, type ComponentType } from 'react'
import { vi } from 'vitest'
import type {
  Attribution,
  BlameReport,
  ContributorHealth,
  ExplicitBreakpoint,
  KeepaliveConfig,
  LedgerSummary,
  ManualProbeEvaluation,
  PromptZone,
  ProviderProfile,
  SectionRiskLevel,
  SectionRiskReasonCode,
  SessionEvaluation,
  TokenUsage,
  XRaySegment,
  XRaySegmentStatus,
} from '@dsh-cacheline/core'
import type {
  CachelinePolicyView,
  CachelineStateSnapshot,
  SessionCachelineView,
  SessionProbeLogEntry,
  SessionSectionView,
} from '../src/shared/protocol.js'
import { en } from '../src/client/locales.js'
import type { ClientTransport, EventSourceLike, PostJsonOptions } from '../src/client/transport.js'

export const BASE_MS = 1_700_000_000_000
export const HOST_ID = 'host-a'

export const DEFAULT_CONFIG: KeepaliveConfig = {
  minCachedTokens: 15_000,
  maxConsecutiveKeepalives: 3,
  maxConcurrentSessions: 3,
  maxSpendRatio: 0.65,
  keepaliveLeadMs: 30_000,
  opaqueProbeIntervalMs: 300_000,
  circuitFailureThreshold: 2,
  circuitCooldownMs: 300_000,
}

export function makeLedger(patch: Partial<LedgerSummary> = {}): LedgerSummary {
  return {
    turns: 0,
    probes: 0,
    unreportedTurns: 0,
    unreportedWriteTurns: 0,
    unpricedTurns: 0,
    unpricedProbes: 0,
    turnUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null },
    probeUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null },
    observedHitRate: null,
    latestTurnHitRate: null,
    readDiscountUsd: 0,
    writePremiumUsd: 0,
    keepaliveSpendUsd: 0,
    accountedNetSavingsUsd: 0,
    netSavingsUsd: null,
    ...patch,
  }
}

export function makeEvaluation(patch: Partial<SessionEvaluation> = {}): SessionEvaluation {
  return {
    sessionId: 's1',
    generation: 2,
    eligible: false,
    reason: 'not-due',
    focused: true,
    overtimeLocked: false,
    cachedTokens: 20_000,
    consecutiveCount: 0,
    circuitStatus: 'closed',
    economics: null,
    dueAtMs: null,
    expiresAtMs: null,
    remainingMs: null,
    ...patch,
  }
}

export function makeManualProbe(patch: Partial<ManualProbeEvaluation> = {}): ManualProbeEvaluation {
  return {
    eligible: true,
    reason: 'allowed',
    economics: {
      allowed: true,
      reason: 'allowed',
      cacheRebuildCostUsd: 0.01,
      nextProbeCostUsd: 0.0021,
      projectedSpendUsd: 0.0021,
      spendLimitUsd: 0.0065,
    },
    ...patch,
  }
}

export function makeProfile(patch: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    provider: 'deepseek',
    model: 'deepseek-chat',
    family: 'deepseek',
    ttlKind: 'sliding',
    ttlMs: 300_000,
    autoKeepaliveDefault: true,
    breakpointStyle: 'implicit-prefix',
    maxBreakpoints: 0,
    keepaliveReplayMode: 'append-probe',
    pricing: { inputRate: 0.27, outputRate: 1.1, cacheReadRate: 0.07, cacheWriteRate: 0.27 },
    pricingSource: 'official',
    verified: true,
    ...patch,
  }
}

export function attribution(
  kind: Attribution['kind'],
  label: string,
  patch: Partial<Attribution> = {},
): Attribution {
  return {
    kind,
    label,
    confidence: 'built-in',
    ...(kind === 'section' ? { sectionName: label } : {}),
    ...patch,
  }
}

export function segment(
  startByte: number,
  endByte: number,
  status: XRaySegmentStatus,
  attr: Attribution = attribution('section', `s${startByte}`),
): XRaySegment {
  return { startByte, endByte, status, attribution: attr, estimatedTokens: Math.ceil((endByte - startByte) / 4) }
}

/** Metadata-only section view, exactly as the host serializes `latestSections` (no text). */
export function makeSection(
  name: string,
  zone: PromptZone,
  level: SectionRiskLevel = 'low',
  codes: readonly SectionRiskReasonCode[] = [],
  originalIndex = 0,
  sourcePlugin?: string,
): SessionSectionView {
  return {
    name,
    originalIndex,
    zone,
    risk: { level, reasons: codes.map((code) => ({ code })) },
    variables: [],
    startByte: originalIndex * 100,
    endByte: originalIndex * 100 + 80,
    ...(sourcePlugin === undefined ? {} : { sourcePlugin }),
  }
}

/** A section view positioned at explicit system-text offsets (comparable with blame segments). */
export function sectionAt(
  name: string,
  startByte: number,
  endByte: number,
  zone: PromptZone = 'static-prefix',
  level: SectionRiskLevel = 'low',
  codes: readonly SectionRiskReasonCode[] = [],
  sourcePlugin?: string,
): SessionSectionView {
  return { ...makeSection(name, zone, level, codes, 0, sourcePlugin), startByte, endByte }
}

/** Provider-reported usage of one turn (uncached input, cache reads and writes are separate buckets). */
export function makeUsage(patch: Partial<TokenUsage> = {}): TokenUsage {
  return { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 9_000, cacheWriteTokens: 0, ...patch }
}

export function makeProbe(patch: Partial<SessionProbeLogEntry> = {}): SessionProbeLogEntry {
  return { atMs: BASE_MS, trigger: 'auto', status: 'success', cacheReadTokens: 39_720, costUsd: 0.012, error: null, ...patch }
}

/** A planned breakpoint as the host serializes it; `endByte` only applies to system sections. */
export function makeBreakpoint(target: 'tool' | 'system-section', name: string, endByte = 0, index = 0): ExplicitBreakpoint {
  const cache_control = { type: 'ephemeral' } as const
  return target === 'tool'
    ? { target, index, name, cache_control }
    : { target, index, name, endByte, cache_control }
}

/** A comparison made of `segments` only (byte totals follow the segments). */
export function blameOf(segments: readonly XRaySegment[], patch: Partial<BlameReport> = {}): BlameReport {
  const nextBytes = segments.at(-1)?.endByte ?? 0
  return makeBlame({ segments, nextBytes, previousBytes: nextBytes, ...patch })
}

export const ENV_ATTRIBUTION = attribution('section', 'env', { confidence: 'section-name-only', risk: 'medium' })

export function makeBlame(patch: Partial<BlameReport> = {}): BlameReport {
  return {
    sessionId: 's1',
    previousGeneration: 1,
    generation: 2,
    sameRoute: true,
    previousBytes: 9_800,
    nextBytes: 10_000,
    matchingPrefixBytes: 4_100,
    firstDifferenceByte: 4_100,
    localPrefixMatchRatio: 0.41,
    providerHitRate: 0.4,
    culprit: {
      attribution: ENV_ATTRIBUTION,
      recommendation: 'review-dynamic-section',
      volatileVariables: ['date'],
    },
    wastedBytes: 5_900,
    estimatedWastedTokens: 1_475,
    estimatedWastedUsd: 0.0004,
    segments: [
      segment(0, 4_000, 'cached', attribution('section', 'identity', { risk: 'low' })),
      segment(4_000, 4_200, 'mutated', ENV_ATTRIBUTION),
      segment(4_200, 9_000, 'invalidated-downstream', attribution('tool', 'tool:bash')),
      segment(9_000, 10_000, 'new-tail', attribution('message', 'user#3')),
    ],
    contributors: [],
    ...patch,
  }
}

export function makeSession(patch: Partial<SessionCachelineView> = {}): SessionCachelineView {
  return {
    sessionId: 's1',
    provider: 'deepseek',
    model: 'deepseek-chat',
    profile: makeProfile(),
    latestGeneration: 2,
    isGenerating: false,
    evaluation: makeEvaluation(),
    manualProbe: makeManualProbe(),
    overtimeLock: null,
    ledger: makeLedger(),
    latestBlame: null,
    latestToolDrift: null,
    latestSections: [],
    latestBreakpoints: [],
    lastProbeError: null,
    lastProbeAtMs: null,
    recentProbes: [],
    lastTurnAtMs: null,
    latestUsage: null,
    ...patch,
  }
}

export function makePolicy(patch: Partial<CachelinePolicyView> = {}): CachelinePolicyView {
  return {
    mode: 'safe-context-only',
    preserveSuffixPrecedence: true,
    approvedDynamicSections: [],
    approvedSectionRules: [],
    providerOverrides: [],
    keepaliveConfig: DEFAULT_CONFIG,
    ...patch,
  }
}

export function makeSnapshot(patch: Partial<CachelineStateSnapshot> = {}): CachelineStateSnapshot {
  return {
    version: 1,
    hostInstanceId: HOST_ID,
    revision: 1,
    policyRevision: 1,
    generatedAtMs: BASE_MS,
    policy: makePolicy(),
    globalLedger: makeLedger(),
    healthBoard: [],
    sessions: [makeSession()],
    focusedSessionId: 's1',
    ...patch,
  }
}

export function makeHealth(
  label: string,
  grade: ContributorHealth['grade'],
  patch: Partial<ContributorHealth> & { readonly kind?: Attribution['kind']; readonly confidence?: Attribution['confidence'] } = {},
): ContributorHealth {
  const { kind = 'section', confidence = 'built-in', ...rest } = patch
  return {
    attribution: attribution(kind, label, { confidence }),
    comparedTurns: 10,
    invalidations: 1,
    wastedBytes: 1_000,
    estimatedWastedTokens: 250,
    estimatedWastedUsd: 0.001,
    grade,
    ...rest,
  }
}

// ---------------------------------------------------------------------------------------------
// Network fakes

export interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => undefined)
  return { promise, resolve, reject }
}

/** Drains promise chains (e.g. a resolved fetch → `response.text()` → JSON) without touching timers. */
export async function flushMicrotasks(rounds = 50): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

export class FakeEventSource implements EventSourceLike {
  readyState = 0
  onopen: ((event: Event) => unknown) | null = null
  onmessage: ((event: MessageEvent) => unknown) | null = null
  onerror: ((event: Event) => unknown) | null = null
  closed = false
  private readonly listeners = new Map<string, Set<(event: MessageEvent) => unknown>>()

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: MessageEvent) => unknown): void {
    let set = this.listeners.get(type)
    if (!set) this.listeners.set(type, (set = new Set()))
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => unknown): void {
    this.listeners.get(type)?.delete(listener)
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }

  close(): void {
    this.closed = true
    this.readyState = 2
  }

  emit(type: string, data: unknown): void {
    const event = { data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  fail(): void {
    this.onerror?.(new Event('error'))
  }
}

interface Call<T> {
  readonly url: string
  readonly deferred: Deferred<T>
  readonly signal: AbortSignal | undefined
}

export interface PostCall extends Call<unknown> {
  readonly body: unknown
  readonly options: PostJsonOptions | undefined
}

function abortable<T>(signal: AbortSignal | undefined): Deferred<T> {
  const call = deferred<T>()
  signal?.addEventListener('abort', () => call.reject(new DOMException('Aborted', 'AbortError')), { once: true })
  return call
}

export class FakeTransport implements ClientTransport {
  readonly gets: Call<unknown>[] = []
  readonly posts: PostCall[] = []
  readonly beacons: { readonly url: string; readonly body: unknown }[] = []
  readonly sources: FakeEventSource[] = []

  getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
    const call = abortable<unknown>(signal)
    this.gets.push({ url, deferred: call, signal })
    return call.promise as Promise<T>
  }

  postJson<T>(url: string, body: unknown, options?: PostJsonOptions): Promise<T> {
    const call = abortable<unknown>(options?.signal)
    this.posts.push({ url, body, options, deferred: call, signal: options?.signal })
    return call.promise as Promise<T>
  }

  sendBeaconJson(url: string, body: unknown): boolean {
    this.beacons.push({ url, body })
    return true
  }

  createEventSource(url: string): FakeEventSource {
    const source = new FakeEventSource(url)
    this.sources.push(source)
    return source
  }

  get source(): FakeEventSource {
    const source = this.sources.at(-1)
    if (!source) throw new Error('no EventSource opened')
    return source
  }

  postsOfType(type: string): PostCall[] {
    return this.posts.filter((call) => (call.body as { type?: string }).type === type)
  }
}

/** Minimal `document`/`window` stand-ins built on EventTarget. */
export class FakeDocument extends EventTarget {
  visibilityState: 'visible' | 'hidden' = 'visible'
  focused = true
  hasFocus(): boolean {
    return this.focused
  }
  setVisibility(state: 'visible' | 'hidden'): void {
    this.visibilityState = state
    this.dispatchEvent(new Event('visibilitychange'))
  }
}

export interface MutableObservable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
  set(next: T): void
  listenerCount(): number
}

export function observable<T>(initial: T): MutableObservable<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

// ---------------------------------------------------------------------------------------------
// React bindings mirroring DSH's SlotRenderer

/** Same contract as DSH `bindSnapshotSelector`: a stable-subscription selector hook with memoized selection. */
export function bindHook<T>(source: { getSnapshot(): T; subscribe(listener: () => void): () => void }) {
  const subscribe = (listener: () => void) => source.subscribe(listener)
  return function useSelector<S = T>(selector?: (snapshot: T) => S, isEqual?: (a: S, b: S) => boolean): S {
    const memo = useRef<{ snapshot: T; selector: unknown; value: S } | null>(null)
    const getSelection = (): S => {
      const snapshot = source.getSnapshot()
      const current = memo.current
      if (current && current.snapshot === snapshot && current.selector === selector) return current.value
      const next = selector ? selector(snapshot) : (snapshot as unknown as S)
      if (current && (isEqual ? isEqual(current.value, next) : Object.is(current.value, next))) {
        memo.current = { snapshot, selector, value: current.value }
        return current.value
      }
      memo.current = { snapshot, selector, value: next }
      return next
    }
    return useSyncExternalStore(subscribe, getSelection)
  }
}

/** English translator that records any key missing from the dictionary. */
export function createTranslator(dict: Readonly<Record<string, string>> = en) {
  const missing = new Set<string>()
  const t = (key: string, params?: Readonly<Record<string, string | number>>): string => {
    const template = dict[key]
    if (template === undefined) {
      missing.add(key)
      return `⟦${key}⟧`
    }
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (params && name in params ? String(params[name]) : match))
  }
  return { t, missing }
}

export function makeRule(
  sectionName: string,
  approvedRiskLevel: SectionRiskLevel = 'low',
  approvedRiskReasons: readonly SectionRiskReasonCode[] = [],
  sourcePlugin: string | null = null,
): CachelinePolicyView['approvedSectionRules'][number] {
  return { sectionName, sourcePlugin, approvedRiskLevel, approvedRiskReasons: [...approvedRiskReasons].sort() }
}

/** Policy whose legacy name list mirrors its rules, as the host serializes it. */
export function policyWithRules(
  rules: CachelinePolicyView['approvedSectionRules'],
  patch: Partial<CachelinePolicyView> = {},
): CachelinePolicyView {
  return makePolicy({
    approvedSectionRules: rules,
    approvedDynamicSections: [...new Set(rules.map((rule) => rule.sectionName))].sort(),
    ...patch,
  })
}

// ---------------------------------------------------------------------------------------------
// Cordis context and browser network stand-ins

export class GlobalEventSource extends FakeEventSource {
  static instances: GlobalEventSource[] = []
  constructor(url: string) {
    super(url)
    GlobalEventSource.instances.push(this)
  }
}

export interface MockRegistration {
  readonly registration: { name: string; id?: string; key?: string; order?: number; locale?: string; inject?: (sessionId: string) => unknown }
  readonly component: ComponentType<never>
}

/** Minimal Cordis `ctx` with the services `apply()` injects; effects run eagerly like DSH. */
export function createMockContext() {
  const log: string[] = []
  const registrations: MockRegistration[] = []
  const tabs: Record<string, unknown>[] = []
  const listeners = new Map<string, Set<(...args: unknown[]) => unknown>>()
  const effects: (() => Promise<void>)[] = []
  const dictionaries = new Map<string, Record<string, Record<string, string>>>()
  const openTab = vi.fn()
  const ctx = {
    effect(execute: () => unknown) {
      const disposers: (() => unknown)[] = []
      const result = execute()
      if (typeof result === 'function') disposers.push(result as () => unknown)
      else for (const disposer of result as Iterable<() => unknown>) disposers.push(disposer)
      let disposed = false
      const dispose = async () => {
        if (disposed) return
        disposed = true
        for (const disposer of disposers.reverse()) await disposer()
      }
      effects.push(dispose)
      return dispose
    },
    on(event: string, listener: (...args: unknown[]) => unknown) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, (set = new Set()))
      set.add(listener)
      return () => {
        log.push(`off:${event}`)
        set.delete(listener)
      }
    },
    locale: {
      register(namespace: string, dicts: Record<string, Record<string, string>>) {
        dictionaries.set(namespace, dicts)
        return () => log.push(`locale:${namespace}`)
      },
      bind(namespace: string) {
        return (key: string, params?: Record<string, string | number>) =>
          createTranslator(dictionaries.get(namespace)!.en).t(key, params)
      },
    },
    slots: {
      register(registration: MockRegistration['registration'], component: MockRegistration['component']) {
        registrations.push({ registration, component })
        return () => log.push(`register:${registration.name}`)
      },
      inject(slot: string, factory: () => () => void) {
        const dispose = factory()
        return () => {
          log.push(`inject:${slot}`)
          dispose()
        }
      },
    },
    sessions: { list: observable({ ids: ['s1'], byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } }) },
    sidebarRight: { mounted: observable<string | undefined>('s1'), openTab },
    sidebarRightTabs: {
      register(tab: Record<string, unknown>) {
        tabs.push(tab)
        return () => log.push(`tab:${String(tab.id)}`)
      },
    },
  }
  const slot = (slotName: string) => registrations.find((entry) => entry.registration.name === slotName)!
  const emit = (event: string) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener()
  }
  return { ctx, log, registrations, tabs, listeners, effects, dictionaries, openTab, slot, emit }
}

/** Stubs the browser `EventSource` and `fetch` (hydration returns a default snapshot). */
export function stubNetwork() {
  GlobalEventSource.instances = []
  vi.stubGlobal('EventSource', GlobalEventSource)
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(makeSnapshot()), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
