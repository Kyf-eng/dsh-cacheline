import { computeTokenCostUsd } from './providers.js'
import type {
  FocusLease,
  KeepaliveCircuitStatus,
  KeepaliveConfig,
  KeepaliveEconomics,
  KeepaliveEconomicsOptions,
  KeepaliveEconomicsReason,
  KeepaliveState,
  KeepaliveTurnSnapshot,
  ManualProbeEvaluation,
  OvertimeLock,
  ProbeResult,
  ProbeTicket,
  ProviderProfile,
  SessionBlockReason,
  SessionCountdown,
  SessionEvaluation,
} from './types.js'

const SPEND_RATIO_CEILING = 0.65

export const DEFAULT_KEEPALIVE_CONFIG: KeepaliveConfig = Object.freeze({
  minCachedTokens: 15_000,
  maxConsecutiveKeepalives: 3,
  maxConcurrentSessions: 3,
  maxSpendRatio: SPEND_RATIO_CEILING,
  keepaliveLeadMs: 30_000,
  opaqueProbeIntervalMs: 300_000,
  circuitFailureThreshold: 2,
  circuitCooldownMs: 300_000,
})

function nonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function unavailableEconomics(reason: Exclude<KeepaliveEconomicsReason, 'allowed'>): KeepaliveEconomics {
  return {
    allowed: false,
    reason,
    cacheRebuildCostUsd: null,
    nextProbeCostUsd: null,
    projectedSpendUsd: null,
    spendLimitUsd: null,
  }
}

export function evaluateKeepaliveEconomics(
  cachedTokens: number,
  consecutiveCount: number,
  profile: ProviderProfile,
  options: KeepaliveEconomicsOptions = {},
): KeepaliveEconomics {
  const {
    uncachedTokens = 0,
    priorSpendUsd,
    maxConsecutiveKeepalives = DEFAULT_KEEPALIVE_CONFIG.maxConsecutiveKeepalives,
    maxSpendRatio = DEFAULT_KEEPALIVE_CONFIG.maxSpendRatio,
  } = options
  const resolvedPriorSpendUsd = priorSpendUsd ?? (consecutiveCount === 0 ? 0 : Number.NaN)
  if (![cachedTokens, consecutiveCount, uncachedTokens, maxConsecutiveKeepalives, maxSpendRatio]
    .every(nonNegativeFinite)) return unavailableEconomics('invalid-input')
  if (consecutiveCount >= maxConsecutiveKeepalives) {
    // Still report consecutive-limit clearly when cap is reached even if priorSpendUsd was omitted.
    if (priorSpendUsd !== undefined && !nonNegativeFinite(priorSpendUsd)) return unavailableEconomics('invalid-input')
  } else if (!nonNegativeFinite(resolvedPriorSpendUsd)) {
    return unavailableEconomics('invalid-input')
  }

  const { pricing } = profile
  if (!profile.verified || !pricing) return unavailableEconomics('unverified-pricing')

  const { inputRate, outputRate, cacheReadRate, cacheWriteRate } = pricing
  if (![inputRate, outputRate, cacheReadRate, cacheWriteRate].every(nonNegativeFinite)) {
    return unavailableEconomics('invalid-input')
  }
  if (cacheWriteRate <= cacheReadRate) return unavailableEconomics('no-cache-discount')

  let appendedTokens = 0
  if (profile.keepaliveReplayMode === 'append-probe') {
    const overhead = profile.probeInputTokens
    if (overhead === undefined || !Number.isFinite(overhead)) return unavailableEconomics('unknown-probe-overhead')
    if (overhead < 0) return unavailableEconomics('invalid-input')
    appendedTokens = overhead
  }

  const cacheRebuildCostUsd = (cacheWriteRate - cacheReadRate) * cachedTokens / 1_000_000
  const nextProbeCostUsd = computeTokenCostUsd({
    inputTokens: uncachedTokens + appendedTokens,
    outputTokens: 1,
    cacheReadTokens: cachedTokens,
  }, pricing)
  if (nextProbeCostUsd === null) return unavailableEconomics('invalid-input')

  const prior = nonNegativeFinite(resolvedPriorSpendUsd) ? resolvedPriorSpendUsd : 0
  const projectedSpendUsd = prior + nextProbeCostUsd
  const effectiveRatio = Math.min(maxSpendRatio, SPEND_RATIO_CEILING)
  const spendLimitUsd = effectiveRatio * cacheRebuildCostUsd
  if (![cacheRebuildCostUsd, projectedSpendUsd, spendLimitUsd].every(nonNegativeFinite)) {
    return unavailableEconomics('invalid-input')
  }

  // Leave room for rounding in the rate, token, and accumulated spend calculations.
  const belowLimit = spendLimitUsd - projectedSpendUsd > spendLimitUsd * Number.EPSILON * 4
  let reason: KeepaliveEconomicsReason = 'allowed'
  if (consecutiveCount >= maxConsecutiveKeepalives) reason = 'consecutive-limit'
  else if (projectedSpendUsd >= cacheRebuildCostUsd || !belowLimit) {
    reason = 'spend-limit'
  }
  return {
    allowed: reason === 'allowed',
    reason,
    cacheRebuildCostUsd,
    nextProbeCostUsd,
    projectedSpendUsd,
    spendLimitUsd,
  }
}

