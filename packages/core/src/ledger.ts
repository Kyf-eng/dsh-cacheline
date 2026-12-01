import { computeProviderHitRate, computeTokenCostUsd } from './providers.js'
import type {
  Attribution,
  BlameReport,
  ContributorHealth,
  HealthGrade,
  LedgerProbeInput,
  LedgerState,
  LedgerSummary,
  LedgerTotalsState,
  LedgerUsageInput,
  LedgerUsageTotals,
  TokenUsage,
} from './types.js'

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] }
type UsageTotals = Mutable<LedgerUsageTotals>
type Totals = Mutable<LedgerTotalsState> & { turnUsage: UsageTotals; probeUsage: UsageTotals }
type ContributorTotals = Mutable<LedgerState['contributors'][number]>

const TOKENS_PER_MILLION = 1_000_000

function emptyUsageTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null }
}

function emptyLedgerTotals(): Totals {
  return {
    turns: 0,
    probes: 0,
    unreportedTurns: 0,
    unreportedWriteTurns: 0,
    unpricedTurns: 0,
    unpricedProbes: 0,
    turnUsage: emptyUsageTotals(),
    probeUsage: emptyUsageTotals(),
    reportedInputTokens: 0,
    latestTurnHitRate: null,
    readDiscountUsd: 0,
    writePremiumUsd: 0,
    keepaliveSpendUsd: 0,
    incompleteSavingsTurns: 0,
  }
}

function isTokenCount(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0
}

function addUsage(totals: UsageTotals, usage: TokenUsage, includeCacheReads = true): void {
  if (isTokenCount(usage.inputTokens)) totals.inputTokens += usage.inputTokens
  if (isTokenCount(usage.outputTokens)) totals.outputTokens += usage.outputTokens
  if (includeCacheReads && isTokenCount(usage.cacheReadTokens)) {
    totals.cacheReadTokens = (totals.cacheReadTokens ?? 0) + usage.cacheReadTokens
  }
  if (isTokenCount(usage.cacheWriteTokens)) {
    totals.cacheWriteTokens = (totals.cacheWriteTokens ?? 0) + usage.cacheWriteTokens
  }
}

function reportedInputTotal(usage: TokenUsage | undefined): number | null {
  if (usage === undefined) return null
  const { inputTokens, cacheReadTokens, cacheWriteTokens = 0 } = usage
  if (![inputTokens, cacheReadTokens, cacheWriteTokens].every(isTokenCount) || cacheReadTokens === undefined) {
    return null
  }
  const total = inputTokens + cacheReadTokens + cacheWriteTokens
  return Number.isFinite(total) ? total : null
}

function copyTotals(totals: LedgerTotalsState): Totals {
  return { ...totals, turnUsage: { ...totals.turnUsage }, probeUsage: { ...totals.probeUsage } }
}

function copyContributor(contributor: LedgerState['contributors'][number]): ContributorTotals {
  return { ...contributor, attribution: { ...contributor.attribution } }
}

function contributorKey({ kind, sourcePlugin, sectionName, sourceKind, label }: Attribution): string {
  return JSON.stringify([kind, sourcePlugin, sectionName, sourceKind, label])
}

/** Grade by the more severe of the invalidation rate and accumulated waste. */
export function computeContributorGrade({
  comparedTurns,
  invalidations,
  estimatedWastedTokens,
  wastedBytes,
}: Pick<ContributorHealth, 'comparedTurns' | 'invalidations' | 'estimatedWastedTokens' | 'wastedBytes'>): HealthGrade {
  if (invalidations === 0) return 'A'
  const rate = invalidations / Math.max(comparedTurns, 1)
  // Recurrence alone reaches D after two invalidations and F after three.
  if ((invalidations >= 3 && rate >= 0.5) || estimatedWastedTokens >= 50_000 || wastedBytes >= 200_000) return 'F'
  if ((invalidations >= 2 && rate >= 0.25) || estimatedWastedTokens >= 10_000 || wastedBytes >= 40_000) return 'D'
  if (rate >= 0.1 || estimatedWastedTokens >= 1_000 || wastedBytes >= 4_000) return 'C'
  return 'B'
}

