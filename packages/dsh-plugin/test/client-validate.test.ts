import { describe, expect, it } from 'vitest'
import { checkSnapshot, isValidSnapshot } from '../src/client/validate.js'
import type { SessionProbeLogEntry } from '../src/shared/protocol.js'
import { BASE_MS, makeBlame, makeBreakpoint, makeEvaluation, makePolicy, makeSession, makeSnapshot } from './client-fixtures.js'

const probe: SessionProbeLogEntry = {
  atMs: BASE_MS, trigger: 'auto', status: 'success', cacheReadTokens: 1_000, costUsd: 0.0003, error: null,
}
const usage = {
  inputTokens: 0, outputTokens: 1, cacheReadTokens: 1_000, cacheWriteTokens: 0, totalTokens: 1_001, reasoningTokens: 0,
}

function expectInvalidSnapshot(payload: unknown): void {
  expect(isValidSnapshot(payload)).toBe(false)
  expect(checkSnapshot(payload)).toEqual({ kind: 'invalid' })
}

function expectInvalidSession(patch: Record<string, unknown>): void {
  expectInvalidSnapshot({
    ...makeSnapshot(),
    sessions: [makeSession(), { ...makeSession({ sessionId: 's2' }), ...patch }],
  })
}

describe('session presentation ingress validation', () => {
  it('accepts null defaults, full probe and token data, and usage with only required fields', () => {
    const snapshot = makeSnapshot({
      sessions: [
        makeSession({ recentProbes: [
          { ...probe, atMs: BASE_MS + 2, trigger: 'manual', status: 'aborted', cacheReadTokens: null, costUsd: null, error: 'Cancelled' },
          { ...probe, atMs: BASE_MS + 1, trigger: 'manual', status: 'error', cacheReadTokens: 0, costUsd: 0, error: 'Failed' },
          probe,
        ], lastTurnAtMs: BASE_MS, latestUsage: usage }),
        makeSession({ sessionId: 's2' }),
        makeSession({ sessionId: 's3', lastTurnAtMs: 0, latestUsage: { inputTokens: 0, outputTokens: 0 } }),
      ],
    })
    expect(isValidSnapshot(snapshot)).toBe(true)
    expect(checkSnapshot(snapshot)).toEqual({ kind: 'ok', snapshot })
  })

  it('normalizes omitted and undefined fields from pre-upgrade v1 sessions', () => {
    const view = makeSession({ latestBlame: makeBlame(), lastTurnAtMs: BASE_MS, latestUsage: usage, recentProbes: [probe] })
    const { recentProbes: _probes, lastTurnAtMs: _turnAt, latestUsage: _usage, ...legacy } = view
    const mixed = { ...view, sessionId: 's2', lastTurnAtMs: undefined, latestUsage: undefined }
    const snapshot = makeSnapshot({ sessions: [view] })
    expect(checkSnapshot({ ...snapshot, sessions: [legacy, mixed, view] })).toEqual({
      kind: 'ok',
      snapshot: { ...snapshot, sessions: [
        { ...legacy, recentProbes: [], lastTurnAtMs: null, latestUsage: null },
        { ...mixed, lastTurnAtMs: null, latestUsage: null },
        view,
      ] },
    })
    expect(legacy).not.toHaveProperty('recentProbes')
  })

  it.each<[string, unknown]>([
    ['null history', null],
    ['a non-array history', 'bad'],
    ['a null entry', [null]],
    ['an array entry', [[]]],
    ['a sparse history', new Array<unknown>(1)],
    ['more than eight entries', Array.from({ length: 9 }, () => probe)],
  ])('rejects %s', (_label, recentProbes) => {
    expectInvalidSession({ recentProbes })
  })

  it('rejects oversized history before reading entries', () => {
    const recentProbes = Array.from({ length: 9 }, () => probe)
    Object.defineProperty(recentProbes, Symbol.iterator, {
      value() { throw new Error('Oversized probe history was iterated') },
    })
    expectInvalidSession({ recentProbes })
  })

  it('rejects a probe entry with a prompt field', () => {
    expectInvalidSession({ recentProbes: [{ ...probe, prompt: 'private text' }] })
  })

  it.each<[string, unknown[]]>([
    ['atMs', [undefined, null, NaN, Infinity, '1000']],
    ['trigger', [undefined, 'scheduled', 0]],
    ['status', [undefined, 'skipped', 'pending', 0]],
    ['cacheReadTokens', [undefined, -1, NaN, Infinity, '1000']],
    ['costUsd', [undefined, -1, NaN, Infinity, '0.0003']],
    ['error', [undefined, 503, { message: 'Failed' }]],
  ])('rejects invalid probe %s values', (field, invalidValues) => {
    for (const value of invalidValues) expectInvalidSession({ recentProbes: [probe, { ...probe, [field]: value }] })
  })

  it.each([NaN, Infinity, -Infinity, '1000', {}])('rejects lastTurnAtMs %j', (lastTurnAtMs) => {
    expectInvalidSession({ lastTurnAtMs })
  })

  it.each<[string, unknown]>([
    ['an array', [0, 1]],
    ['a string', 'usage'],
    ['a record with prompt text', { ...usage, prompt: 'private text' }],
    ['a record with an unknown numeric field', { ...usage, otherTokens: 0 }],
  ])('rejects latestUsage containing %s', (_label, latestUsage) => {
    expectInvalidSession({ latestUsage })
  })

  it.each(['inputTokens', 'outputTokens'])('requires a valid latestUsage.%s', (field) => {
    for (const value of [undefined, null, -1, NaN, Infinity, '1']) {
      expectInvalidSession({ latestUsage: { ...usage, [field]: value } })
    }
  })

  it.each(['cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'reasoningTokens'])(
    'validates optional latestUsage.%s when present', (field) => {
      for (const value of [null, -1, NaN, Infinity, '1']) {
        expectInvalidSession({ latestUsage: { ...usage, [field]: value } })
      }
      const snapshot = makeSnapshot({ sessions: [makeSession({ latestUsage: { ...usage, [field]: undefined } })] })
      expect(isValidSnapshot(snapshot)).toBe(true)
    },
  )

  it.each([1e20, -1e20])('rejects timestamps outside the renderable Date range (%s)', (timestamp) => {
    expectInvalidSnapshot(makeSnapshot({ generatedAtMs: timestamp }))
    for (const patch of [
      { lastTurnAtMs: timestamp },
      { lastProbeAtMs: timestamp },
      { recentProbes: [{ ...probe, atMs: timestamp }] },
      { evaluation: makeEvaluation({ expiresAtMs: timestamp }) },
      { evaluation: makeEvaluation({ dueAtMs: timestamp }) },
      { overtimeLock: { enabled: true, expiresAtMs: timestamp } },
    ]) expectInvalidSession(patch)
  })

  it.each([
    { provider: 42, ttlMs: 60_000 },
    { model: null },
    { ttlKind: 'other' },
    { ttlKind: 'sliding' },
    { ttlMs: -1 },
    { ttlMs: Infinity },
    { pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0.5, cacheWriteRate: -1 } },
    { pricing: { inputRate: 1 } },
    { verified: 'no' },
    { probeInputTokens: 0.5 },
    { autoKeepaliveDefault: 1 },
  ])('rejects invalid provider override %j', (override) => {
    const snapshot = makeSnapshot()
    expectInvalidSnapshot({ ...snapshot, policy: { ...snapshot.policy, providerOverrides: [override] } })
  })

  it('accepts typed provider overrides including an empty selector and nullable or omitted fields', () => {
    const policy = makePolicy({ providerOverrides: [
      { provider: '', model: 'claude-*', ttlMs: null, pricing: null },
      { provider: 'relay', ttlKind: 'sliding', ttlMs: 60_000, verified: true,
        pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0, cacheWriteRate: 1 } },
    ] })
    expect(checkSnapshot(makeSnapshot({ policy })).kind).toBe('ok')
  })

  it('rejects a malformed keepalive configuration', () => {
    const snapshot = makeSnapshot()
    expectInvalidSnapshot({ ...snapshot, policy: { ...snapshot.policy, keepaliveConfig: {} } })
    expectInvalidSnapshot({
      ...snapshot, policy: { ...snapshot.policy, keepaliveConfig: { ...snapshot.policy.keepaliveConfig, maxConcurrentSessions: -1 } },
    })
  })

  it('checks blame prefix length and previous generation and restricts breakpoint targets', () => {
    for (const patch of [{ matchingPrefixBytes: -1 }, { matchingPrefixBytes: Infinity }, { previousGeneration: '1' }, { previousGeneration: NaN }]) {
      expectInvalidSession({ latestBlame: { ...makeBlame(), ...patch } })
    }
    const breakpoint = makeBreakpoint('system-section', 'context')
    expectInvalidSession({ latestBreakpoints: [{ ...breakpoint, target: 'unknown' }] })
    expect(checkSnapshot(makeSnapshot({
      sessions: [makeSession({ latestBreakpoints: [breakpoint, makeBreakpoint('tool', 'read')] })],
    })).kind).toBe('ok')
  })

  it('rejects sparse session lists', () => {
    const sessions = [makeSession()]
    sessions.length = 2
    expectInvalidSnapshot({ ...makeSnapshot(), sessions })
  })
})
