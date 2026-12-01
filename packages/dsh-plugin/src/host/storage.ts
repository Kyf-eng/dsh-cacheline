import { DEFAULT_KEEPALIVE_CONFIG } from '@dsh-cacheline/core'
import type { KeepaliveState, LedgerState, ProviderProfileOverride } from '@dsh-cacheline/core'
import type { CachelinePolicyView } from '../shared/protocol.js'
import type { DshKvUnit, DshStorageService } from './dsh-types.js'

export interface PersistedCachelineState {
  readonly version: 1
  readonly policy: CachelinePolicyView
  readonly keepalive: KeepaliveState
  readonly ledger: LedgerState
}

type GetState = () => PersistedCachelineState
interface Waiter {
  readonly targetRevision: number
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

const SAVE_DELAY_MS = 250
const RETRY_DELAY_MS = 1_000
const MAX_BACKOFF_RETRIES = 3

const KV_DESCRIPTOR = {
  name: 'cacheline',
  version: 1,
  tables: [] as readonly string[],
  hasGlobal: true,
  layout: 'single' as const,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0
}

function hasOnlyFields(value: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(value).every(field => fields.includes(field))
}

function isPricing(value: unknown): boolean {
  return isRecord(value)
    && hasOnlyFields(value, 'inputRate', 'outputRate', 'cacheReadRate', 'cacheWriteRate')
    && [value.inputRate, value.outputRate, value.cacheReadRate, value.cacheWriteRate].every(isNonNegativeNumber)
}

/** Shared strict validator for provider profile overrides across actions, HTTP, and persistence restore. */
export function isValidProviderOverride(value: unknown): value is ProviderProfileOverride {
  if (!isRecord(value) || !hasOnlyFields(
    value,
    'provider', 'model', 'ttlKind', 'ttlMs', 'autoKeepaliveDefault',
    'breakpointStyle', 'maxBreakpoints', 'keepaliveReplayMode',
    'probeInputTokens', 'pricing', 'verified',
  )) return false

  const {
    provider, model, ttlKind, ttlMs, autoKeepaliveDefault, breakpointStyle,
    maxBreakpoints, keepaliveReplayMode, probeInputTokens, pricing, verified,
  } = value
  if (ttlKind === 'sliding' && (ttlMs === undefined || ttlMs === null)) {
    // Reject sliding overrides with no explicit TTL when targeting arbitrary routes;
    // callers with a concrete built-in sliding route can pass explicit ttlMs too.
    return false
  }
  return (provider === undefined || typeof provider === 'string')
    && (model === undefined || typeof model === 'string')
    && (ttlKind === undefined || ttlKind === 'sliding' || ttlKind === 'long-opaque' || ttlKind === 'unknown')
    && (ttlMs === undefined || ttlMs === null || (isFiniteNumber(ttlMs) && Number.isSafeInteger(ttlMs) && ttlMs > 0))
    && (autoKeepaliveDefault === undefined || typeof autoKeepaliveDefault === 'boolean')
    && (breakpointStyle === undefined || breakpointStyle === 'implicit-prefix'
      || breakpointStyle === 'anthropic-cache-control' || breakpointStyle === 'none')
    && (maxBreakpoints === undefined || (isNonNegativeNumber(maxBreakpoints) && Number.isSafeInteger(maxBreakpoints)))
    && (keepaliveReplayMode === undefined || keepaliveReplayMode === 'exact-replay' || keepaliveReplayMode === 'append-probe')
    && (probeInputTokens === undefined || (isNonNegativeNumber(probeInputTokens) && Number.isSafeInteger(probeInputTokens)))
    && (pricing === undefined || pricing === null || isPricing(pricing))
    && (verified === undefined || typeof verified === 'boolean')
}

function isKeepaliveConfig(value: unknown): boolean {
  return isRecord(value)
    && Object.keys(DEFAULT_KEEPALIVE_CONFIG).every(key => isNonNegativeNumber(value[key]))
    && Number.isSafeInteger(value.maxConsecutiveKeepalives)
    && Number.isSafeInteger(value.maxConcurrentSessions)
    && Number.isSafeInteger(value.circuitFailureThreshold)
}

function isUsageTotals(value: unknown): boolean {
  return isRecord(value) && isNonNegativeNumber(value.inputTokens) && isNonNegativeNumber(value.outputTokens)
    && (value.cacheReadTokens === null || isNonNegativeNumber(value.cacheReadTokens))
    && (value.cacheWriteTokens === null || isNonNegativeNumber(value.cacheWriteTokens))
}

function isLedgerTotals(value: unknown): boolean {
  return isRecord(value) && isUsageTotals(value.turnUsage) && isUsageTotals(value.probeUsage)
    && (value.latestTurnHitRate === null || isNonNegativeNumber(value.latestTurnHitRate))
    // readDiscountUsd and writePremiumUsd are signed deltas (discounted writes can be negative!).
    && isFiniteNumber(value.readDiscountUsd)
    && isFiniteNumber(value.writePremiumUsd)
    && ['turns', 'probes', 'unreportedTurns', 'unreportedWriteTurns', 'unpricedTurns', 'unpricedProbes',
      'reportedInputTokens', 'incompleteSavingsTurns', 'keepaliveSpendUsd']
      .every(key => isNonNegativeNumber(value[key]))
}

function normalizePersistedState(value: unknown): PersistedCachelineState | null {
  if (!isRecord(value) || value.version !== 1) return null
  const { policy, keepalive, ledger } = value
  if (
    !isRecord(policy)
    || (policy.mode !== 'observe-only' && policy.mode !== 'safe-context-only' && policy.mode !== 'with-approved-overrides')
    || typeof policy.preserveSuffixPrecedence !== 'boolean'
    || !Array.isArray(policy.approvedDynamicSections)
    || !policy.approvedDynamicSections.every(section => typeof section === 'string')
    || !Array.isArray(policy.providerOverrides)
    || !isKeepaliveConfig(policy.keepaliveConfig)
    || !isRecord(keepalive) || keepalive.version !== 1 || !isKeepaliveConfig(keepalive.config)
    || !Array.isArray(keepalive.locks)
    || !keepalive.locks.every(entry => isRecord(entry) && typeof entry.sessionId === 'string'
      && isRecord(entry.lock) && typeof entry.lock.enabled === 'boolean'
      && (entry.lock.expiresAtMs === undefined || isNonNegativeNumber(entry.lock.expiresAtMs)))
    || !isRecord(ledger) || ledger.version !== 1 || !isLedgerTotals(ledger.global)
    || !Array.isArray(ledger.sessions)
    || !ledger.sessions.every(entry => isRecord(entry) && typeof entry.sessionId === 'string' && isLedgerTotals(entry.totals))
    || !Array.isArray(ledger.contributors)
    || !ledger.contributors.every(entry => isRecord(entry) && isRecord(entry.attribution)
      && typeof entry.attribution.label === 'string' && typeof entry.attribution.kind === 'string'
      && typeof entry.attribution.confidence === 'string' && isNonNegativeNumber(entry.comparedTurns)
      && isNonNegativeNumber(entry.invalidations) && isNonNegativeNumber(entry.wastedBytes)
      && isNonNegativeNumber(entry.estimatedWastedTokens)
      && (entry.estimatedWastedUsd === null || isNonNegativeNumber(entry.estimatedWastedUsd)))
  ) return null

  // Isolate any malformed provider override so valid ledger and lock history still loads.
  const validOverrides = policy.providerOverrides.filter(isValidProviderOverride)
  return {
    version: 1,
    policy: {
      mode: policy.mode,
      preserveSuffixPrecedence: policy.preserveSuffixPrecedence,
      approvedDynamicSections: [...policy.approvedDynamicSections],
      providerOverrides: structuredClone(validOverrides),
      keepaliveConfig: structuredClone(policy.keepaliveConfig) as CachelinePolicyView['keepaliveConfig'],
    },
    keepalive: structuredClone(keepalive) as unknown as KeepaliveState,
    ledger: structuredClone(ledger) as unknown as LedgerState,
  }
}

export class CachelineStorage {
  private storage?: DshStorageService
  private unit?: DshKvUnit
  private opening?: Promise<DshKvUnit | null>
  private draining?: Promise<void>
  private dirtyRevision = 0
  private savedRevision = 0
  private dirtySupplier?: GetState
  private waiters: Waiter[] = []
  private saveTimer?: ReturnType<typeof setTimeout>
  private retryTimer?: ReturnType<typeof setTimeout>
  private retryCount = 0
  private closed = false
  private readonly logger?: { warn(...args: unknown[]): void }