function resolveCachedTokens(snapshot: KeepaliveTurnSnapshot, profile: ProviderProfile): number | null {
  const usage = snapshot.usage
  if (!usage) return null
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = usage
  const read = cacheReadTokens ?? 0
  const write = cacheWriteTokens ?? 0
  if (![inputTokens, read, write].every(nonNegativeFinite)) return null

  // OpenAI implicitly writes uncached prompt inputs. For Anthropic, DeepSeek,
  // and relays, only the reported cache buckets establish a cached prefix.
  if (profile.family !== 'openai' && cacheReadTokens === undefined && cacheWriteTokens === undefined) return null
  const cachedTokens = read + (profile.family === 'openai' ? inputTokens : write)
  return nonNegativeFinite(cachedTokens) ? cachedTokens : null
}

function validateConfig(config: KeepaliveConfig): KeepaliveConfig {
  for (const key of Object.keys(DEFAULT_KEEPALIVE_CONFIG) as (keyof KeepaliveConfig)[]) {
    if (!nonNegativeFinite(config[key])) throw new RangeError(`Keepalive ${key} must be finite and non-negative`)
  }
  for (const key of ['maxConsecutiveKeepalives', 'maxConcurrentSessions', 'circuitFailureThreshold'] as const) {
    if (!Number.isSafeInteger(config[key])) throw new RangeError(`Keepalive ${key} must be a safe integer`)
  }
  return config
}

interface SessionTurn {
  snapshot: KeepaliveTurnSnapshot
  profile: ProviderProfile
  stale: boolean
  lastActivityMs: number
  consecutiveCount: number
  spendUsd: number
}

interface SessionState {
  turn?: SessionTurn
  generating: boolean
  failures: number
  circuitOpenedAtMs: number | null
}

interface InFlightProbe {
  readonly ticket: ProbeTicket
  readonly turn: SessionTurn
  readonly reservedSpendUsd: number
}

const UNKNOWN_COUNTDOWN: SessionCountdown = Object.freeze({ dueAtMs: null, expiresAtMs: null, remainingMs: null })

export class KeepaliveCoordinator {
  private config: KeepaliveConfig
  private readonly sessions = new Map<string, SessionState>()
  private readonly locks = new Map<string, OvertimeLock>()
  private readonly inFlight = new Map<string, InFlightProbe>()
  private focus?: { readonly sessionId: string; readonly expiresAtMs: number }
  private nextTicketId = 0

  constructor(config: Partial<KeepaliveConfig> = {}) {
    this.config = validateConfig({ ...DEFAULT_KEEPALIVE_CONFIG, ...config })
  }

  getConfig(): KeepaliveConfig {
    return { ...this.config }
  }

  updateConfig(patch: Partial<KeepaliveConfig>): void {
    this.config = validateConfig({ ...this.config, ...patch })
  }

  recordTurnSnapshot(snapshot: KeepaliveTurnSnapshot, profile: ProviderProfile): void {
    const { sessionId, generation, capturedAtMs, usage } = snapshot
    if (!Number.isSafeInteger(generation) || generation < 0) return

    const session = this.getOrCreateSession(sessionId)
    const previous = session.turn
    if (previous && generation <= previous.snapshot.generation) {
      // The host can attach usage at completion of the same captured request.
      if (generation === previous.snapshot.generation && capturedAtMs === previous.snapshot.capturedAtMs
        && usage && !previous.snapshot.usage && profile.provider === previous.profile.provider
        && profile.model === previous.profile.model) {
        previous.snapshot = { ...previous.snapshot, usage: { ...usage } }
      }
      return
    }

    session.turn = {
      snapshot: { sessionId, generation, capturedAtMs, usage: usage && { ...usage } },
      profile: { ...profile, pricing: profile.pricing && { ...profile.pricing } },
      stale: false,
      lastActivityMs: capturedAtMs,
      consecutiveCount: 0,
      spendUsd: 0,
    }
    if (previous && (profile.provider !== previous.profile.provider || profile.model !== previous.profile.model)) {
      this.resetCircuit(sessionId)
    }
  }

