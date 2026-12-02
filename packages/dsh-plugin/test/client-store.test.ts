import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bindSessionActions } from '../src/client/inject.js'
import { actionKeyOf, sectionActionKey } from '../src/client/optimistic.js'
import { createCachelineStore, type CachelineStore } from '../src/client/store.js'
import { createCachelineUiStore, DEFAULT_CACHELINE_UI_STATE } from '../src/client/ui-store.js'
import { TransportError } from '../src/client/transport.js'
import { CACHELINE_CLIENT_URLS } from '../src/shared/routes.js'
import {
  BASE_MS,
  FakeDocument,
  FakeTransport,
  flushMicrotasks,
  makePolicy,
  makeRule,
  makeSection,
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
    expect(state.actionErrors['dynamic-section:["env",null]']?.message).toBe('Unknown section')

    await vi.advanceTimersByTimeAsync(600_000)
    expect(store.getSnapshot().actionErrors['dynamic-section:["env",null]']?.message).toBe('Unknown section')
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

describe('ui store', () => {
  it('starts from the v2 defaults', () => {
    const ui = createCachelineUiStore()
    expect(ui.getSnapshot()).toEqual(DEFAULT_CACHELINE_UI_STATE)
    expect(ui.getSnapshot()).toMatchObject({
      tab: 'xray',
      healthSort: 'score',
      healthSortDesc: false,
      settingsOwner: null,
      lastActiveMode: 'safe-context-only',
      lockMemo: {},
      lastLockPreset: '30m',
    })
  })

  it('toggles the sort direction on the same field and starts a new field worst-first', () => {
    const ui = createCachelineUiStore()
    const sort = () => [ui.getSnapshot().healthSort, ui.getSnapshot().healthSortDesc]
    ui.setHealthSort('score')
    expect(sort()).toEqual(['score', true])
    ui.setHealthSort('score')
    expect(sort()).toEqual(['score', false])
    ui.setHealthSort('wastedTokens')
    expect(sort()).toEqual(['wastedTokens', true])
    ui.setHealthSort('wastedTokens')
    expect(sort()).toEqual(['wastedTokens', false])
    ui.setHealthSort('invalidations')
    expect(sort()).toEqual(['invalidations', true])
    ui.setHealthSort('score')
    expect(sort()).toEqual(['score', false])
  })

  it('lets only the owning pane close the settings dialog', () => {
    const ui = createCachelineUiStore()
    const listener = vi.fn()
    ui.subscribe(listener)
    ui.openSettings('pane-a')
    expect(ui.getSnapshot().settingsOwner).toBe('pane-a')
    ui.closeSettings('pane-b')
    expect(ui.getSnapshot().settingsOwner).toBe('pane-a')
    expect(listener).toHaveBeenCalledTimes(1)
    ui.closeSettings('pane-a')
    expect(ui.getSnapshot().settingsOwner).toBeNull()
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('remembers, replaces and forgets lock memos, tracking the last preset', () => {
    const ui = createCachelineUiStore()
    const listener = vi.fn()
    ui.subscribe(listener)
    ui.rememberLock('s1', { preset: '1h', expiresAtMs: BASE_MS + 3_600_000 })
    ui.rememberLock('s2', { preset: 'inf', expiresAtMs: null })
    expect(ui.getSnapshot().lockMemo).toEqual({ s1: { preset: '1h', expiresAtMs: BASE_MS + 3_600_000 }, s2: { preset: 'inf', expiresAtMs: null } })
    expect(ui.getSnapshot().lastLockPreset).toBe('inf')
    ui.rememberLock('s1', null)
    expect(ui.getSnapshot().lockMemo).toEqual({ s2: { preset: 'inf', expiresAtMs: null } })
    // Forgetting a session without a memo is a no-op, and keeps the last preset.
    const calls = listener.mock.calls.length
    ui.rememberLock('s9', null)
    expect(listener).toHaveBeenCalledTimes(calls)
    expect(ui.getSnapshot().lastLockPreset).toBe('inf')
  })

  it('records the last active mode and keeps per-host, per-generation selection', () => {
    const ui = createCachelineUiStore()
    ui.setLastActiveMode('with-approved-overrides')
    expect(ui.getSnapshot().lastActiveMode).toBe('with-approved-overrides')
    ui.setPinned('s1', 'host-a', 2, 3)
    ui.setHovered('s1', 'host-a', 2, 1)
    expect(ui.getSnapshot().selectionBySession.s1).toEqual({ hostInstanceId: 'host-a', generation: 2, pinnedIndex: 3, hoveredIndex: 1 })
    // A new generation drops the stale pin before applying the hover.
    ui.setHovered('s1', 'host-a', 3, 0)
    expect(ui.getSnapshot().selectionBySession.s1).toEqual({ hostInstanceId: 'host-a', generation: 3, pinnedIndex: null, hoveredIndex: 0 })
    // So does a restarted host, even at the same session id and generation.
    ui.setPinned('s1', 'host-a', 3, 4)
    ui.setHovered('s1', 'host-b', 3, 2)
    expect(ui.getSnapshot().selectionBySession.s1).toEqual({ hostInstanceId: 'host-b', generation: 3, pinnedIndex: null, hoveredIndex: 2 })
  })

  it('stops notifying after dispose', () => {
    const ui = createCachelineUiStore()
    const listener = vi.fn()
    ui.subscribe(listener)
    ui.dispose()
    ui.setTab('health')
    ui.rememberLock('s1', { preset: '15m', expiresAtMs: 1 })
    expect(listener).not.toHaveBeenCalled()
    expect(ui.getSnapshot().tab).toBe('xray')
    const late = vi.fn()
    ui.subscribe(late)()
    expect(late).not.toHaveBeenCalled()
  })
})

describe('inject session actions', () => {
  let transport: FakeTransport
  let store: CachelineStore

  const setup = (snapshot = makeSnapshot()) => {
    transport = new FakeTransport()
    store = createCachelineStore({
      transport,
      doc: new FakeDocument(),
      win: new EventTarget() as unknown as Window,
      monoNow: () => Date.now(),
      random: () => 0.5,
    })
    transport.source.emit('snapshot', snapshot)
    const ui = createCachelineUiStore()
    return { ui, actions: bindSessionActions(store, ui, 's1', vi.fn()) }
  }
  const bodies = (type: string) => transport.postsOfType(type).map((call) => call.body)
  /** Settles the `index`-th POST of `type` with the store's current server snapshot, patched. */
  const settle = async (type: string, ok = true, patch: Partial<ReturnType<typeof makeSnapshot>> = {}, index = -1) => {
    const call = transport.postsOfType(type).at(index)!
    const current = store.getSnapshot().server!
    call.deferred.resolve(ok
      ? { ok: true, state: { ...current, ...patch, revision: current.revision + 1 } }
      : { ok: false, error: 'rejected', state: current })
    await flushMicrotasks()
  }
  const withLock = (lock: { enabled: true; expiresAtMs?: number } | null, sessionId = 's1') => ({
    sessions: store.getSnapshot().server!.sessions.map((session) => (session.sessionId === sessionId ? { ...session, overtimeLock: lock } : session)),
  })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(BASE_MS)
  })

  afterEach(() => {
    store?.dispose()
    vi.useRealTimers()
  })

  it('turns compile off by remembering the host’s active mode once acknowledged, and back on by restoring it', async () => {
    const { ui, actions } = setup(makeSnapshot({ policy: makePolicy({ mode: 'with-approved-overrides' }) }))
    void actions.setCompileEnabled(false)
    expect(bodies('set-mode')).toEqual([{ type: 'set-mode', mode: 'observe-only' }])
    // Not remembered before the host acknowledges, yet "on" already returns to the host's active mode.
    expect(ui.getSnapshot().lastActiveMode).toBe('safe-context-only')
    void actions.setCompileEnabled(true)
    expect(bodies('set-mode')).toEqual([
      { type: 'set-mode', mode: 'observe-only' },
      { type: 'set-mode', mode: 'with-approved-overrides' },
    ])

    void actions.setCompileEnabled(false)
    await settle('set-mode', true, { policy: makePolicy({ mode: 'observe-only' }) })
    expect(ui.getSnapshot().lastActiveMode).toBe('with-approved-overrides')
    void actions.setCompileEnabled(true)
    expect(bodies('set-mode').at(-1)).toEqual({ type: 'set-mode', mode: 'with-approved-overrides' })
  })

  it('posts nothing when compile is already on, and remembers acknowledged active modes only', async () => {
    const { ui, actions } = setup()
    await expect(actions.setCompileEnabled(true)).resolves.toEqual({ ok: true })
    expect(transport.posts).toHaveLength(0)
    void actions.setMode('observe-only')
    await settle('set-mode', true, { policy: makePolicy({ mode: 'observe-only' }) })
    expect(ui.getSnapshot().lastActiveMode).toBe('safe-context-only')
    void actions.setMode('with-approved-overrides')
    expect(ui.getSnapshot().lastActiveMode).toBe('safe-context-only')
    await settle('set-mode', true, { policy: makePolicy({ mode: 'with-approved-overrides' }) })
    expect(ui.getSnapshot().lastActiveMode).toBe('with-approved-overrides')
    expect(bodies('set-mode').map((body) => (body as { mode: string }).mode)).toEqual(['observe-only', 'with-approved-overrides'])
  })

  it('never remembers a rejected mode: the compile switch returns to the last acknowledged one', async () => {
    const { ui, actions } = setup(makeSnapshot({ policy: makePolicy({ mode: 'observe-only' }) }))
    const rejected = actions.setMode('with-approved-overrides')
    await settle('set-mode', false)
    await expect(rejected).resolves.toMatchObject({ ok: false })
    expect(ui.getSnapshot().lastActiveMode).toBe('safe-context-only')
    void actions.setCompileEnabled(true)
    expect(bodies('set-mode').at(-1)).toEqual({ type: 'set-mode', mode: 'safe-context-only' })
  })

  it('sends a preset lock as a duration and remembers the host’s deadline; the open-ended preset sends none', async () => {
    const { ui, actions } = setup()
    // The client clock is an hour ahead of the host: a duration still buys exactly 30 minutes.
    vi.setSystemTime(BASE_MS + 3_600_000)
    void actions.setLockPreset('30m')
    expect(bodies('set-overtime-lock')).toEqual([{ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs: 1_800_000 }])
    // Nothing is remembered before the host acknowledges.
    expect(ui.getSnapshot().lockMemo.s1).toBeUndefined()
    expect(ui.getSnapshot().lastLockPreset).toBe('30m')
    const hostDeadline = BASE_MS + 1_800_000
    await settle('set-overtime-lock', true, withLock({ enabled: true, expiresAtMs: hostDeadline }))
    expect(ui.getSnapshot().lockMemo.s1).toEqual({ preset: '30m', expiresAtMs: hostDeadline })

    void actions.setLockPreset('inf')
    expect(bodies('set-overtime-lock').at(-1)).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: true })
    await settle('set-overtime-lock', true, withLock({ enabled: true }))
    expect(ui.getSnapshot().lockMemo.s1).toEqual({ preset: 'inf', expiresAtMs: null })
    expect(ui.getSnapshot().lastLockPreset).toBe('inf')
  })

  it('shows an optimistic finite lock from the duration until the host answers', () => {
    const { actions } = setup()
    void actions.setLockPreset('15m')
    const lock = store.getSnapshot().view!.sessions[0]!.overtimeLock
    expect(lock).toEqual({ enabled: true, expiresAtMs: store.clock.rawNow() + 900_000 })
  })

  it('keeps the memo and last preset when a lock change is rejected', async () => {
    const { ui, actions } = setup()
    void actions.setLockPreset('30m')
    await settle('set-overtime-lock', true, withLock({ enabled: true, expiresAtMs: BASE_MS + 1_800_000 }))
    const memo = ui.getSnapshot().lockMemo.s1
    void actions.setLockPreset('inf')
    await settle('set-overtime-lock', false)
    expect(ui.getSnapshot().lockMemo.s1).toBe(memo)
    expect(ui.getSnapshot().lastLockPreset).toBe('30m')
  })

  it('forgets the memo when the lock is turned off or set to a non-preset duration', async () => {
    const { ui, actions } = setup()
    void actions.setLockPreset('15m')
    await settle('set-overtime-lock', true, withLock({ enabled: true, expiresAtMs: BASE_MS + 900_000 }))
    void actions.setOvertimeLock(false)
    expect(bodies('set-overtime-lock').at(-1)).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: false })
    await settle('set-overtime-lock', true, withLock(null))
    expect(ui.getSnapshot().lockMemo.s1).toBeUndefined()
    void actions.setLockPreset('1h')
    await settle('set-overtime-lock', true, withLock({ enabled: true, expiresAtMs: BASE_MS + 3_600_000 }))
    void actions.setOvertimeLock(true, 123_000.4)
    expect(bodies('set-overtime-lock').at(-1)).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs: 123_000 })
    await settle('set-overtime-lock', true, withLock({ enabled: true, expiresAtMs: BASE_MS + 123_000 }))
    expect(ui.getSnapshot().lockMemo.s1).toBeUndefined()
    expect(ui.getSnapshot().lastLockPreset).toBe('1h')
  })

  it('keys approve / revoke by an encoded (section, plugin) tuple, so look-alike pairs never collide', () => {
    expect(actionKeyOf({ type: 'approve-dynamic-section', sectionName: 'a:b', sourcePlugin: 'c' }))
      .not.toBe(actionKeyOf({ type: 'approve-dynamic-section', sectionName: 'a', sourcePlugin: 'b:c' }))
    expect(actionKeyOf({ type: 'revoke-dynamic-section', sectionName: 'a', sourcePlugin: null }))
      .toBe(actionKeyOf({ type: 'approve-dynamic-section', sectionName: 'a' }))
    expect(sectionActionKey('a', undefined)).toBe('dynamic-section:["a",null]')
  })

  it('clears the undo token on revoke only once the host acknowledges it', async () => {
    const rule = makeRule('env')
    const { ui, actions } = setup(makeSnapshot({ policy: policyWithRules([rule]) }))
    ui.setLastApproval({ sessionId: 's1', hostInstanceId: 'host-a', sectionName: 'env', sourcePlugin: null, undoToken: 't', appliedInMode: 'safe-context-only' })
    void actions.revokeRule(rule)
    expect(ui.getSnapshot().lastApproval?.undoToken).toBe('t')
    await settle('revoke-dynamic-section', false)
    expect(ui.getSnapshot().lastApproval?.undoToken).toBe('t')
    void actions.revokeRule(rule)
    await settle('revoke-dynamic-section', true, { policy: policyWithRules([]) })
    expect(ui.getSnapshot().lastApproval).toBeNull()
  })

  it('approves atomically with the reviewed risk and the mode switch, then keeps the undo token', async () => {
    const section = makeSection('env', 'static-prefix', 'medium', ['directive-language', 'positional-reference'], 0, 'git')
    const { ui, actions } = setup(makeSnapshot({ sessions: [makeSession({ latestSections: [section] })] }))
    const result = actions.approveSection(section, { switchMode: true })
    const [call] = transport.postsOfType('approve-dynamic-section')
    expect(call!.body).toEqual({
      type: 'approve-dynamic-section',
      sectionName: 'env',
      sessionId: 's1',
      sourcePlugin: 'git',
      reviewedRiskLevel: 'medium',
      reviewedRiskReasons: ['directive-language', 'positional-reference'],
      switchModeTo: 'with-approved-overrides',
    })
    const approved = makeSnapshot({
      revision: 2,
      policy: policyWithRules([makeRule('env', 'medium', ['directive-language', 'positional-reference'], 'git')], { mode: 'with-approved-overrides' }),
    })
    call!.deferred.resolve({ ok: true, undoToken: 'tok-9', state: approved })
    await flushMicrotasks()
    await expect(result).resolves.toMatchObject({ ok: true, undoToken: 'tok-9' })
    expect(ui.getSnapshot().lastApproval).toEqual({
      sessionId: 's1',
      hostInstanceId: 'host-a',
      sectionName: 'env',
      sourcePlugin: 'git',
      undoToken: 'tok-9',
      appliedInMode: 'with-approved-overrides',
      approvedRiskLevel: 'medium',
      approvedRiskReasons: ['directive-language', 'positional-reference'],
    })
    expect(ui.getSnapshot().lastActiveMode).toBe('with-approved-overrides')
    void actions.undoApproval()
    expect(bodies('undo-approval')).toEqual([{ type: 'undo-approval', undoToken: 'tok-9' }])
  })

  it('maps ledger reset targets and shares one UI store across sessions', async () => {
    const { ui, actions } = setup()
    void actions.resetLedger({ scope: 'all', sessionId: null })
    void actions.resetLedger({ scope: 'session', sessionId: 's1' })
    expect(bodies('reset-ledger')).toEqual([{ type: 'reset-ledger' }, { type: 'reset-ledger', sessionId: 's1' }])

    const other = actions.forSession('s2')
    expect(actions.forSession('s2')).toBe(other)
    expect(other.forSession('s1')).toBe(actions)
    void other.setLockPreset('1h')
    expect(bodies('set-overtime-lock').at(-1)).toMatchObject({ sessionId: 's2', enabled: true, durationMs: 3_600_000 })
    await settle('set-overtime-lock')
    expect(ui.getSnapshot().lockMemo.s2?.preset).toBe('1h')
    other.setTab('health')
    other.openSettings('pane')
    expect(ui.getSnapshot()).toMatchObject({ tab: 'health', settingsOwner: 'pane' })
    actions.closeSettings('pane')
    expect(ui.getSnapshot().settingsOwner).toBeNull()
  })
})