/** Convert stored counters into a detached, display-ready summary. */
export function summarizeLedgerTotals(state: LedgerTotalsState): LedgerSummary {
  const { reportedInputTokens, incompleteSavingsTurns, ...totals } = copyTotals(state)
  const readTokens = totals.turnUsage.cacheReadTokens
  const observedHitRate = reportedInputTokens > 0 && Number.isFinite(reportedInputTokens) && readTokens !== null
    ? readTokens / reportedInputTokens
    : null
  const accountedNetSavingsUsd = totals.readDiscountUsd - totals.writePremiumUsd - totals.keepaliveSpendUsd
  return {
    ...totals,
    observedHitRate,
    accountedNetSavingsUsd,
    netSavingsUsd: incompleteSavingsTurns === 0 && totals.unpricedProbes === 0 ? accountedNetSavingsUsd : null,
  }
}

export class CachelineLedger {
  #global = emptyLedgerTotals()
  #sessions = new Map<string, Totals>()
  #contributors = new Map<string, ContributorTotals>()

  recordTurn({ sessionId, usage, profile }: LedgerUsageInput): void {
    const reportedInputTokens = reportedInputTotal(usage)
    const latestTurnHitRate = computeProviderHitRate(usage)
    const readTokens = usage?.cacheReadTokens
    const writeTokens = usage?.cacheWriteTokens
    const pricing = profile?.pricing
    const writeDiffersFromInput = pricing != null && pricing.cacheWriteRate !== pricing.inputRate
    const unreportedWrite = writeDiffersFromInput && !isTokenCount(writeTokens)
    const verifiedPricing = profile?.verified ? pricing : null
    const readDiscountUsd = verifiedPricing && isTokenCount(readTokens)
      ? ((verifiedPricing.inputRate - verifiedPricing.cacheReadRate) * readTokens) / TOKENS_PER_MILLION
      : null
    const writePremiumUsd = verifiedPricing && isTokenCount(writeTokens)
      ? ((verifiedPricing.cacheWriteRate - verifiedPricing.inputRate) * writeTokens) / TOKENS_PER_MILLION
      : null
    const hasReadDiscount = readDiscountUsd !== null && Number.isFinite(readDiscountUsd)
    const hasWritePremium = writePremiumUsd !== null && Number.isFinite(writePremiumUsd)

    for (const totals of this.#totalsForSession(sessionId)) {
      totals.turns++
      totals.latestTurnHitRate = latestTurnHitRate
      if (usage !== undefined) addUsage(totals.turnUsage, usage, reportedInputTokens !== null)
      if (reportedInputTokens === null) totals.unreportedTurns++
      else totals.reportedInputTokens += reportedInputTokens
      if (unreportedWrite) totals.unreportedWriteTurns++
      if (!verifiedPricing) totals.unpricedTurns++
      if (hasReadDiscount) totals.readDiscountUsd += readDiscountUsd
      if (hasWritePremium) totals.writePremiumUsd += writePremiumUsd
      if (!hasReadDiscount || ((writeDiffersFromInput || writeTokens !== undefined) && !hasWritePremium)) {
        totals.incompleteSavingsTurns++
      }
    }
  }

  recordProbe({ sessionId, usage, profile, billedSpendUsd }: LedgerProbeInput): void {
    const hasSettledSpend = billedSpendUsd !== undefined
    const settledSpendUsd = hasSettledSpend
      ? (Number.isFinite(billedSpendUsd) && billedSpendUsd >= 0 ? billedSpendUsd : null)
      : null
    const verifiedPricing = profile?.verified && profile.pricing ? profile.pricing : null
    const computedSpendUsd = !hasSettledSpend && usage && verifiedPricing
      ? computeTokenCostUsd(usage, verifiedPricing)
      : null
    const spendUsd = hasSettledSpend ? settledSpendUsd : computedSpendUsd
    // Routes that bill cache writes separately (non-OpenAI routes with nonzero
    // write rate) require cacheWriteTokens to prove probe spend completeness.
    const requiresWriteBucket = verifiedPricing !== null
      && verifiedPricing.cacheWriteRate > 0
      && profile?.family !== 'openai'
    const usageCompleteForProbe = usage !== undefined
      && isTokenCount(usage.inputTokens)
      && isTokenCount(usage.outputTokens)
      && isTokenCount(usage.cacheReadTokens)
      && (!requiresWriteBucket || isTokenCount(usage.cacheWriteTokens))
    const spendComplete = hasSettledSpend
      ? settledSpendUsd !== null
      : (computedSpendUsd !== null && Number.isFinite(computedSpendUsd) && usageCompleteForProbe)

    for (const totals of this.#totalsForSession(sessionId)) {
      totals.probes++
      if (usage !== undefined) addUsage(totals.probeUsage, usage)
      if (spendUsd !== null && Number.isFinite(spendUsd)) totals.keepaliveSpendUsd += spendUsd
      if (!spendComplete) totals.unpricedProbes++
    }
  }