  /** Apply an updated provider profile to the active generation without resetting counters or spend. */
  updateSessionProfile(sessionId: string, profile: ProviderProfile): void {
    const turn = this.sessions.get(sessionId)?.turn
    if (!turn) return
    turn.profile = { ...profile, pricing: profile.pricing && { ...profile.pricing } }
  }

  removeSession(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.locks.delete(sessionId)
    this.clearFocusLease(sessionId)
    // Any outstanding probe still occupies its slot until the host completes it.
  }

  setGenerating(sessionId: string, generating: boolean): void {
    const session = this.getOrCreateSession(sessionId)
    if (generating && !session.generating && session.turn) session.turn.stale = true
    session.generating = generating
  }

  updateFocusLease(sessionId: string, lease: FocusLease): void {
    if (lease.focused && lease.visible && nonNegativeFinite(lease.expiresAtMs)) {
      this.focus = { sessionId, expiresAtMs: lease.expiresAtMs }
    } else {
      this.clearFocusLease(sessionId)
    }
  }

  clearFocusLease(sessionId?: string): void {
    if (sessionId === undefined || sessionId === this.focus?.sessionId) this.focus = undefined
  }

  setOvertimeLock(sessionId: string, lock: OvertimeLock): void {
    if (lock.enabled && (lock.expiresAtMs === undefined || nonNegativeFinite(lock.expiresAtMs))) {
      this.locks.set(sessionId, { ...lock })
    } else {
      this.locks.delete(sessionId)
    }
  }

