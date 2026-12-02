import type { BreakpointStyle, KeepaliveConfig, KeepaliveReplayMode, ProviderProfileOverride, TtlKind } from '@dsh-cacheline/core'

// Draft validation (mirrors `src/host/storage.ts` and the core keepalive config checks)

export const KEEPALIVE_CONFIG_KEYS = [
  'minCachedTokens',
  'maxConsecutiveKeepalives',
  'maxConcurrentSessions',
  'maxSpendRatio',
  'keepaliveLeadMs',
  'opaqueProbeIntervalMs',
  'circuitFailureThreshold',
  'circuitCooldownMs',
] as const satisfies readonly (keyof KeepaliveConfig)[]

// Compile-time guard: the list above must name every KeepaliveConfig key.
type MissingKeepaliveKey = Exclude<keyof KeepaliveConfig, (typeof KEEPALIVE_CONFIG_KEYS)[number]>
const _keepaliveKeysComplete: [MissingKeepaliveKey] extends [never] ? true : never = true
void _keepaliveKeysComplete

export type KeepaliveConfigKey = (typeof KEEPALIVE_CONFIG_KEYS)[number]

export const KEEPALIVE_INTEGER_KEYS: ReadonlySet<KeepaliveConfigKey> = new Set([
  'maxConsecutiveKeepalives',
  'maxConcurrentSessions',
  'circuitFailureThreshold',
])

export type KeepaliveDraft = { readonly [K in KeepaliveConfigKey]: string }

export type DraftFieldError =
  | 'required' | 'number' | 'non-negative' | 'integer' | 'positive-integer' | 'ttl-required' | 'invalid'

export type KeepaliveDraftResult =
  | { readonly ok: true; readonly config: KeepaliveConfig; readonly patch: Partial<KeepaliveConfig> }
  | { readonly ok: false; readonly errors: Partial<Record<KeepaliveConfigKey, DraftFieldError>> }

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
  return Object.keys(value).every((field) => fields.includes(field))
}

/** Same rules as the host's persisted-config check and `KeepaliveCoordinator.updateConfig`. */
export function isValidKeepaliveConfig(value: unknown): value is KeepaliveConfig {
  return isRecord(value)
    && KEEPALIVE_CONFIG_KEYS.every((key) => isNonNegativeNumber(value[key]))
    && Number.isSafeInteger(value.maxConsecutiveKeepalives)
    && Number.isSafeInteger(value.maxConcurrentSessions)
    && Number.isSafeInteger(value.circuitFailureThreshold)
}

export function keepaliveDraftFrom(config: KeepaliveConfig): KeepaliveDraft {
  const draft = {} as Record<KeepaliveConfigKey, string>
  for (const key of KEEPALIVE_CONFIG_KEYS) draft[key] = String(config[key])
  return draft
}

function parseDraftNumber(text: string, integer: boolean): number | DraftFieldError {
  const trimmed = text.trim()
  if (trimmed === '') return 'required'
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return 'number'
  if (value < 0) return 'non-negative'
  if (integer && !Number.isSafeInteger(value)) return 'integer'
  return value
}

/** Validates every field and returns only the keys that differ from `current`. */
export function validateKeepaliveDraft(draft: KeepaliveDraft, current: KeepaliveConfig): KeepaliveDraftResult {
  const errors: Partial<Record<KeepaliveConfigKey, DraftFieldError>> = {}
  const config = { ...current } as Record<KeepaliveConfigKey, number>
  const patch: Partial<Record<KeepaliveConfigKey, number>> = {}
  for (const key of KEEPALIVE_CONFIG_KEYS) {
    const parsed = parseDraftNumber(draft[key], KEEPALIVE_INTEGER_KEYS.has(key))
    if (typeof parsed === 'string') {
      errors[key] = parsed
      continue
    }
    config[key] = parsed
    if (!Object.is(parsed, current[key])) patch[key] = parsed
  }
  if (Object.keys(errors).length > 0 || !isValidKeepaliveConfig(config)) return { ok: false, errors }
  return { ok: true, config, patch }
}

function isPricing(value: unknown): boolean {
  return isRecord(value)
    && hasOnlyFields(value, 'inputRate', 'outputRate', 'cacheReadRate', 'cacheWriteRate')
    && [value.inputRate, value.outputRate, value.cacheReadRate, value.cacheWriteRate].every(isNonNegativeNumber)
}

