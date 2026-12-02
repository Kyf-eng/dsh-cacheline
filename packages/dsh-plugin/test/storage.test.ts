import { CachelineLedger, KeepaliveCoordinator } from '@dsh-cacheline/core'
import { describe, expect, it, vi } from 'vitest'
import {
  CachelineStorage, createDefaultPolicy, isValidProviderOverride,
  type DshKvUnit, type PersistedCachelineState,
} from '../src/host/index.js'

function state(): PersistedCachelineState {
  const ledger = new CachelineLedger()
  ledger.recordTurn({ sessionId: 's1' })
  const coordinator = new KeepaliveCoordinator()
  coordinator.setOvertimeLock('s1', { enabled: true })
  return { version: 1, policy: createDefaultPolicy(), keepalive: coordinator.exportState(), ledger: ledger.exportState() }
}

function backend(initial: unknown, beforeWrite?: (value: unknown) => void) {
  let stored = initial
  const unit: DshKvUnit = {
    loadAll: async () => ({ tables: {}, global: stored }),
    async putRecord() {}, async deleteRecord() {}, async close() {},
    async setGlobal(value) { beforeWrite?.(value); stored = structuredClone(value) },
  }
  return { storage: new CachelineStorage({ backend: { get: () => ({ kv: { open: async () => unit } }) } }), read: () => stored }
}

describe('CachelineStorage', () => {
  it('migrates v1 name-only approvals to unique unattributed low-risk rules and persists their canonical form', async () => {
    const original = state()
    const { approvedSectionRules: _rules, ...legacy } = original.policy
    const { storage, read } = backend({ ...original, policy: { ...legacy, approvedDynamicSections: ['b', 'a', 'a'] } })
    const restored = (await storage.load())!
    expect(restored.policy.approvedDynamicSections).toEqual(['a', 'b'])
    expect(restored.policy.approvedSectionRules).toEqual(['b', 'a'].map(sectionName => ({
      sectionName, sourcePlugin: null, approvedRiskLevel: 'low', approvedRiskReasons: [],
    })))
    expect(restored.keepalive).toEqual(original.keepalive)
    expect(restored.ledger).toEqual(original.ledger)
    await storage.save(restored)
    expect(read()).toEqual(restored)
    expect(await storage.load()).toEqual(restored)
    await storage.close()
  })

  it('validates explicit rules independently, normalizes risk codes, and derives names only from the surviving rules', async () => {
    const original = state()
    const rule = { sectionName: 'reviewed', sourcePlugin: 'one', approvedRiskLevel: 'high', approvedRiskReasons: ['imperative-rule'] }
    const { storage } = backend({ ...original, policy: {
      ...original.policy, approvedDynamicSections: ['unreviewed-name'],
      approvedSectionRules: [
        rule, { ...rule, approvedRiskReasons: ['positional-reference', 'imperative-rule', 'positional-reference'] },
        { ...rule, sourcePlugin: null }, { ...rule, sectionName: 'bad-level', approvedRiskLevel: 'critical' },
        { ...rule, sectionName: 'bad-source', sourcePlugin: 3 }, { ...rule, sectionName: 'bad-reason', approvedRiskReasons: ['invented'] },
        { ...rule, sectionName: 'no-reasons', approvedRiskReasons: null }, null,
      ],
    } })
    const restored = (await storage.load())!
    expect(restored.policy.approvedDynamicSections).toEqual(['reviewed'])
    expect(restored.policy.approvedSectionRules).toEqual([
      { ...rule, approvedRiskReasons: ['imperative-rule', 'positional-reference'] }, { ...rule, sourcePlugin: null },
    ])
    expect(restored.ledger).toEqual(original.ledger)
    await storage.close()
    for (const approvedSectionRules of [[], null, {}]) {
      const { storage } = backend({ ...original, policy: { ...original.policy, approvedDynamicSections: ['unsafe'], approvedSectionRules } })
      expect((await storage.load())?.policy).toMatchObject({ approvedSectionRules: [], approvedDynamicSections: [] })
      await storage.close()
    }
  })

  it('round-trips explicit null pricing and TTL and false verification while filtering incomplete sliding overrides', async () => {
    const overrides = [
      { provider: 'one', ttlMs: null, pricing: null, verified: false },
      { provider: 'two', ttlKind: 'long-opaque', ttlMs: null },
      { provider: 'three', ttlKind: 'unknown', ttlMs: null },
    ]
    const invalid = [{ ttlKind: 'sliding' }, { ttlKind: 'sliding', ttlMs: null }]
    expect(overrides.every(isValidProviderOverride)).toBe(true)
    expect(invalid.some(isValidProviderOverride)).toBe(false)
    const original = state()
    const { storage } = backend({ ...original, policy: { ...original.policy, providerOverrides: [...overrides, ...invalid] } })
    const restored = (await storage.load())!
    expect(restored.policy.providerOverrides).toEqual(overrides)
    await storage.save(restored)
    expect((await storage.load())?.policy.providerOverrides).toEqual(overrides)
    await storage.close()
  })

  it('retries committed background work after an action write fails without replaying the rejected candidate', async () => {
    vi.useFakeTimers()
    const original = state()
    const rejected = { ...original, policy: { ...original.policy, mode: 'observe-only' as const } }
    const writes = vi.fn().mockImplementationOnce(() => { throw new Error('disk full') })
    const { storage, read } = backend(null, writes)
    try {
      storage.scheduleSave(() => original)
      const publish = vi.fn()
      await expect(storage.save(rejected, publish)).rejects.toThrow('disk full')
      expect(publish).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)
      await storage.flush()
      expect(writes.mock.calls.map(([snapshot]) => snapshot)).toEqual([rejected, original])
      expect(read()).toEqual(original)
    } finally {
      await storage.close()
      vi.useRealTimers()
    }
  })
})