  recordBlame(report: BlameReport): void {
    // Switching models or providers invalidates prefixes by design and must not
    // penalize healthy prompt contributors.
    if (!report.sameRoute) return
    // A comparison may list several spans from the same contributor.
    const observed = new Map(report.contributors.map(attribution => [contributorKey(attribution), attribution] as const))
    let culpritKey: string | null = null
    if (report.culprit !== null && report.firstDifferenceByte !== null) {
      const { attribution } = report.culprit
      culpritKey = contributorKey(attribution)
      observed.set(culpritKey, attribution)
    }

    for (const [key, attribution] of observed) {
      let contributor = this.#contributors.get(key)
      if (contributor === undefined) {
        contributor = {
          attribution: { ...attribution },
          comparedTurns: 0,
          invalidations: 0,
          wastedBytes: 0,
          estimatedWastedTokens: 0,
          estimatedWastedUsd: null,
        }
        this.#contributors.set(key, contributor)
      }
      contributor.comparedTurns++
      if (key !== culpritKey) continue
      contributor.invalidations++
      contributor.wastedBytes += report.wastedBytes
      contributor.estimatedWastedTokens += report.estimatedWastedTokens
      // Sum available estimates and preserve null until an estimate is reported.
      if (report.estimatedWastedUsd !== null) {
        contributor.estimatedWastedUsd = (contributor.estimatedWastedUsd ?? 0) + report.estimatedWastedUsd
      }
    }
  }

  getSessionSummary(sessionId: string): LedgerSummary {
    return summarizeLedgerTotals(this.#sessions.get(sessionId) ?? emptyLedgerTotals())
  }

  /** Return cumulative accounting across sessions since the last full reset. */
  getGlobalSummary(): LedgerSummary {
    return summarizeLedgerTotals(this.#global)
  }

  getHealthBoard(): ContributorHealth[] {
    return Array.from(this.#contributors.values(), contributor => ({
      ...copyContributor(contributor),
      grade: computeContributorGrade(contributor),
    })).sort((left, right) => right.invalidations - left.invalidations
      || right.estimatedWastedTokens - left.estimatedWastedTokens
      || right.wastedBytes - left.wastedBytes)
  }

  listSessionIds(): string[] {
    return [...this.#sessions.keys()]
  }

  resetSession(sessionId: string): void {
    this.#sessions.delete(sessionId)
  }

  resetAll(): void {
    this.#global = emptyLedgerTotals()
    this.#sessions.clear()
    this.#contributors.clear()
  }

  exportState(): LedgerState {
    return {
      version: 1,
      global: copyTotals(this.#global),
      sessions: Array.from(this.#sessions, ([sessionId, totals]) => ({ sessionId, totals: copyTotals(totals) })),
      contributors: Array.from(this.#contributors.values(), copyContributor),
    }
  }

  importState(state: LedgerState): void {
    if (state.version !== 1) throw new RangeError(`Unsupported ledger state version: ${state.version}`)

    const global = copyTotals(state.global)
    const sessions = new Map(state.sessions.map(({ sessionId, totals }) => [sessionId, copyTotals(totals)] as const))
    const contributors = new Map(state.contributors.map(contributor => [
      contributorKey(contributor.attribution),
      copyContributor(contributor),
    ] as const))
    this.#global = global
    this.#sessions = sessions
    this.#contributors = contributors
  }

  #totalsForSession(sessionId: string): [Totals, Totals] {
    let totals = this.#sessions.get(sessionId)
    if (totals === undefined) {
      totals = emptyLedgerTotals()
      this.#sessions.set(sessionId, totals)
    }
    return [this.#global, totals]
  }
}
