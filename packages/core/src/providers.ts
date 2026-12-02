import type {
  ProviderFamily,
  ProviderProfile,
  ProviderProfileOverride,
  TokenPricing,
  TokenUsage,
} from './types.js'

const DEEPSEEK_PRICING = 'https://api-docs.deepseek.com/quick_start/pricing/'
const DEEPSEEK_RETIREMENT = 'https://api-docs.deepseek.com/news/news260424/'
const ANTHROPIC_PRICING = 'https://platform.claude.com/docs/en/about-claude/pricing'
const OPENAI_MODELS = 'https://developers.openai.com/api/docs/models/'

function prices(inputRate: number, outputRate: number, cacheReadRate: number, cacheWriteRate = inputRate): TokenPricing {
  return { inputRate, outputRate, cacheReadRate, cacheWriteRate }
}

type PriceRow = readonly [TokenPricing, ...string[]]

function priceTable(rows: readonly PriceRow[]): ReadonlyMap<string, TokenPricing> {
  const table = new Map<string, TokenPricing>()
  for (const [pricing, ...models] of rows) {
    for (const model of models) table.set(model, pricing)
  }
  return table
}

// First-party DeepSeek peak list prices. The same models also have off-peak rates.
const deepseekPrices = priceTable([
  [prices(0.30, 1.20, 0.006), 'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'],
  [prices(1.32, 3.96, 0.044), 'deepseek-v4-pro'],
])

function claudePrices(inputRate: number, outputRate: number): TokenPricing {
  return prices(inputRate, outputRate, inputRate / 10, inputRate * 1.25)
}