  constructor(storage?: DshStorageService, logger?: { warn(...args: unknown[]): void }) {
    this.storage = storage
    this.logger = logger
  }

  /** Attach an optional DSH storage service (e.g. from a Cordis `ctx.inject(['storage', 'storage.backend.json'])` scope). */
  attachStorage(storage: DshStorageService): void {
    if (this.closed) return
    this.storage = storage
    this.retryCount = 0
  }

  /** Detach and close the currently open KV unit cleanly when the storage backend unloads. */
  async detachStorage(): Promise<void> {
    this.clearTimers()
    try {
      await this.flush().catch(() => {})
    } finally {
      this.storage = undefined
      await this.closeCurrentUnit()
    }
  }

  private hasJsonKvBackend(): boolean {
    return typeof this.storage?.backend?.get('json')?.kv?.open === 'function'
  }

  private async ensureUnit(): Promise<DshKvUnit | null> {
    if (this.unit) return this.unit
    if (!this.hasJsonKvBackend()) return null
    if (!this.opening) {
      const openFn = this.storage!.backend!.get('json')!.kv!.open
      this.opening = Promise.resolve()
        .then(() => openFn(KV_DESCRIPTOR))
        .then((opened) => {
          this.unit = opened
          return opened
        })
        .finally(() => {
          this.opening = undefined
        })
    }
    return this.opening
  }

