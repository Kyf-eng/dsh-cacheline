import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionListSnapshot } from '@deepseek-ai/cordis'
import { createActiveSessionSource } from '../src/client/active-session.js'
import { createFocusLeaseController, type FocusLeaseController } from '../src/client/focus-lease.js'
import { CACHELINE_CLIENT_URLS } from '../src/shared/routes.js'
import { FakeDocument, FakeTransport, observable } from './client-fixtures.js'

function list(entries: Record<string, number>): SessionListSnapshot {
  const ids = Object.keys(entries)
  return {
    ids,
    byId: Object.fromEntries(ids.map((id) => [id, { id, retainedBy: { mainView: entries[id] } }])),
  }
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const ack = (focusedSessionId: string | null = 's1') => ({ ok: true, focusedSessionId, expiresAtMs: 1, revision: 1 })

describe('active session source', () => {
  it('prefers sidebarRight.mounted and falls back to the unique main-view session', () => {
    const mounted = observable<string | undefined>(undefined)
    const sessions = observable(list({ s1: 0, s2: 1 }))
    const active = createActiveSessionSource(mounted, sessions)
    expect(active.getSnapshot()).toBe('s2')

    const listener = vi.fn()
    const unsubscribe = active.subscribe(listener)
    mounted.set('s1')
    expect(active.getSnapshot()).toBe('s1')
    expect(listener).toHaveBeenCalledTimes(1)

    mounted.set(undefined)
    sessions.set(list({ s1: 1, s2: 1 }))
    // Two main views: ambiguous, so no active session.
    expect(active.getSnapshot()).toBeNull()
    sessions.set(list({ s1: 0, s2: 0 }))
    expect(active.getSnapshot()).toBeNull()

    unsubscribe()
    expect(mounted.listenerCount()).toBe(0)
    expect(sessions.listenerCount()).toBe(0)
  })
})

describe('focus lease controller', () => {
  let transport: FakeTransport
  let doc: FakeDocument
  let win: EventTarget
  let active: ReturnType<typeof observable<string | null>>
  let controller: FocusLeaseController

  const create = () => {
    controller = createFocusLeaseController({
      activeSession: active,
      transport,
      doc: doc as unknown as Document,
      win: win as unknown as Window,
      ownerId: 'tab-1',
    })
    return controller
  }

  beforeEach(() => {
    vi.useFakeTimers()
    transport = new FakeTransport()
    doc = new FakeDocument()
    win = new EventTarget()
    active = observable<string | null>('s1')
  })

  afterEach(() => {
    controller?.dispose()
    vi.useRealTimers()
  })

  it('claims the lease for the visible, focused session and renews every 10 s', async () => {
    create()
    await flush()
    expect(transport.posts).toHaveLength(1)
    expect(transport.posts[0]).toMatchObject({
      url: CACHELINE_CLIENT_URLS.FOCUS,
      body: { sessionId: 's1', focused: true, visible: true, leaseTtlMs: 25_000, ownerId: 'tab-1', generation: 1 },
    })
    transport.posts[0]!.deferred.resolve(ack())
    await flush()

    await vi.advanceTimersByTimeAsync(9_999)
    expect(transport.posts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(transport.posts).toHaveLength(2)
    // Renewals keep the owner and advance the generation.
    expect(transport.posts[1]!.body).toMatchObject({ sessionId: 's1', focused: true, ownerId: 'tab-1', generation: 2 })
  })

  it('treats a malformed or negative focus ack as a failure and retries', async () => {
    create()
    await flush()
    transport.posts[0]!.deferred.resolve({ ok: false, focusedSessionId: null, expiresAtMs: null, revision: 3 })
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(transport.posts).toHaveLength(2)
    transport.posts[1]!.deferred.resolve({ ok: true })
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(transport.posts).toHaveLength(3)
    expect(transport.posts.map((call) => (call.body as { generation: number }).generation)).toEqual([1, 2, 3])
  })

  it('generates a stable per-tab owner id when none is injected', () => {
    const a = createFocusLeaseController({ activeSession: observable<string | null>(null), transport: new FakeTransport(), doc: doc as unknown as Document, win: new EventTarget() as unknown as Window })
    const b = createFocusLeaseController({ activeSession: observable<string | null>(null), transport: new FakeTransport(), doc: doc as unknown as Document, win: new EventTarget() as unknown as Window })
    expect(a.ownerId).toMatch(/\S{8,}/)
    expect(a.ownerId).not.toBe(b.ownerId)
    a.dispose()
    b.dispose()
  })

  it('coalesces edges fired in the same task into one heartbeat', async () => {
    create()
    await flush()
    transport.posts[0]!.deferred.resolve(ack())
    await flush()

    doc.focused = false
    win.dispatchEvent(new Event('blur'))
    doc.setVisibility('hidden')
    await flush()
    expect(transport.posts).toHaveLength(2)
    // Releases always name the session this tab claimed (never null), with owner and next generation.
    expect(transport.posts[1]!.body).toEqual({ sessionId: 's1', focused: false, visible: false, ownerId: 'tab-1', generation: 2 })
  })

  it('aborts a stale in-flight claim and sends the latest state once it settles', async () => {
    create()
    await flush()
    const first = transport.posts[0]!
    active.set('s2')
    await flush()
    expect(first.signal?.aborted).toBe(true)
    await flush()
    expect(transport.posts).toHaveLength(2)
    expect(transport.posts[1]!.body).toMatchObject({ sessionId: 's2', focused: true, visible: true, ownerId: 'tab-1', generation: 2 })
  })

  it('releases only the lease this tab owns on pagehide (multi-tab safe)', async () => {
    create()
    await flush()
    transport.posts[0]!.deferred.resolve(ack())
    await flush()

    win.dispatchEvent(new Event('pagehide'))
    expect(transport.beacons).toEqual([
      { url: CACHELINE_CLIENT_URLS.FOCUS, body: { sessionId: 's1', focused: false, visible: false, ownerId: 'tab-1', generation: 2 } },
    ])

    // Coming back claims again under the same owner with a newer generation.
    win.dispatchEvent(new Event('pageshow'))
    await flush()
    expect(transport.posts.at(-1)!.body).toMatchObject({ sessionId: 's1', focused: true, ownerId: 'tab-1', generation: 3 })

    // A background tab that never claimed must not clear another tab's lease.
    const otherTransport = new FakeTransport()
    const otherDoc = new FakeDocument()
    otherDoc.visibilityState = 'hidden'
    const otherWin = new EventTarget()
    const other = createFocusLeaseController({
      activeSession: observable<string | null>('s1'),
      transport: otherTransport,
      doc: otherDoc as unknown as Document,
      win: otherWin as unknown as Window,
    })
    await flush()
    otherWin.dispatchEvent(new Event('pagehide'))
    other.dispose()
    expect(otherTransport.posts).toEqual([])
    expect(otherTransport.beacons).toEqual([])
  })

  it('releases the owned lease once on dispose and detaches every listener', async () => {
    const removeDoc = vi.spyOn(doc, 'removeEventListener')
    const removeWin = vi.spyOn(win, 'removeEventListener')
    create()
    await flush()
    transport.posts[0]!.deferred.resolve(ack())
    await flush()

    controller.dispose()
    controller.dispose()
    expect(transport.beacons).toHaveLength(1)
    expect(transport.beacons[0]!.body).toEqual({ sessionId: 's1', focused: false, visible: false, ownerId: 'tab-1', generation: 2 })
    expect(removeDoc).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    expect(removeWin.mock.calls.map(([type]) => type).sort()).toEqual(['blur', 'focus', 'pagehide', 'pageshow'])
    expect(vi.getTimerCount()).toBe(0)

    active.set('s3')
    win.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(transport.posts).toHaveLength(1)
  })
})