// Published standard prices for the 5-minute Messages API tier and explicit aliases.
const anthropicPrices = priceTable([
  [claudePrices(0.25, 1.25), 'claude-3-haiku', 'claude-3-haiku-20240307'],
  [claudePrices(0.80, 4), 'claude-3-5-haiku', 'claude-3-5-haiku-latest', 'claude-3-5-haiku-20241022'],
  [claudePrices(1, 5), 'claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
  [claudePrices(3, 15), 'claude-3-sonnet', 'claude-3-sonnet-20240229',
    'claude-3-5-sonnet-latest', 'claude-3-5-sonnet-20240620', 'claude-3-5-sonnet-20241022',
    'claude-3-7-sonnet-latest', 'claude-3-7-sonnet-20250219', 'claude-sonnet-4', 'claude-sonnet-4-20250514',
    'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-6'],
  [claudePrices(5, 25), 'claude-opus-4-5', 'claude-opus-4-5-20251101', 'claude-opus-4-6',
    'claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5'],
  [claudePrices(15, 75), 'claude-3-opus', 'claude-3-opus-latest', 'claude-3-opus-20240229',
    'claude-opus-4', 'claude-opus-4-20250514', 'claude-opus-4-1', 'claude-opus-4-1-20250805'],
  [claudePrices(2, 10), 'claude-sonnet-5'],
  [claudePrices(10, 50), 'claude-fable-5', 'claude-mythos-5'],
])

// Standard text-token list prices. Snapshots are explicit because a family name
// alone doesn't verify the billing for a dated, fine-tuned, or specialized model.
const openaiPrices = priceTable([
  [prices(2.50, 10, 1.25), 'gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20'],
  [prices(0.15, 0.60, 0.075), 'gpt-4o-mini', 'gpt-4o-mini-2024-07-18'],
  [prices(2, 8, 0.50), 'gpt-4.1', 'gpt-4.1-2025-04-14', 'o3', 'o3-2025-04-16'],
  [prices(0.40, 1.60, 0.10), 'gpt-4.1-mini', 'gpt-4.1-mini-2025-04-14'],
  [prices(0.10, 0.40, 0.025), 'gpt-4.1-nano', 'gpt-4.1-nano-2025-04-14'],
  [prices(1.25, 10, 0.125), 'gpt-5', 'gpt-5-2025-08-07', 'gpt-5-chat-latest',
    'gpt-5-codex', 'gpt-5.1', 'gpt-5.1-2025-11-13', 'gpt-5.1-chat-latest',
    'gpt-5.1-codex', 'gpt-5.1-codex-max'],
  [prices(0.25, 2, 0.025), 'gpt-5-mini', 'gpt-5-mini-2025-08-07', 'gpt-5.1-codex-mini'],
  [prices(0.05, 0.40, 0.005), 'gpt-5-nano', 'gpt-5-nano-2025-08-07'],
  [prices(1.75, 14, 0.175), 'gpt-5.2', 'gpt-5.2-2025-12-11', 'gpt-5.2-chat-latest',
    'gpt-5.2-codex', 'gpt-5.3-chat-latest', 'gpt-5.3-codex'],
  [prices(2.50, 15, 0.25), 'gpt-5.4', 'gpt-5.4-2026-03-05'],
  [prices(0.75, 4.50, 0.075), 'gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17'],
  [prices(0.20, 1.25, 0.02), 'gpt-5.4-nano', 'gpt-5.4-nano-2026-03-17'],
  [prices(5, 30, 0.50), 'gpt-5.5', 'gpt-5.5-2026-04-23'],
  [prices(15, 60, 7.50), 'o1', 'o1-2024-12-17'],
  [prices(1.10, 4.40, 0.55), 'o1-mini', 'o1-mini-2024-09-12', 'o3-mini', 'o3-mini-2025-01-31'],
  [prices(1.10, 4.40, 0.275), 'o4-mini', 'o4-mini-2025-04-16'],
])

type ProfileDefaults = Pick<ProviderProfile, 'ttlKind' | 'ttlMs' | 'autoKeepaliveDefault'
  | 'breakpointStyle' | 'maxBreakpoints' | 'keepaliveReplayMode'>

const profileDefaults: Record<ProviderFamily, ProfileDefaults> = {
  deepseek: {
    ttlKind: 'long-opaque',
    ttlMs: null,
    autoKeepaliveDefault: false,
    breakpointStyle: 'implicit-prefix',
    maxBreakpoints: 0,
    keepaliveReplayMode: 'exact-replay',
  },
  anthropic: {
    ttlKind: 'sliding',
    ttlMs: 300_000,
    autoKeepaliveDefault: true,
    breakpointStyle: 'anthropic-cache-control',
    maxBreakpoints: 4,
    keepaliveReplayMode: 'exact-replay',
  },
  openai: {
    ttlKind: 'sliding',
    ttlMs: 300_000,
    autoKeepaliveDefault: true,
    breakpointStyle: 'implicit-prefix',
    maxBreakpoints: 0,
    keepaliveReplayMode: 'exact-replay',
  },
  'custom-relay': {
    ttlKind: 'unknown',
    ttlMs: null,
    autoKeepaliveDefault: false,
    breakpointStyle: 'none',
    maxBreakpoints: 0,
    keepaliveReplayMode: 'exact-replay',
  },
}

function providerFamily(provider: string, model: string): ProviderFamily {
  // A recognizable model name on a different route does not verify its price.
  switch (provider) {
    case 'deepseek':
    case 'deepseek-account':
    case 'deepseek-official':
    case 'deepseek official':
    case 'api.deepseek.com':
      if (model.startsWith('deepseek-')) return 'deepseek'
      break
    case 'anthropic':
    case 'api.anthropic.com':
      if (model.startsWith('claude-')) return 'anthropic'
      break
    case 'openai':
    case 'api.openai.com':
      if (/^(?:gpt-4o|gpt-4\.1|gpt-5|o1|o3|o4)/.test(model)) return 'openai'
      break
  }
  return 'custom-relay'
}

type PricingDetails = Pick<ProviderProfile, 'pricing' | 'pricingSource' | 'verified'
  | 'pricingNote' | 'pricingUrl'>

function officialPricing(pricing: TokenPricing | undefined, pricingUrl: string, pricingNote?: string): PricingDetails {
  return {
    pricing: pricing ? { ...pricing } : null,
    pricingSource: pricing ? 'official' : 'unverified',
    verified: pricing !== undefined,
    pricingUrl,
    pricingNote,
  }
}

function resolveBuiltInPricing(family: ProviderFamily, model: string): PricingDetails {
  switch (family) {
    case 'deepseek': {
      if (model === 'deepseek-chat' || model === 'deepseek-reasoner') {
        return officialPricing(undefined, DEEPSEEK_RETIREMENT, 'Retired first-party model ID.')
      }
      const peak = deepseekPrices.get(model)
      // DeepSeek publishes separate peak and half-price off-peak tiers, so peak
      // list prices are advisory estimates until the active billing tier is confirmed.
      return {
        pricing: peak ? { ...peak } : null,
        pricingSource: 'unverified',
        verified: false,
        pricingUrl: DEEPSEEK_PRICING,
        pricingNote: peak
          ? 'Published peak USD estimate; off-peak rates are 50% off. Supply a user override for exact billing.'
          : 'Unverified first-party DeepSeek model ID.',
      }
    }
    case 'anthropic':
      return officialPricing(anthropicPrices.get(model), ANTHROPIC_PRICING,
        'Standard Messages API rates for 5-minute writes.')
    case 'openai':
      return officialPricing(openaiPrices.get(model), OPENAI_MODELS + encodeURIComponent(model),
        'Standard text-token rates for the implicit-prefix profile.')
    case 'custom-relay':
      return { pricing: null, pricingSource: 'unknown', verified: false }
  }
}

function nonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0
}