/** Client mirror of the host's strict `isValidProviderOverride` (`src/host/storage.ts`). */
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
  if (ttlKind === 'sliding' && (ttlMs === undefined || ttlMs === null)) return false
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

export interface PricingDraft {
  readonly inputRate: string
  readonly outputRate: string
  readonly cacheReadRate: string
  readonly cacheWriteRate: string
}

/** `inherit` omits the field, `clear` sends an explicit `null`, `set` sends the typed value. */
export type TriState = 'inherit' | 'clear' | 'set'

/** `inherit` omits `verified` (core then follows the pricing source); the others send it explicitly. */
export type VerifiedDraft = 'inherit' | 'true' | 'false'

/** Editable row; empty strings mean "leave unset" so the override only patches what the user typed. */
export interface ProviderOverrideDraft {
  readonly key: string
  /** The host override this row was loaded from: saved verbatim while the row is untouched. */
  readonly source?: ProviderProfileOverride
  readonly provider: string
  readonly model: string
  readonly ttlKind: '' | TtlKind
  readonly ttlMode: TriState
  readonly ttlMs: string
  readonly autoKeepaliveDefault: '' | 'on' | 'off'
  readonly breakpointStyle: '' | BreakpointStyle
  readonly maxBreakpoints: string
  readonly keepaliveReplayMode: '' | KeepaliveReplayMode
  readonly probeInputTokens: string
  readonly pricingMode: TriState
  readonly pricing: PricingDraft
  /** Choosing custom prices turns `inherit` into an explicit `false`, so they never authorize spend unchecked. */
  readonly verified: VerifiedDraft
}

export type ProviderOverrideField =
  | Exclude<keyof ProviderOverrideDraft, 'key' | 'pricing' | 'ttlMode' | 'pricingMode' | 'verified'>
  | `pricing.${keyof PricingDraft}`

export type ProviderOverrideResult =
  | { readonly ok: true; readonly value: ProviderProfileOverride }
  | { readonly ok: false; readonly errors: Partial<Record<ProviderOverrideField, DraftFieldError>> }

const numberText = (value: number | null | undefined): string => (value === undefined || value === null ? '' : String(value))

const triStateOf = (value: unknown): TriState => (value === undefined ? 'inherit' : value === null ? 'clear' : 'set')

/** Core's verification of the row (`resolveProviderProfile`); `null` when it follows the built-in profile. */
export function draftVerification(draft: ProviderOverrideDraft): boolean | null {
  if (draft.verified !== 'inherit') return draft.verified === 'true'
  return draft.pricingMode === 'inherit' ? null : draft.pricingMode === 'set'
}

export function emptyPricingDraft(): PricingDraft {
  return { inputRate: '', outputRate: '', cacheReadRate: '', cacheWriteRate: '' }
}

export function overrideToDraft(override: ProviderProfileOverride, key: string, source: boolean = true): ProviderOverrideDraft {
  return {
    key,
    ...(source ? { source: override } : {}),
    provider: override.provider ?? '',
    model: override.model ?? '',
    ttlKind: override.ttlKind ?? '',
    ttlMode: triStateOf(override.ttlMs),
    ttlMs: numberText(override.ttlMs),
    autoKeepaliveDefault: override.autoKeepaliveDefault === undefined ? '' : override.autoKeepaliveDefault ? 'on' : 'off',
    breakpointStyle: override.breakpointStyle ?? '',
    maxBreakpoints: numberText(override.maxBreakpoints),
    keepaliveReplayMode: override.keepaliveReplayMode ?? '',
    probeInputTokens: numberText(override.probeInputTokens),
    pricingMode: triStateOf(override.pricing),
    pricing: override.pricing
      ? {
          inputRate: String(override.pricing.inputRate),
          outputRate: String(override.pricing.outputRate),
          cacheReadRate: String(override.pricing.cacheReadRate),
          cacheWriteRate: String(override.pricing.cacheWriteRate),
        }
      : emptyPricingDraft(),
    verified: override.verified === undefined ? 'inherit' : override.verified ? 'true' : 'false',
  }
}

export function emptyOverrideDraft(key: string): ProviderOverrideDraft {
  return overrideToDraft({}, key, false)
}

