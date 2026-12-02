import { describe, expect, it } from 'vitest'
import {
  computeProviderHitRate,
  computeTokenCostUsd,
  hasVerifiedPricing,
  resolveProviderProfile,
} from '../src/index.js'

describe('providers', () => {
  it('resolves first-party DeepSeek routes as advisory peak estimates (unverified until billing tier confirmed) with auto-keepalive off', () => {
    const flash = resolveProviderProfile('deepseek-official', 'deepseek-flash')
    expect(flash.family).toBe('deepseek')
    expect(flash.ttlKind).toBe('long-opaque')
    expect(flash.ttlMs).toBeNull()
    expect(flash.autoKeepaliveDefault).toBe(false)
    expect(flash.verified).toBe(false)
    expect(flash.pricingSource).toBe('unverified')
    expect(flash.pricing?.cacheReadRate).toBeCloseTo(0.006, 6)

    const accountPro = resolveProviderProfile('deepseek-account', 'deepseek-v4-pro')
    expect(accountPro.family).toBe('deepseek')
    expect(accountPro.autoKeepaliveDefault).toBe(false)
    expect(accountPro.verified).toBe(false)
    expect(accountPro.pricing?.inputRate).toBeCloseTo(1.32, 6)

    // Explicit user override confirms active billing tier and marks verified
    const confirmedFlash = resolveProviderProfile('deepseek-official', 'deepseek-flash', [{
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      pricing: { inputRate: 0.15, outputRate: 0.60, cacheReadRate: 0.003, cacheWriteRate: 0.15 },
    }])
    expect(confirmedFlash.verified).toBe(true)
    expect(confirmedFlash.pricingSource).toBe('user-override')

    const retired = resolveProviderProfile('deepseek-official', 'deepseek-chat')
    expect(retired.family).toBe('deepseek')
    expect(retired.verified).toBe(false)
    expect(retired.pricing).toBeNull()
    expect(retired.pricingSource).toBe('unverified')
  })

  it('resolves Anthropic Claude routes with 5m sliding TTL, 1.25x cache write, 0.1x cache read, and 4 breakpoints', () => {
    const sonnet = resolveProviderProfile('anthropic', 'claude-sonnet-4-5')
    expect(sonnet.family).toBe('anthropic')
    expect(sonnet.ttlKind).toBe('sliding')
    expect(sonnet.ttlMs).toBe(300_000)
    expect(sonnet.autoKeepaliveDefault).toBe(true)
    expect(sonnet.breakpointStyle).toBe('anthropic-cache-control')
    expect(sonnet.maxBreakpoints).toBe(4)
    expect(sonnet.verified).toBe(true)
    expect(sonnet.pricing).toEqual({
      inputRate: 3,
      outputRate: 15,
      cacheReadRate: 0.3,
      cacheWriteRate: 3.75,
    })

    const unknownClaude = resolveProviderProfile('anthropic', 'claude-future-99')
    expect(unknownClaude.family).toBe('anthropic')
    expect(unknownClaude.verified).toBe(false)
    expect(unknownClaude.pricing).toBeNull()
  })

  it('resolves OpenAI routes with sliding TTL and implicit-prefix caching', () => {
    const gpt41 = resolveProviderProfile('openai', 'gpt-4.1')
    expect(gpt41.family).toBe('openai')
    expect(gpt41.ttlKind).toBe('sliding')
    expect(gpt41.ttlMs).toBe(300_000)
    expect(gpt41.autoKeepaliveDefault).toBe(true)
    expect(gpt41.breakpointStyle).toBe('implicit-prefix')
    expect(gpt41.verified).toBe(true)
    expect(gpt41.pricing).toEqual({
      inputRate: 2,
      outputRate: 8,
      cacheReadRate: 0.5,
      cacheWriteRate: 2,
    })
  })

  it('never infers official pricing from model name on custom relays', () => {
    const relay = resolveProviderProfile('my-relay', 'claude-sonnet-4-5')
    expect(relay.family).toBe('custom-relay')
    expect(relay.ttlKind).toBe('unknown')
    expect(relay.ttlMs).toBeNull()
    expect(relay.autoKeepaliveDefault).toBe(false)
    expect(relay.pricing).toBeNull()
    expect(relay.pricingSource).toBe('unknown')
    expect(relay.verified).toBe(false)
    expect(hasVerifiedPricing(relay)).toBe(false)
  })

  it('applies user overrides from broad to specific with later entries breaking ties', () => {
    const overrides = [
      {
        provider: 'relay-*',
        ttlMs: 180_000,
        autoKeepaliveDefault: true,
        pricing: { inputRate: 4, outputRate: 20, cacheReadRate: 0.4, cacheWriteRate: 5 },
      },
      {
        provider: 'relay-us',
        model: 'claude-*',
        ttlMs: 300_000,
        breakpointStyle: 'anthropic-cache-control' as const,
      },
      {
        provider: 'relay-us',
        model: 'claude-*',
        pricing: { inputRate: 3.5, outputRate: 17.5, cacheReadRate: 0.35, cacheWriteRate: 4.375 },
      },
    ]

    const resolved = resolveProviderProfile('relay-us', 'claude-sonnet-4-5', overrides)
    expect(resolved.ttlKind).toBe('sliding')
    expect(resolved.ttlMs).toBe(300_000)
    expect(resolved.autoKeepaliveDefault).toBe(true)
    expect(resolved.breakpointStyle).toBe('anthropic-cache-control')
    expect(resolved.maxBreakpoints).toBe(4)
    expect(resolved.pricingSource).toBe('user-override')
    expect(resolved.verified).toBe(true)
    expect(resolved.pricing?.inputRate).toBe(3.5)
    expect(hasVerifiedPricing(resolved)).toBe(true)
  })

  it('preserves explicit unchecked pricing, cleared prices and TTL, and inherited verification', () => {
    const resolve = (overrides: Parameters<typeof resolveProviderProfile>[2]) =>
      resolveProviderProfile('anthropic', 'claude-sonnet-4-5', overrides)
    const pricing = { inputRate: 4, outputRate: 15, cacheReadRate: 0.4, cacheWriteRate: 5 }
    expect(resolve([{ verified: false }])).toMatchObject({ verified: false, pricingSource: 'unverified' })
    expect(resolve([{ pricing, verified: false }])).toMatchObject({ pricing, verified: false, pricingSource: 'unverified' })
    expect(resolve([{ pricing: null, ttlMs: null, verified: true }])).toMatchObject({
      ttlKind: 'unknown', ttlMs: null, verified: false, pricing: null, pricingSource: 'unknown',
    })
    expect(resolve([{ pricing }])).toMatchObject({ verified: true, pricingSource: 'user-override' })
    expect(resolve([{ verified: false }, { verified: true }])).toMatchObject({ verified: true, pricingSource: 'user-override' })
    expect(resolve([{ ttlKind: 'long-opaque', ttlMs: null }])).toMatchObject({ ttlMs: null, verified: true, pricingSource: 'official' })
  })

  it('rejects invalid override pricing, ttlMs, and negative probeInputTokens', () => {
    expect(() => resolveProviderProfile('my-relay', 'foo', [
      { provider: 'my-relay', pricing: { inputRate: -1, outputRate: 1, cacheReadRate: 0, cacheWriteRate: 1 } },
    ])).toThrow(RangeError)

    expect(() => resolveProviderProfile('my-relay', 'foo', [
      { provider: 'my-relay', ttlMs: 0 },
    ])).toThrow(RangeError)

    expect(() => resolveProviderProfile('my-relay', 'foo', [
      { provider: 'my-relay', ttlKind: 'sliding' },
    ])).toThrow(RangeError)

    expect(() => resolveProviderProfile('my-relay', 'foo', [
      { provider: 'my-relay', probeInputTokens: -5 },
    ])).toThrow(RangeError)
  })

  it('computes DSH provider hit rate honestly without fabricating from missing telemetry', () => {
    expect(computeProviderHitRate(undefined)).toBeNull()
    expect(computeProviderHitRate({ inputTokens: 1000, outputTokens: 100 })).toBeNull()
    expect(computeProviderHitRate({ inputTokens: 0, outputTokens: 50, cacheReadTokens: 0 })).toBeNull()
    expect(computeProviderHitRate({ inputTokens: 200, outputTokens: 50, cacheReadTokens: 800 })).toBeCloseTo(0.8, 8)
    expect(computeProviderHitRate({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 700,
      cacheWriteTokens: 200,
    })).toBeCloseTo(0.7, 8)
    expect(computeProviderHitRate({ inputTokens: -1, outputTokens: 10, cacheReadTokens: 100 })).toBeNull()
  })

  it('computes token cost across all 4 mutually exclusive billing buckets', () => {
    const pricing = { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 }
    const cost = computeTokenCostUsd({
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 200_000,
    }, pricing)
    // 0.30 + 0.15 + 0.30 + 0.75 = 1.50
    expect(cost).toBeCloseTo(1.5, 10)
    expect(computeTokenCostUsd({ inputTokens: Number.NaN, outputTokens: 1 }, pricing)).toBeNull()
  })
})
