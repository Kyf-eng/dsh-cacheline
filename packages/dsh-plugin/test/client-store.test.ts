import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCachelineStore, type CachelineStore } from '../src/client/store.js'
import { TransportError } from '../src/client/transport.js'
import { CACHELINE_CLIENT_URLS } from '../src/shared/routes.js'
import {
  BASE_MS,
  FakeDocument,
  FakeTransport,
  makePolicy,
  makeRule,
  makeSession,
  makeSnapshot,
  policyWithRules,
} from './client-fixtures.js'

const flush = () => vi.advanceTimersByTimeAsync(0)

describe('client store', () => {
  let transport: FakeTransport
  let doc: FakeDocument
  let win: EventTarget
  let store: CachelineStore

  const create = (options: Parameters<typeof createCachelineStore>[0] = {}) => {
    store = createCachelineStore({
      transport,
      doc,
      win: win as unknown as Window,
      monoNow: () => Date.now(),
      random: () => 0.5,
      ...options,
    })
    return store
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(BASE_MS)
    transport = new FakeTransport()
    doc = new FakeDocument()
    win = new EventTarget()
  })

  afterEach(() => {
    store?.dispose()
    vi.useRealTimers()
  })

  it('hydrates from GET state while opening the snapshot stream concurrently', async () => {
    create()
    expect(transport.gets.map((call) => call.url)).toEqual([CACHELINE_CLIENT_URLS.STATE])
    expect(transport.sources.map((source) => source.url)).toEqual([CACHELINE_CLIENT_URLS.EVENTS])
    expect(transport.source.listenerCount('snapshot')).toBe(1)
    expect(store.getSnapshot().link.status).toBe('connecting')

    const listener = vi.fn()
    store.subscribe(listener)
    transport.gets[0]!.deferred.resolve(makeSnapshot({ generatedAtMs: BASE_MS + 2_000 }))
    await flush()

    const state = store.getSnapshot()
    expect(state.server?.generatedAtMs).toBe(BASE_MS + 2_000)
    expect(state.view).toBe(state.server)
    // Hydration alone does not prove the stream is healthy.
    expect(state.link.status).toBe('connecting')
    expect(state.lastEventAtMs).toBe(BASE_MS)
    expect(state.serverNowOffsetMs).toBe(2_000)
    expect(listener).toHaveBeenCalled()
  })

  it('goes live on the first SSE snapshot and keeps references stable for equal snapshots', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot())
    const first = store.getSnapshot()
    expect(first.link).toMatchObject({ status: 'live', attempt: 0, lastError: null })

    const listener = vi.fn()
    store.subscribe(listener)
    transport.source.emit('snapshot', makeSnapshot())
    expect(store.getSnapshot().server).toBe(first.server)

    const changed = makeSnapshot({ generatedAtMs: BASE_MS + 1_000, sessions: [makeSession({ isGenerating: true })] })
    transport.source.emit('snapshot', changed)
    const next = store.getSnapshot()
    expect(next.server).not.toBe(first.server)
    // Untouched subtrees are structurally shared.
    expect(next.server?.policy).toBe(first.server?.policy)
    expect(next.server?.sessions[0]?.ledger).toBe(first.server?.sessions[0]?.ledger)
    expect(listener).toHaveBeenCalled()
  })

  it('drops snapshots older than the newest one seen (monotonic guard)', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot({ revision: 5, generatedAtMs: BASE_MS + 5_000 }))
    // A slow hydration response arrives after a newer stream snapshot.
    transport.gets[0]!.deferred.resolve(makeSnapshot({ revision: 4, generatedAtMs: BASE_MS + 1_000, focusedSessionId: null }))
    await flush()
    expect(store.getSnapshot().server?.generatedAtMs).toBe(BASE_MS + 5_000)
    expect(store.getSnapshot().server?.focusedSessionId).toBe('s1')
  })

  it('orders by revision within a host instance, not by same-millisecond generatedAtMs', () => {
    create()
    transport.source.emit('snapshot', makeSnapshot({ revision: 5, generatedAtMs: BASE_MS }))
    // Same millisecond, newer revision: admitted even though generatedAtMs did not advance.
    transport.source.emit('snapshot', makeSnapshot({ revision: 6, generatedAtMs: BASE_MS, policy: makePolicy({ mode: 'observe-only' }) }))
    expect(store.getSnapshot().server?.policy.mode).toBe('observe-only')
    // An older revision stamped later (e.g. a delayed action response) never rolls the view back.
    transport.source.emit('snapshot', makeSnapshot({ revision: 5, generatedAtMs: BASE_MS + 9_000 }))
    expect(store.getSnapshot().server?.policy.mode).toBe('observe-only')
    expect(store.getSnapshot().server?.revision).toBe(6)
    // Equal revisions only move forward in time.
    transport.source.emit('snapshot', makeSnapshot({ revision: 6, generatedAtMs: BASE_MS - 1, focusedSessionId: null }))
    expect(store.getSnapshot().server?.focusedSessionId).toBe('s1')
  })

  it('starts a fresh timeline for a new hostInstanceId, supersedes old actions and ignores the retired host', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot({ hostInstanceId: 'host-a', revision: 90, generatedAtMs: BASE_MS + 60_000 }))
    const inFlight = store.dispatch({ type: 'set-mode', mode: 'observe-only' })
    expect(store.getSnapshot().view?.policy.mode).toBe('observe-only')

    // The host restarted: its revisions start over and its clock may be behind.
    transport.source.emit('snapshot', makeSnapshot({ hostInstanceId: 'host-b', revision: 1, generatedAtMs: BASE_MS + 1_000 }))
    expect(store.getHostInstanceId()).toBe('host-b')
    expect(store.getSnapshot().server?.revision).toBe(1)
    expect(store.clock.getOffsetMs()).toBe(1_000)
    expect(transport.posts[0]!.signal?.aborted).toBe(true)
    expect(store.getSnapshot().pending).toEqual([])
    await expect(inFlight).resolves.toEqual({ ok: false, superseded: true })
    expect(store.getSnapshot().view?.policy.mode).toBe('safe-context-only')
    expect(store.getSnapshot().actionErrors).toEqual({})

    transport.source.emit('snapshot', makeSnapshot({ hostInstanceId: 'host-a', revision: 99, generatedAtMs: BASE_MS + 99_000 }))
    expect(store.getHostInstanceId()).toBe('host-b')
    expect(store.getSnapshot().server?.revision).toBe(1)
  })

  it('rejects malformed nested snapshots at ingress instead of throwing in selectors', () => {
    create()
    const bad: unknown[] = [
      { ...makeSnapshot(), sessions: [null] },
      { ...makeSnapshot(), sessions: [{ ...makeSession(), evaluation: null }] },
      { ...makeSnapshot(), sessions: [{ ...makeSession(), manualProbe: undefined }] },
      { ...makeSnapshot(), sessions: [{ ...makeSession(), latestSections: [{ name: 'env' }] }] },
      { ...makeSnapshot(), healthBoard: [{ grade: 'A' }] },
      { ...makeSnapshot(), policy: { ...makePolicy(), approvedSectionRules: 'env' } },
      { ...makeSnapshot(), policy: { ...makePolicy(), mode: 'yolo' } },
      { ...makeSnapshot(), hostInstanceId: 7 },
      { ...makeSnapshot(), revision: Number.NaN },
      { ...makeSnapshot(), policyRevision: '3' },
      { ...makeSnapshot(), globalLedger: { turns: 1 } },
    ]
    for (const payload of bad) {
      transport.source.emit('snapshot', payload)
      expect(store.getSnapshot().server, JSON.stringify(payload).slice(0, 80)).toBeNull()
      expect(store.getSnapshot().link.lastError).toBe('Malformed Cacheline snapshot')
    }
    transport.source.emit('snapshot', makeSnapshot())
    expect(store.getSnapshot().server?.sessions).toHaveLength(1)
    expect(store.getSnapshot().link.lastError).toBeNull()
  })

  it('keeps the link object referentially stable across snapshots', () => {
    create()
    transport.source.emit('snapshot', makeSnapshot({ revision: 1 }))
    const link = store.getSnapshot().link
    transport.source.emit('snapshot', makeSnapshot({ revision: 2, generatedAtMs: BASE_MS + 1_000 }))
    transport.source.emit('snapshot', makeSnapshot({ revision: 3, generatedAtMs: BASE_MS + 2_000, sessions: [makeSession({ isGenerating: true })] }))
    expect(store.getSnapshot().server?.revision).toBe(3)
    expect(store.getSnapshot().link).toBe(link)
    expect(store.getSnapshot().lastEventAtMs).toBe(BASE_MS)
    transport.source.fail()
    expect(store.getSnapshot().link).not.toBe(link)
  })

  it('records malformed stream payloads without crashing', () => {
    create()
    transport.source.emit('snapshot', '{not json')
    expect(store.getSnapshot().link.lastError).toMatch(/Malformed/)
    transport.source.emit('snapshot', { version: 1, generatedAtMs: 'soon' })
    expect(store.getSnapshot().server).toBeNull()
    expect(store.getSnapshot().link.status).toBe('connecting')
  })

  it('closes the native EventSource on error and reconnects with jittered backoff', async () => {
    create()
    const first = transport.source
    first.fail()
    expect(first.closed).toBe(true)
    // The hydration GET has its own lifetime: a failing stream never aborts it.
    expect(transport.gets[0]!.signal?.aborted).toBe(false)
    expect(store.getSnapshot().link).toMatchObject({ status: 'reconnecting', attempt: 1 })

    // computeBackoffMs(0, () => 0.5) = max(250, 0.5 * 500) = 250
    await vi.advanceTimersByTimeAsync(249)
    expect(transport.sources).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(transport.sources).toHaveLength(2)
    // One hydration per epoch: the still-pending GET is reused, not duplicated.
    expect(transport.gets).toHaveLength(1)

    // Still failing: attempt 1 → 0.5 * 1000 = 500 ms.
    transport.source.fail()
    expect(store.getSnapshot().link.attempt).toBe(2)
    await vi.advanceTimersByTimeAsync(499)
    expect(transport.sources).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(transport.sources).toHaveLength(3)

    // A hydration success does not reset the attempt counter…
    transport.gets[0]!.deferred.resolve(makeSnapshot())
    await flush()
    expect(store.getSnapshot().server).not.toBeNull()
    expect(store.getSnapshot().link).toMatchObject({ status: 'reconnecting', attempt: 2 })
    // …only the first stream snapshot does.
    transport.source.emit('snapshot', makeSnapshot({ generatedAtMs: BASE_MS + 1 }))
    expect(store.getSnapshot().link).toMatchObject({ status: 'live', attempt: 0 })
  })

  it('keeps a successful hydration GET even when the EventSource fails first', async () => {
    create()
    transport.source.fail()
    transport.source.fail()
    transport.gets[0]!.deferred.resolve(makeSnapshot({ revision: 3 }))
    await flush()
    expect(store.getSnapshot().server?.revision).toBe(3)
    expect(store.getSnapshot().view?.sessions[0]?.sessionId).toBe('s1')
  })

  it('reconnects immediately when the browser comes back online or the page becomes visible', async () => {
    create()
    transport.source.fail()
    expect(transport.sources).toHaveLength(1)
    win.dispatchEvent(new Event('online'))
    expect(transport.sources).toHaveLength(2)

    transport.source.fail()
    doc.setVisibility('hidden')
    expect(transport.sources).toHaveLength(2)
    doc.setVisibility('visible')
    expect(transport.sources).toHaveLength(3)

    // While live, neither edge reconnects.
    transport.source.emit('snapshot', makeSnapshot())
    win.dispatchEvent(new Event('online'))
    doc.setVisibility('visible')
    expect(transport.sources).toHaveLength(3)
    // The pending backoff timer was cancelled by the fast path.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(transport.sources).toHaveLength(3)
  })

  it('starts a new epoch on connection reset: fresh stream, superseded actions and clock offset reset', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot({ generatedAtMs: BASE_MS + 60_000 }))
    expect(store.clock.getOffsetMs()).toBe(60_000)
    const before = transport.source
    const hydration = transport.gets[0]!
    const inFlight = store.dispatch({ type: 'set-preserve-suffix', preserveSuffixPrecedence: false })
    expect(store.getSnapshot().pending).toHaveLength(1)

    store.resync('connection-reset')
    expect(store.getEpoch()).toBe(1)
    expect(before.closed).toBe(true)
    expect(hydration.signal?.aborted).toBe(true)
    expect(transport.sources).toHaveLength(2)
    expect(transport.gets).toHaveLength(2)
    expect(store.getSnapshot().link.status).toBe('reconnecting')
    expect(store.clock.getOffsetMs()).toBe(0)
    // Pending actions from before the reset are superseded and their overlay dropped.
    expect(transport.posts[0]!.signal?.aborted).toBe(true)
    expect(store.getSnapshot().pending).toEqual([])
    await expect(inFlight).resolves.toEqual({ ok: false, superseded: true })
    expect(store.getSnapshot().view?.policy.preserveSuffixPrecedence).toBe(true)

    // The restarted host's clock is behind; a new host instance starts a fresh timeline.
    transport.source.emit('snapshot', makeSnapshot({ hostInstanceId: 'host-b', generatedAtMs: BASE_MS + 10_000, focusedSessionId: null }))
    expect(store.getSnapshot().server?.generatedAtMs).toBe(BASE_MS + 10_000)
    expect(store.clock.getOffsetMs()).toBe(10_000)
    expect(store.getSnapshot().link.status).toBe('live')

    // Stale callbacks from the previous connection are ignored.
    before.emit('snapshot', makeSnapshot({ hostInstanceId: 'host-b', revision: 50, generatedAtMs: BASE_MS + 99_000 }))
    expect(store.getSnapshot().server?.generatedAtMs).toBe(BASE_MS + 10_000)
  })

  it('marks the link incompatible on a non-v1 snapshot and stops reconnecting', async () => {
    create()
    transport.source.emit('snapshot', { ...makeSnapshot(), version: 2 })
    expect(store.getSnapshot().link.status).toBe('incompatible')
    expect(transport.source.closed).toBe(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(transport.sources).toHaveLength(1)
    store.resync('manual')
    expect(transport.sources).toHaveLength(1)

    // Every mutation is rejected without a request until a compatible snapshot arrives.
    await expect(store.dispatch({ type: 'set-mode', mode: 'observe-only' })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/incompatible/i) })
    await expect(store.dispatch({ type: 'trigger-keepalive', sessionId: 's1' })).resolves.toMatchObject({ ok: false })
    expect(transport.posts).toEqual([])
    store.resync('connection-reset')
    transport.source.emit('snapshot', makeSnapshot())
    expect(store.getSnapshot().link.status).toBe('live')
    void store.dispatch({ type: 'set-mode', mode: 'observe-only' })
    expect(transport.posts).toHaveLength(1)

    const other = new FakeTransport()
    const second = createCachelineStore({ transport: other, monoNow: () => Date.now() })
    other.gets[0]!.deferred.resolve({ ...makeSnapshot(), version: 3 })
    await flush()
    expect(second.getSnapshot().link.status).toBe('incompatible')
    expect(other.source.closed).toBe(true)
    second.dispose()
  })

  it('aligns a 1 s ticker to the server clock (skew-corrected)', async () => {
    create()
    // Server is 5.4 s ahead of this machine.
    transport.source.emit('snapshot', makeSnapshot({ generatedAtMs: BASE_MS + 5_400 }))
    expect(store.clock.getSnapshot()).toBe(BASE_MS + 5_000)
    const tick = vi.fn()
    const unsubscribe = store.clock.subscribe(tick)
    await vi.advanceTimersByTimeAsync(599)
    expect(tick).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(tick).toHaveBeenCalledTimes(1)
    expect(store.clock.getSnapshot()).toBe(BASE_MS + 6_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(tick).toHaveBeenCalledTimes(2)
    expect(store.clock.getSnapshot()).toBe(BASE_MS + 7_000)
    unsubscribe()
  })

  it('applies optimistic actions immediately and reconciles with the response state', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot())
    const pending = store.dispatch({ type: 'set-mode', mode: 'observe-only' })
    const state = store.getSnapshot()
    expect(state.view?.policy.mode).toBe('observe-only')
    expect(state.server?.policy.mode).toBe('safe-context-only')
    expect(state.pending.map((entry) => entry.key)).toEqual(['set-mode'])
    expect(transport.posts[0]).toMatchObject({ url: CACHELINE_CLIENT_URLS.ACTION, body: { type: 'set-mode', mode: 'observe-only' } })

    transport.posts[0]!.deferred.resolve({
      ok: true,
      state: makeSnapshot({ generatedAtMs: BASE_MS + 100, policy: makePolicy({ mode: 'observe-only' }) }),
    })
    await expect(pending).resolves.toEqual({ ok: true })
    expect(store.getSnapshot().pending).toEqual([])
    expect(store.getSnapshot().server?.policy.mode).toBe('observe-only')
    expect(store.getSnapshot().view?.policy.mode).toBe('observe-only')
  })

  it('rolls back a failed action and keeps its error until dismissed or retried (no timed auto-clear)', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot())
    const result = store.dispatch({ type: 'approve-dynamic-section', sectionName: 'env', sourcePlugin: null, reviewedRiskLevel: 'medium', reviewedRiskReasons: [] })
    expect(store.getSnapshot().view?.policy.approvedDynamicSections).toEqual(['env'])
    expect(store.getSnapshot().view?.policy.approvedSectionRules).toEqual([makeRule('env', 'medium')])

    transport.posts[0]!.deferred.reject(new TransportError('HTTP 400', 400, { ok: false, error: 'Unknown section' }))
    await expect(result).resolves.toEqual({ ok: false, error: 'Unknown section' })
    const state = store.getSnapshot()
    expect(state.view?.policy.approvedDynamicSections).toEqual([])
    expect(state.view?.policy.approvedSectionRules).toEqual([])
    expect(state.actionErrors['dynamic-section:env:']?.message).toBe('Unknown section')

    await vi.advanceTimersByTimeAsync(600_000)
    expect(store.getSnapshot().actionErrors['dynamic-section:env:']?.message).toBe('Unknown section')
    expect(vi.getTimerCount()).toBe(0)
    // No automatic retry.
    expect(transport.posts).toHaveLength(1)

    // Retrying the same action clears it; a success keeps it cleared.
    const retry = store.dispatch({ type: 'approve-dynamic-section', sectionName: 'env', sourcePlugin: null, reviewedRiskLevel: 'medium', reviewedRiskReasons: [] })
    expect(store.getSnapshot().actionErrors).toEqual({})
    transport.posts[1]!.deferred.resolve({ ok: true, undoToken: 'tok-1', state: makeSnapshot({ revision: 2, policy: policyWithRules([makeRule('env', 'medium')]) }) })
    await expect(retry).resolves.toEqual({ ok: true, undoToken: 'tok-1' })
    expect(store.getSnapshot().actionErrors).toEqual({})
  })

  it('overlays the atomic approval (rule + mode switch) optimistically', () => {
    create()
    transport.source.emit('snapshot', makeSnapshot({ policy: policyWithRules([makeRule('rules', 'high', ['imperative-rule'], 'plugin-a')]) }))
    void store.dispatch({
      type: 'approve-dynamic-section',
      sectionName: 'env',
      sessionId: 's1',
      sourcePlugin: 'plugin-b',
      reviewedRiskLevel: 'medium',
      reviewedRiskReasons: ['mixed-context', 'declarative-context'],
      switchModeTo: 'with-approved-overrides',
    })
    const policy = store.getSnapshot().view!.policy
    expect(policy.mode).toBe('with-approved-overrides')
    expect(policy.approvedSectionRules).toEqual([
      makeRule('rules', 'high', ['imperative-rule'], 'plugin-a'),
      makeRule('env', 'medium', ['declarative-context', 'mixed-context'], 'plugin-b'),
    ])
    expect(policy.approvedDynamicSections).toEqual(['env', 'rules'])
    void store.dispatch({ type: 'revoke-dynamic-section', sectionName: 'rules', sourcePlugin: 'plugin-a' })
    expect(store.getSnapshot().view!.policy.approvedDynamicSections).toEqual(['env'])
  })

  it('is single-flight latest-wins per action key', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot())
    const first = store.dispatch({ type: 'set-overtime-lock', sessionId: 's1', enabled: true })
    expect(store.getSnapshot().view?.sessions[0]?.overtimeLock).toEqual({ enabled: true })
    const second = store.dispatch({ type: 'set-overtime-lock', sessionId: 's1', enabled: false })
    expect(transport.posts[0]!.signal?.aborted).toBe(true)
    await expect(first).resolves.toEqual({ ok: false, superseded: true })
    expect(store.getSnapshot().pending).toHaveLength(1)
    expect(store.getSnapshot().view?.sessions[0]?.overtimeLock).toBeNull()

    // Different keys stay independent.
    const other = store.dispatch({ type: 'set-preserve-suffix', preserveSuffixPrecedence: false })
    expect(transport.posts[1]!.signal?.aborted).toBe(false)
    transport.posts[1]!.deferred.resolve({ ok: true, state: makeSnapshot({ generatedAtMs: BASE_MS + 1 }) })
    transport.posts[2]!.deferred.resolve({ ok: true, state: makeSnapshot({ generatedAtMs: BASE_MS + 2 }) })
    await expect(second).resolves.toEqual({ ok: true })
    await expect(other).resolves.toEqual({ ok: true })
    expect(store.getSnapshot().actionErrors).toEqual({})
  })

  it('times out after 15 s without retrying, and clears errors manually', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot())
    const result = store.dispatch({ type: 'trigger-keepalive', sessionId: 's1' })
    await vi.advanceTimersByTimeAsync(14_999)
    expect(transport.posts[0]!.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toEqual({ ok: false, error: 'Timed out after 15s' })
    expect(store.getSnapshot().actionErrors['trigger-keepalive:s1']?.message).toBe('Timed out after 15s')
    store.clearActionError('trigger-keepalive:s1')
    expect(store.getSnapshot().actionErrors).toEqual({})

    const network = store.dispatch({ type: 'reset-circuit', sessionId: 's1' })
    transport.posts[1]!.deferred.reject(new TypeError('Failed to fetch'))
    await expect(network).resolves.toEqual({ ok: false, error: 'Failed to fetch' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(transport.posts).toHaveLength(2)
  })

  it('never lets a response from before a reset mutate the new connection', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot({ generatedAtMs: BASE_MS + 50_000 }))
    const result = store.dispatch({ type: 'set-mode', mode: 'observe-only' })
    store.resync('connection-reset')
    transport.source.emit('snapshot', makeSnapshot({ revision: 1, generatedAtMs: BASE_MS + 1_000 }))
    transport.posts[0]!.deferred.resolve({
      ok: true,
      state: makeSnapshot({ revision: 7, generatedAtMs: BASE_MS + 50_001, policy: makePolicy({ mode: 'observe-only' }) }),
    })
    await expect(result).resolves.toEqual({ ok: false, superseded: true })
    expect(store.getSnapshot().server?.policy.mode).toBe('safe-context-only')
    expect(store.getSnapshot().actionErrors).toEqual({})
  })

  it('disposes idempotently: closes the stream, aborts requests, removes listeners and timers', async () => {
    create()
    transport.source.emit('snapshot', makeSnapshot())
    const tick = vi.fn()
    store.clock.subscribe(tick)
    const inFlight = store.dispatch({ type: 'set-mode', mode: 'observe-only' })
    const listener = vi.fn()
    store.subscribe(listener)

    store.dispose()
    store.dispose()
    expect(transport.source.closed).toBe(true)
    expect(transport.gets[0]!.signal?.aborted).toBe(true)
    expect(transport.posts[0]!.signal?.aborted).toBe(true)
    await expect(inFlight).resolves.toMatchObject({ ok: false, superseded: true })
    expect(store.getSnapshot().link.status).toBe('disposed')
    expect(store.getSnapshot().view?.policy.mode).toBe('safe-context-only')
    expect(listener).toHaveBeenCalledTimes(1)

    win.dispatchEvent(new Event('online'))
    doc.setVisibility('visible')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(transport.sources).toHaveLength(1)
    expect(tick).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    await expect(store.dispatch({ type: 'set-mode', mode: 'observe-only' })).resolves.toMatchObject({ superseded: true })
    expect(transport.posts).toHaveLength(1)
  })
})