function validPricing(pricing: TokenPricing): boolean {
  return nonNegativeFinite(pricing.inputRate)
    && nonNegativeFinite(pricing.outputRate)
    && nonNegativeFinite(pricing.cacheReadRate)
    && nonNegativeFinite(pricing.cacheWriteRate)
}

/** An unconfirmed rate sheet can be displayed but cannot authorize spending. */
export function hasVerifiedPricing(profile: ProviderProfile | undefined): profile is ProviderProfile & {
  readonly pricing: TokenPricing
  readonly verified: true
} {
  return profile?.verified === true
    && (profile.pricingSource === 'official' || profile.pricingSource === 'user-override')
    && profile.pricing !== null && validPricing(profile.pricing)
}

function matchesSelector(value: string, selector: string | undefined): boolean {
  if (selector === undefined) return true
  const pattern = selector.trim().toLowerCase()
  if (!pattern.includes('*')) return value === pattern
  const components = pattern.split(/\*+/)
  const prefix = components.shift() ?? ''
  const suffix = components.pop() ?? ''
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false
  let offset = prefix.length
  const end = value.length - suffix.length
  for (const component of components) {
    const found = value.indexOf(component, offset)
    if (found === -1 || found + component.length > end) return false
    offset = found + component.length
  }
  return offset <= end
}

function specificity(override: ProviderProfileOverride): readonly [number, number, number] {
  let exact = 0
  let constrained = 0
  let literals = 0
  for (const selector of [override.provider, override.model]) {
    if (selector === undefined) continue
    const pattern = selector.trim()
    const literalLength = pattern.replaceAll('*', '').length
    if (!pattern.includes('*')) exact++
    if (literalLength > 0 || pattern === '') constrained++
    literals += literalLength
  }
  return [exact, constrained, literals]
}