  resetCircuit(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      session.failures = 0
      session.circuitOpenedAtMs = null
    }
  }

  getSessionCountdown(sessionId: string, nowMs: number): SessionCountdown {
    const turn = this.sessions.get(sessionId)?.turn
    if (!turn || !nonNegativeFinite(nowMs) || !nonNegativeFinite(turn.lastActivityMs)) return UNKNOWN_COUNTDOWN

    const { ttlKind, ttlMs } = turn.profile
    if (ttlKind === 'sliding' && nonNegativeFinite(ttlMs) && ttlMs > 0) {
      const expiresAtMs = turn.lastActivityMs + ttlMs
      if (!Number.isFinite(expiresAtMs)) return UNKNOWN_COUNTDOWN
      // Bound lead relative to route TTL so a refresh always schedules strictly in the future.
      const effectiveLeadMs = Math.min(this.config.keepaliveLeadMs, Math.floor(ttlMs / 2))
      const dueAtMs = Math.max(turn.lastActivityMs + 1, expiresAtMs - effectiveLeadMs)
      return {
        dueAtMs,
        expiresAtMs,
        remainingMs: Math.max(0, expiresAtMs - nowMs),
      }
    }
    if (ttlKind === 'long-opaque' && this.hasOvertimeLock(sessionId, nowMs)) {
      const dueAtMs = turn.lastActivityMs + this.config.opaqueProbeIntervalMs
      if (Number.isFinite(dueAtMs)) return { ...UNKNOWN_COUNTDOWN, dueAtMs }
    }
    return UNKNOWN_COUNTDOWN
  }

  evaluateSession(sessionId: string, nowMs: number): SessionEvaluation {
    const evaluation = this.evaluateCandidate(sessionId, nowMs)
    if (!evaluation.eligible || this.selectDueSessions(nowMs).some(due => due.sessionId === sessionId)) {
      return evaluation
    }
    return { ...evaluation, eligible: false, reason: 'concurrency-limit' }
  }

  selectDueSessions(nowMs: number): SessionEvaluation[] {
    const available = this.config.maxConcurrentSessions - this.inFlight.size
    if (available <= 0) return []

    const due: SessionEvaluation[] = []
    for (const sessionId of this.sessions.keys()) {
      const evaluation = this.evaluateCandidate(sessionId, nowMs)
      if (evaluation.eligible) due.push(evaluation)
    }
    // Stable sorting preserves session registration order for ties.
    return due.sort((left, right) => Number(right.focused) - Number(left.focused)
      || (left.dueAtMs ?? Infinity) - (right.dueAtMs ?? Infinity)).slice(0, available)
  }

  beginProbe(sessionId: string, nowMs: number): ProbeTicket | null {
    const turn = this.sessions.get(sessionId)?.turn
    if (!turn) return null
    // Re-rank with the slots still available at the point of reservation.
    const selected = this.selectDueSessions(nowMs).find(due => due.sessionId === sessionId)
    const reservedSpendUsd = selected?.economics?.nextProbeCostUsd
    if (reservedSpendUsd === null || reservedSpendUsd === undefined) return null

    return this.reserveProbe(sessionId, nowMs, turn, reservedSpendUsd)
  }

  /**
   * Quote an explicit probe without reserving spend. The automatic scheduling
   * window and focus lease do not apply, but a sliding cache must still be live.
   */
  evaluateManualProbe(sessionId: string, nowMs: number): ManualProbeEvaluation {
    const blocked = (reason: SessionBlockReason): ManualProbeEvaluation => ({ eligible: false, reason, economics: null })
    const session = this.sessions.get(sessionId)
    const turn = session?.turn
    if (!turn) return blocked('no-snapshot')
    if (session.generating) return blocked('generating')
    if (this.inFlight.has(sessionId)) return blocked('in-flight')
    if (!nonNegativeFinite(nowMs)) return blocked('invalid-input')
    if (turn.stale || !nonNegativeFinite(turn.lastActivityMs) || nowMs < turn.lastActivityMs) {
      return blocked('stale-snapshot')
    }
    const countdown = this.getSessionCountdown(sessionId, nowMs)
    if (turn.profile.ttlKind === 'sliding' && countdown.expiresAtMs !== null && nowMs >= countdown.expiresAtMs) {
      return blocked('cache-expired')
    }
    if (this.inFlight.size >= this.config.maxConcurrentSessions) return blocked('concurrency-limit')

    const openedAtMs = session.circuitOpenedAtMs
    if (openedAtMs !== null && nowMs - openedAtMs < this.config.circuitCooldownMs) {
      return blocked('circuit-open')
    }

    const cachedTokens = resolveCachedTokens(turn.snapshot, turn.profile)
    if (cachedTokens === null || cachedTokens < this.config.minCachedTokens) {
      return blocked('insufficient-cache')
    }

    const economics = evaluateKeepaliveEconomics(cachedTokens, turn.consecutiveCount, turn.profile, {
      ...this.config,
      uncachedTokens: turn.profile.family === 'openai' ? 0 : turn.snapshot.usage?.inputTokens,
      priorSpendUsd: turn.spendUsd,
    })
    return { eligible: economics.allowed, reason: economics.reason, economics }
  }

  beginManualProbe(
    sessionId: string,
    nowMs: number,
  ): { readonly ticket: ProbeTicket } | { readonly reason: SessionBlockReason } {
    const { eligible, reason, economics } = this.evaluateManualProbe(sessionId, nowMs)
    if (reason !== 'allowed') return { reason }
    const turn = this.sessions.get(sessionId)?.turn
    if (!turn) return { reason: 'no-snapshot' }
    const cost = economics?.nextProbeCostUsd
    if (!eligible || cost == null) return { reason: 'spend-limit' }
    return { ticket: this.reserveProbe(sessionId, nowMs, turn, cost) }
  }

  private reserveProbe(sessionId: string, nowMs: number, turn: SessionTurn, reservedSpendUsd: number): ProbeTicket {
    const ticket: ProbeTicket = {
      id: ++this.nextTicketId,
      sessionId,
      generation: turn.snapshot.generation,
      startedAtMs: nowMs,
    }
    this.inFlight.set(sessionId, { ticket, turn, reservedSpendUsd })
    turn.consecutiveCount++
    return { ...ticket }
  }

  completeProbe(ticket: ProbeTicket, result: ProbeResult, nowMs: number): void {
    const probe = this.inFlight.get(ticket.sessionId)
    if (!probe || probe.ticket.id !== ticket.id || probe.ticket.generation !== ticket.generation
      || probe.ticket.startedAtMs !== ticket.startedAtMs) return

    this.inFlight.delete(ticket.sessionId)
    const session = this.sessions.get(ticket.sessionId)
    // The exact turn object also guards against a removed and re-created session.
    if (!session || session.turn !== probe.turn || probe.turn.stale) return

    const { turn } = probe
    const pricing = turn.profile.pricing
    const observedSpendUsd = result.usage && pricing ? computeTokenCostUsd(result.usage, pricing) : null
    // Even errors can be billed. Incomplete usage cannot release the quoted spend.
    turn.spendUsd += Math.max(probe.reservedSpendUsd, observedSpendUsd ?? 0)
    // Always refresh observed cached/uncached token counts from any billed probe
    // telemetry (including errors/aborts) so retries cannot underestimate cost.
    if (result.usage !== undefined) {
      turn.snapshot = { ...turn.snapshot, usage: { ...result.usage } }
    }
    const validTime = nonNegativeFinite(nowMs) && nowMs >= probe.ticket.startedAtMs
    if (result.status === 'success' && validTime) {
      turn.lastActivityMs = nowMs
      this.resetCircuit(ticket.sessionId)
    } else {
      session.failures++
      if (session.circuitOpenedAtMs !== null || session.failures >= this.config.circuitFailureThreshold) {
        session.circuitOpenedAtMs = validTime ? nowMs : probe.ticket.startedAtMs
      }
    }
  }

  exportState(): KeepaliveState {
    return {
      version: 1,
      config: this.getConfig(),
      locks: Array.from(this.locks, ([sessionId, lock]) => ({ sessionId, lock: { ...lock } })),
    }
  }

  importState(state: KeepaliveState): void {
    if (state.version !== 1) throw new RangeError('Unsupported keepalive state version')
    this.config = validateConfig({ ...DEFAULT_KEEPALIVE_CONFIG, ...state.config })
    this.locks.clear()
    for (const { sessionId, lock } of state.locks) this.setOvertimeLock(sessionId, lock)
  }

  private getOrCreateSession(sessionId: string): SessionState {
    let session = this.sessions.get(sessionId)
    if (!session) {
      session = { generating: false, failures: 0, circuitOpenedAtMs: null }
      this.sessions.set(sessionId, session)
    }
    return session
  }

  private hasOvertimeLock(sessionId: string, nowMs: number): boolean {
    const lock = this.locks.get(sessionId)
    return lock !== undefined && nonNegativeFinite(nowMs)
      && (lock.expiresAtMs === undefined || nowMs < lock.expiresAtMs)
  }

  private evaluateCandidate(sessionId: string, nowMs: number): SessionEvaluation {
    const session = this.sessions.get(sessionId)
    const turn = session?.turn
    const { focus } = this
    const focused = focus?.sessionId === sessionId && nonNegativeFinite(nowMs) && nowMs <= focus.expiresAtMs
    const overtimeLocked = this.hasOvertimeLock(sessionId, nowMs)
    const countdown = this.getSessionCountdown(sessionId, nowMs)
    const cachedTokens = turn ? resolveCachedTokens(turn.snapshot, turn.profile) : null
    const openedAtMs = session?.circuitOpenedAtMs ?? null
    let circuitStatus: KeepaliveCircuitStatus = 'closed'
    if (openedAtMs !== null) {
      circuitStatus = nowMs - openedAtMs >= this.config.circuitCooldownMs ? 'half-open' : 'open'
    }
    const evaluation = {
      ...countdown,
      sessionId,
      generation: turn?.snapshot.generation ?? null,
      focused,
      overtimeLocked,
      cachedTokens,
      consecutiveCount: turn?.consecutiveCount ?? 0,
      circuitStatus,
    }
    const blocked = (reason: SessionBlockReason): SessionEvaluation => ({
      ...evaluation, reason, eligible: false, economics: null,
    })

    if (!turn) return blocked('no-snapshot')
    if (session.generating) return blocked('generating')
    if (this.inFlight.has(sessionId)) return blocked('in-flight')
    if (!nonNegativeFinite(nowMs)) return blocked('invalid-input')
    if (turn.stale || !nonNegativeFinite(turn.lastActivityMs) || nowMs < turn.lastActivityMs) {
      return blocked('stale-snapshot')
    }
    if (cachedTokens === null || cachedTokens < this.config.minCachedTokens) return blocked('insufficient-cache')

    const { profile } = turn
    if (!overtimeLocked) {
      if (!profile.autoKeepaliveDefault || profile.ttlKind === 'long-opaque') return blocked('auto-disabled')
      if (!focused) return blocked('focus-required')
    }

    const { dueAtMs, expiresAtMs } = countdown
    if (dueAtMs === null) return blocked('unknown-ttl')
    if (expiresAtMs !== null && nowMs >= expiresAtMs) return blocked('cache-expired')
    if (nowMs < dueAtMs) return blocked('not-due')
    if (circuitStatus === 'open') return blocked('circuit-open')

    const economics = evaluateKeepaliveEconomics(cachedTokens, turn.consecutiveCount, profile, {
      ...this.config,
      uncachedTokens: profile.family === 'openai' ? 0 : turn.snapshot.usage?.inputTokens,
      priorSpendUsd: turn.spendUsd,
    })
    return { ...evaluation, economics, eligible: economics.allowed, reason: economics.reason === 'allowed' ? null : economics.reason }
  }
}