  private async closeCurrentUnit(): Promise<void> {
    const pendingOpen = this.opening
    if (pendingOpen) {
      try {
        const opened = await pendingOpen
        await opened?.close()
      } catch {
        // Ignore failed open during teardown.
      }
      this.unit = undefined
      return
    }
    const current = this.unit
    this.unit = undefined
    if (current) await current.close()
  }

  async load(): Promise<PersistedCachelineState | null> {
    if (this.closed) return null
    try {
      const unit = await this.ensureUnit()
      if (!unit || this.closed) return null
      const { global } = await unit.loadAll()
      return normalizePersistedState(global)
    } catch (error) {
      this.logger?.warn('Could not load Cacheline persisted state', error)
      return null
    }
  }

  /** Persist immediately and resolve once this revision (or a newer full snapshot) is durable. */
  save(state: PersistedCachelineState): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Cacheline storage is closed'))
    this.clearTimers()
    const target = ++this.dirtyRevision
    this.dirtySupplier = () => state
    return this.waitForRevision(target, true)
  }

  /**
   * Schedule a batched background write. Leading-window timer ensures sustained
   * bursts still flush within `SAVE_DELAY_MS` rather than starving forever.
   */
  scheduleSave(getState: GetState): void {
    if (this.closed) return
    this.dirtyRevision++
    this.dirtySupplier = getState
    if (this.saveTimer !== undefined || this.draining !== undefined) return
    const timer = setTimeout(() => {
      this.saveTimer = undefined
      void this.triggerDrain(false).catch(() => {})
    }, SAVE_DELAY_MS)
    this.saveTimer = timer
    ;(timer as typeof timer & { unref?: () => void }).unref?.()
  }

  flush(): Promise<void> {
    this.clearTimers()
    if (this.dirtyRevision <= this.savedRevision && !this.draining) return Promise.resolve()
    return this.waitForRevision(this.dirtyRevision, true)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.clearTimers()
    try {
      if (this.dirtyRevision > this.savedRevision || this.draining) {
        await this.waitForRevision(this.dirtyRevision, false).catch(() => {})
      }
    } finally {
      this.closed = true
      this.storage = undefined
      await this.closeCurrentUnit()
    }
  }

  private clearTimers(): void {
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }

  private waitForRevision(targetRevision: number, surfaceError: boolean): Promise<void> {
    if (targetRevision <= this.savedRevision) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ targetRevision, resolve, reject })
      void this.triggerDrain(surfaceError)
    })
  }

  private triggerDrain(surfaceError: boolean): Promise<void> {
    if (this.draining) return this.draining
    this.draining = this.drainLoop(surfaceError).finally(() => {
      this.draining = undefined
      if (!this.closed && this.dirtyRevision > this.savedRevision && this.waiters.length > 0) {
        void this.triggerDrain(true)
      }
    })
    return this.draining
  }

  private async drainLoop(surfaceError: boolean): Promise<void> {
    while (this.dirtyRevision > this.savedRevision && this.dirtySupplier) {
      const attemptRevision = this.dirtyRevision
      const supplier = this.dirtySupplier
      try {
        const unit = await this.ensureUnit()
        if (unit) {
          await unit.setGlobal(supplier())
        }
        // Absent optional backend succeeds cleanly in-memory; present backend succeeded durably.
        this.savedRevision = Math.max(this.savedRevision, attemptRevision)
        this.retryCount = 0
        if (this.savedRevision >= this.dirtyRevision) {
          this.dirtySupplier = undefined
        }
        this.settleWaitersUpTo(this.savedRevision)
      } catch (error) {
        this.logger?.warn('Could not persist Cacheline state', error)
        // Keep dirty state intact so a newer update or close() can still retry.
        if (this.dirtyRevision > attemptRevision) {
          // A newer full state already arrived while this attempt failed; try the newer state immediately!
          continue
        }
        if (surfaceError || this.waiters.length > 0) {
          this.rejectWaitersUpTo(attemptRevision, error)
        }
        if (!this.closed && this.retryCount < MAX_BACKOFF_RETRIES && this.retryTimer === undefined) {
          this.retryCount++
          const delay = RETRY_DELAY_MS * this.retryCount
          const timer = setTimeout(() => {
            this.retryTimer = undefined
            void this.triggerDrain(false).catch(() => {})
          }, delay)
          this.retryTimer = timer
          ;(timer as typeof timer & { unref?: () => void }).unref?.()
        }
        return
      }
    }
    this.settleWaitersUpTo(this.savedRevision)
  }

  private settleWaitersUpTo(revision: number): void {
    const remaining: Waiter[] = []
    for (const waiter of this.waiters) {
      if (waiter.targetRevision <= revision) waiter.resolve()
      else remaining.push(waiter)
    }
    this.waiters = remaining
  }

  private rejectWaitersUpTo(revision: number, error: unknown): void {
    const remaining: Waiter[] = []
    for (const waiter of this.waiters) {
      if (waiter.targetRevision <= revision) waiter.reject(error)
      else remaining.push(waiter)
    }
    this.waiters = remaining
  }
}