function applyOverride(profile: ProviderProfile, override: ProviderProfileOverride): ProviderProfile {
  let ttlKind = override.ttlKind ?? profile.ttlKind
  if (override.ttlKind === undefined && override.ttlMs !== undefined) {
    if (override.ttlMs !== null) ttlKind = 'sliding'
    else if (ttlKind === 'sliding') ttlKind = 'unknown'
  }
  if (override.ttlMs != null && (!Number.isSafeInteger(override.ttlMs) || override.ttlMs <= 0)) {
    throw new RangeError('Provider override ttlMs must be a positive integer or null')
  }
  const ttlMs = ttlKind === 'sliding' ? override.ttlMs ?? profile.ttlMs : null
  if (ttlKind === 'sliding' && ttlMs === null) {
    throw new RangeError('A sliding provider override requires ttlMs')
  }

  const breakpointStyle = override.breakpointStyle ?? profile.breakpointStyle
  const maxBreakpoints = override.maxBreakpoints
    ?? (profile.breakpointStyle === breakpointStyle ? profile.maxBreakpoints : 4)
  if (!Number.isSafeInteger(maxBreakpoints) || maxBreakpoints < 0) {
    throw new RangeError('Provider override maxBreakpoints must be a non-negative integer')
  }
  const probeInputTokens = override.probeInputTokens ?? profile.probeInputTokens
  if (probeInputTokens !== undefined && (!Number.isSafeInteger(probeInputTokens) || probeInputTokens < 0)) {
    throw new RangeError('Provider override probeInputTokens must be a non-negative integer')
  }

  const pricing = override.pricing === undefined ? profile.pricing : override.pricing
  if (pricing !== null && !validPricing(pricing)) {
    throw new RangeError('Provider pricing rates must all be finite and non-negative')
  }
  const hasNewPricing = override.pricing !== undefined
  const verified = pricing !== null && (override.verified ?? (hasNewPricing || profile.verified))
  let pricingSource = profile.pricingSource
  if (pricing === null) pricingSource = 'unknown'
  else if (!verified) pricingSource = 'unverified'
  else if (hasNewPricing || !profile.verified) pricingSource = 'user-override'

  return {
    ...profile,
    ttlKind,
    ttlMs,
    autoKeepaliveDefault: override.autoKeepaliveDefault ?? profile.autoKeepaliveDefault,
    breakpointStyle,
    maxBreakpoints: breakpointStyle === 'anthropic-cache-control' ? Math.min(4, maxBreakpoints) : 0,
    keepaliveReplayMode: override.keepaliveReplayMode ?? profile.keepaliveReplayMode,
    probeInputTokens,
    pricing: pricing === null ? null : { ...pricing },
    pricingSource,
    verified,
    pricingUrl: hasNewPricing ? undefined : profile.pricingUrl,
    pricingNote: hasNewPricing ? undefined : profile.pricingNote,
  }
}

/** Resolve a route without inferring official pricing from a relay's model name. */
export function resolveProviderProfile(
  provider: string,
  model: string,
  overrides: readonly ProviderProfileOverride[] = [],
): ProviderProfile {
  const providerId = provider.trim().toLowerCase()
  const modelId = model.trim().toLowerCase()
  const family = providerFamily(providerId, modelId)
  const profile: ProviderProfile = {
    provider,
    model,
    family,
    ...profileDefaults[family],
    ...resolveBuiltInPricing(family, modelId),
  }
  const matching = overrides
    .filter(override => matchesSelector(providerId, override.provider) && matchesSelector(modelId, override.model))
    .map(override => ({ override, rank: specificity(override) }))
    .sort((left, right) => left.rank[0] - right.rank[0] || left.rank[1] - right.rank[1]
      || left.rank[2] - right.rank[2])
  return matching.reduce((resolved, { override }) => applyOverride(resolved, override), profile)
}

/** DSH's provider-reported hit rate. A missing cache-read field means unknown. */
export function computeProviderHitRate(usage?: TokenUsage): number | null {
  const read = usage?.cacheReadTokens
  if (read === undefined || usage === undefined) return null
  const write = usage.cacheWriteTokens ?? 0
  const input = usage.inputTokens
  if (![input, read, write].every(nonNegativeFinite)) return null
  const total = input + read + write
  return total > 0 && Number.isFinite(total) ? read / total : null
}

/**
 * Cost of the reported token buckets in USD. Optional cache buckets contribute
 * zero when absent. Callers evaluating accounting completeness keep that
 * absence separately from the subtotal, as with computeProviderHitRate.
 */
export function computeTokenCostUsd(usage: TokenUsage, pricing: TokenPricing): number | null {
  const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage
  if (!validPricing(pricing) || ![inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every(nonNegativeFinite)) {
    return null
  }
  const subtotal = inputTokens * pricing.inputRate + outputTokens * pricing.outputRate
    + cacheReadTokens * pricing.cacheReadRate + cacheWriteTokens * pricing.cacheWriteRate
  return Number.isFinite(subtotal) ? subtotal / 1_000_000 : null
}