export function validateProviderOverride(draft: ProviderOverrideDraft): ProviderOverrideResult {
  const { source } = draft
  // An untouched row round-trips exactly as the host stored it (field presence included).
  if (source !== undefined && isValidProviderOverride(source)
    && JSON.stringify(draft) === JSON.stringify(overrideToDraft(source, draft.key))) return { ok: true, value: source }
  const errors: Partial<Record<ProviderOverrideField, DraftFieldError>> = {}
  const value: Record<string, unknown> = {}
  for (const field of ['provider', 'model'] as const) {
    const text = draft[field].trim()
    // An empty field omits the selector (matches all), unless it still shows the source's own
    // explicit empty selector, which only matches an empty route.
    if (text) value[field] = text
    else if (source?.[field] !== undefined && draft[field] === source[field]) value[field] = source[field]
  }
  if (draft.ttlKind) value.ttlKind = draft.ttlKind

  const sliding = draft.ttlKind === 'sliding'
  if (draft.ttlMode === 'set') {
    const text = draft.ttlMs.trim()
    const ttl = Number(text)
    if (text === '') errors.ttlMs = sliding ? 'ttl-required' : 'required'
    else if (!Number.isSafeInteger(ttl) || ttl <= 0) errors.ttlMs = 'positive-integer'
    else value.ttlMs = ttl
  } else {
    if (draft.ttlMode === 'clear') value.ttlMs = null
    // The host rejects a sliding TTL kind without a concrete TTL.
    if (sliding) errors.ttlMs = 'ttl-required'
  }

  if (draft.autoKeepaliveDefault) value.autoKeepaliveDefault = draft.autoKeepaliveDefault === 'on'
  if (draft.breakpointStyle) value.breakpointStyle = draft.breakpointStyle
  if (draft.keepaliveReplayMode) value.keepaliveReplayMode = draft.keepaliveReplayMode

  for (const field of ['maxBreakpoints', 'probeInputTokens'] as const) {
    if (draft[field].trim() === '') continue
    const parsed = parseDraftNumber(draft[field], true)
    if (typeof parsed === 'string') errors[field] = parsed
    else value[field] = parsed
  }

  if (draft.pricingMode === 'clear') {
    value.pricing = null
  } else if (draft.pricingMode === 'set') {
    const pricing: Record<string, number> = {}
    for (const field of ['inputRate', 'outputRate', 'cacheReadRate', 'cacheWriteRate'] as const) {
      const parsed = parseDraftNumber(draft.pricing[field], false)
      if (typeof parsed === 'string') errors[`pricing.${field}`] = parsed
      else pricing[field] = parsed
    }
    value.pricing = pricing
  }

  if (draft.verified !== 'inherit') value.verified = draft.verified === 'true'

  if (Object.keys(errors).length > 0) return { ok: false, errors }
  // Defence in depth: the assembled value must pass the exact host rule.
  if (!isValidProviderOverride(value)) return { ok: false, errors: { ttlKind: 'invalid' } }
  return { ok: true, value }
}

export type ProviderOverridesResult =
  | { readonly ok: true; readonly overrides: readonly ProviderProfileOverride[]; readonly spendsMoney: boolean }
  | { readonly ok: false; readonly errors: Readonly<Record<string, Partial<Record<ProviderOverrideField, DraftFieldError>>>> }

/** Validates every row (keyed by `draft.key`); `spendsMoney` flags any override that verifies its pricing. */
export function validateProviderOverrides(drafts: readonly ProviderOverrideDraft[]): ProviderOverridesResult {
  const overrides: ProviderProfileOverride[] = []
  const errors: Record<string, Partial<Record<ProviderOverrideField, DraftFieldError>>> = {}
  for (const draft of drafts) {
    const result = validateProviderOverride(draft)
    if (result.ok) overrides.push(result.value)
    else errors[draft.key] = result.errors
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return {
    ok: true,
    overrides,
    spendsMoney: overrides.some((override) => override.verified ?? (override.pricing !== undefined && override.pricing !== null)),
  }
}

/** Custom prices entered without the "verified" check: saved, but never used to authorize spend. */
export function hasUnverifiedCustomPricing(draft: ProviderOverrideDraft): boolean {
  return draft.pricingMode === 'set' && draftVerification(draft) === false
}

/** JSON with object keys sorted at every depth (array order kept), for order-independent equality. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => (isRecord(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((name) => [name, entry[name]]))
    : entry))
}
