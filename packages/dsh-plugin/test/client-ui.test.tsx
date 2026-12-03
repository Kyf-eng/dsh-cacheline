// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { act, cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CachelineStateSnapshot } from '../src/shared/protocol.js'
import * as primitives from './mocks/dsh-primitives.js'
import { apply, inject, name } from '../src/client/index.js'
import { bindSessionActions, type CachelineInjectFace, type CachelineSlotProps } from '../src/client/inject.js'
import { CACHELINE_LOCALE_NS, en, LOCALE_TABLE, zh } from '../src/client/locales.js'
import { createCachelineStore, type CachelineStore } from '../src/client/store.js'
import { createCachelineUiStore, type CachelineUiState, type CachelineUiStore, type LastApprovalInfo } from '../src/client/ui-store.js'
import { DrawerTitle } from '../src/client/components/DrawerTitle.js'
import { StatusPill } from '../src/client/components/StatusPill.js'
import { XRayDrawer } from '../src/client/components/XRayDrawer.js'
import {
  attribution,
  BASE_MS,
  bindHook,
  createMockContext,
  createTranslator,
  DEFAULT_CONFIG,
  FakeDocument,
  FakeTransport,
  flushMicrotasks,
  GlobalEventSource,
  HOST_ID,
  makeBlame,
  makeBreakpoint,
  makeEvaluation,
  makeHealth,
  makeLedger,
  makeManualProbe,
  makePolicy,
  makeProbe,
  makeProfile,
  makeRule,
  makeSession,
  makeSnapshot,
  makeUsage,
  policyWithRules,
  sectionAt,
  segment,
  stubNetwork,
  type PostCall,
} from './client-fixtures.js'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const translators: ReturnType<typeof createTranslator>[] = []

// ---------------------------------------------------------------------------------------------
// Harness

interface Harness {
  readonly transport: FakeTransport
  readonly store: CachelineStore
  readonly uiStore: CachelineUiStore
  readonly openWorkbench: ReturnType<typeof vi.fn>
  readonly props: CachelineSlotProps
  push(snapshot: CachelineStateSnapshot): void
  respond(call: PostCall | undefined, patch?: Partial<CachelineStateSnapshot>, ok?: boolean, extra?: Record<string, unknown>): Promise<void>
}

let generatedAtMs = BASE_MS
let harnesses: Harness[] = []

/** `snapshot: null` keeps the store connecting (no snapshot admitted yet). */
function setup(
  snapshot: CachelineStateSnapshot | null = makeSnapshot(),
  ui: Partial<CachelineUiState> = {},
  dict: Readonly<Record<string, string>> = en,
): Harness {
  const transport = new FakeTransport()
  const store = createCachelineStore({
    transport,
    doc: new FakeDocument(),
    win: new EventTarget() as unknown as Window,
    monoNow: () => Date.now(),
    random: () => 0.5,
  })
  const uiStore = createCachelineUiStore(ui)
  const openWorkbench = vi.fn()
  const actions = bindSessionActions(store, uiStore, 's1', openWorkbench)
  const translator = createTranslator(dict)
  translators.push(translator)
  if (snapshot !== null) transport.source.emit('snapshot', snapshot)
  const nextRevision = (revision: number | undefined) =>
    Math.max(revision ?? 0, (store.getSnapshot().server?.revision ?? 0) + 1)
  const harness: Harness = {
    transport,
    store,
    uiStore,
    openWorkbench,
    props: {
      useCacheline: bindHook(store),
      useClock: bindHook(store.clock),
      useUi: bindHook(uiStore),
      actions,
      t: translator.t,
      sessionId: 's1',
    },
    push(next) {
      // A pushed snapshot is always newer than what the store has seen.
      act(() => transport.source.emit('snapshot', { ...next, revision: nextRevision(next.revision) }))
    },
    async respond(call, patch = {}, ok = true, extra = {}) {
      if (!call) throw new Error('expected an action POST')
      const current = store.getSnapshot().server ?? makeSnapshot()
      await act(async () => {
        call.deferred.resolve({
          ok,
          ...(ok ? {} : { error: 'nope' }),
          ...extra,
          state: { ...current, ...patch, revision: nextRevision(patch.revision), generatedAtMs: ++generatedAtMs },
        })
        await flushMicrotasks()
      })
    },
  }
  harnesses.push(harness)
  return harness
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const announcer = () => document.querySelector('[data-announcer]')?.textContent ?? ''
const bodies = (h: Harness, type: string) => h.transport.postsOfType(type).map((call) => call.body)
const clockTime = (ms: number) => new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(ms)
const lastApproval = (sectionName: string, undoToken = 'tok-7'): LastApprovalInfo => ({
  sessionId: 's1', hostInstanceId: HOST_ID, sectionName, sourcePlugin: null, undoToken, appliedInMode: 'with-approved-overrides',
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(BASE_MS)
  generatedAtMs = BASE_MS
})

afterEach(() => {
  cleanup()
  for (const harness of harnesses) harness.store.dispose()
  harnesses = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const translator of translators.splice(0)) expect([...translator.missing]).toEqual([])
})

// ---------------------------------------------------------------------------------------------
// Locales

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    return /\.tsx?$/.test(entry) && !entry.endsWith('locales.ts') ? [full] : []
  })
}

const clientSource = () => sourceFiles(path.join(pkgRoot, 'src', 'client')).map((file) => readFileSync(file, 'utf8')).join('\n')

describe('locales', () => {
  it('is one table of [zh, en] pairs and [zh, en one, en other] plurals', () => {
    const entries = Object.entries(LOCALE_TABLE)
    expect(entries.length).toBeGreaterThan(300)
    let plurals = 0
    for (const [key, entry] of entries) {
      expect([2, 3], key).toContain(entry.length)
      for (const text of entry) expect(typeof text, key).toBe('string')
      if (entry.length === 3) {
        plurals++
        expect(zh[`${key}.one`]).toBe(entry[0])
        expect(zh[`${key}.other`]).toBe(entry[0])
        expect(en[`${key}.one`]).toBe(entry[1])
        expect(en[`${key}.other`]).toBe(entry[2])
        expect(en[key]).toBeUndefined()
      } else {
        expect([zh[key], en[key]]).toEqual([entry[0], entry[1]])
      }
    }
    expect(plurals).toBeGreaterThan(5)
    expect(Object.keys(en)).toHaveLength(entries.length + plurals)
  })

  it('zh and en share every key, placeholder and plural pair', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    const params = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
    for (const key of Object.keys(zh)) expect(params(zh[key]!), key).toEqual(params(en[key]!))
    for (const key of Object.keys(en)) {
      if (key.endsWith('.one')) expect(en[key.replace(/\.one$/, '.other')], key).toBeDefined()
      if (key.endsWith('.other')) expect(en[key.replace(/\.other$/, '.one')], key).toBeDefined()
    }
    expect(zh['meta.localeTag']).toBe('zh-CN')
    expect(en['meta.localeTag']).toBe('en-US')
    expect(zh['ka.lock']).toBe('临时加时锁')
    expect(zh['seg.st.hit']).toBe('前缀一致')
    expect(en['xr.lg.bp']).toBe('Planned cache breakpoint')
    expect(zh['xr.lg.bp']).toBe('计划缓存断点')
    expect(zh['led.netPartial']).toBe('已核算小计')
  })

  it('has no unused keys: each is referenced literally or through a dynamic prefix', () => {
    const source = clientSource()
    const literal = (key: string) => source.includes(`'${key}'`)
    const dynamicPrefix = (key: string) => {
      const parts = key.split('.')
      for (let i = parts.length - 1; i > 0; i--) {
        if (source.includes(`\`${parts.slice(0, i).join('.')}.\${`)) return true
      }
      return false
    }
    const plural = (key: string) => /\.(one|other)$/.test(key) && literal(key.replace(/\.(one|other)$/, ''))
    const unused = Object.keys(en).filter((key) => !literal(key) && !dynamicPrefix(key) && !plural(key))
    expect(unused).toEqual([])
  })

  it('defines every literal key used in src/client (t calls, plurals, key tables)', () => {
    const namespaces = [...new Set(Object.keys(en).map((key) => key.split('.')[0]))].join('|')
    const keyLiteral = new RegExp(`'((?:${namespaces})\\.[\\w.-]+)'`, 'g')
    const used = [...new Set([...clientSource().matchAll(keyLiteral)].map((match) => match[1]!))]
    expect(used.length).toBeGreaterThan(200)
    const missing = used.filter((key) => en[key] === undefined && en[`${key}.one`] === undefined)
    expect(missing).toEqual([])
    // Every literal `t('…')` / `plural('…')` call in particular.
    const calls = [...clientSource().matchAll(/\b(?:t|plural)\(\s*'([^']+)'/g)].map((match) => match[1]!)
    expect(calls.length).toBeGreaterThan(150)
    expect(calls.filter((key) => en[key] === undefined && en[`${key}.one`] === undefined)).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// Status pill

function pillSnapshot(patch: Parameters<typeof makeSession>[0] = {}) {
  return makeSnapshot({
    sessions: [
      makeSession({
        evaluation: makeEvaluation({ expiresAtMs: BASE_MS + 150_000 }),
        ledger: makeLedger({ turns: 3, observedHitRate: 0.4, netSavingsUsd: 0.25, accountedNetSavingsUsd: 0.25 }),
        ...patch,
      }),
    ],
  })
}

describe('StatusPill', () => {
  it('renders the TTL ring, provider hit rate, countdown and net savings, ticking each second', async () => {
    const { props } = setup(pillSnapshot())
    const { container } = render(<StatusPill {...props} />)
    const group = screen.getByRole('group', { name: 'Cacheline cache status' })
    expect(group.dataset.state).toBe('warm')
    expect(container.querySelector('svg[data-progress]')?.getAttribute('data-progress')).toBe('0.500')
    const button = () => screen.getByRole('button', { name: /^Open cache panel/ })
    expect(within(button()).getByText('40% hit')).toBeTruthy()
    expect(within(button()).getByText('2:30')).toBeTruthy()
    expect(within(button()).getByText('Net $0.250')).toBeTruthy()
    expect(button().getAttribute('aria-label')).toBe('Open cache panel: 40% hit, Cache warm, expires in 2:30, Net $0.250')

    await tick(1_000)
    expect(within(button()).getByText('2:29')).toBeTruthy()
    await tick(59_000)
    expect(group.dataset.state).toBe('warm')
    await tick(31_000)
    // Expiring is spelled out (and the ring changes shape), never told by color alone.
    expect(screen.getByRole('group', { name: 'Cacheline cache status' }).dataset.state).toBe('expiring')
    expect(within(button()).getByText('Expiring 0:59')).toBeTruthy()
    expect(button().getAttribute('aria-label')).toContain('Cache expiring soon, expires in 0:59')
  })

  it('never shows a fake 0%: unreported hit rate and a labelled partial subtotal with correct plurals', () => {
    const { props } = setup(pillSnapshot({
      ledger: makeLedger({ turns: 3, unreportedTurns: 2, unpricedTurns: 1, accountedNetSavingsUsd: 0.12 }),
    }))
    const { container } = render(<StatusPill {...props} />)
    expect(screen.getByText('Not reported')).toBeTruthy()
    // Same wording as the drawer's ledger: an accounted subtotal, never a net figure.
    expect(screen.getByText('Accounted subtotal $0.120')).toBeTruthy()
    const button = screen.getByRole('button', { name: /^Open cache panel/ })
    expect(button.textContent).not.toMatch(/\b0%/)
    expect(container.textContent).toContain('Accounted subtotal $0.120, 2 turns unreported, 1 turn unpriced')
    cleanup()
    const one = setup(pillSnapshot({ ledger: makeLedger({ turns: 2, unreportedTurns: 1, accountedNetSavingsUsd: 0.1 }) }))
    const rendered = render(<StatusPill {...one.props} />)
    expect(rendered.container.textContent).toContain('1 turn unreported')
    cleanup()
    // Unpriced renewals alone also explain why net savings is unknown.
    const probes = setup(pillSnapshot({ ledger: makeLedger({ turns: 2, probes: 3, unpricedProbes: 3, accountedNetSavingsUsd: 0.1 }) }))
    expect(render(<StatusPill {...probes.props} />).container.textContent).toContain('Accounted subtotal $0.100, 3 renewals unpriced')
  })

  it('keeps the dark tooltip readable in the light theme (its own label token, never page labels)', () => {
    const cssText = readFileSync(path.join(pkgRoot, 'src/client/components/StatusPill.module.css'), 'utf8')
    expect(cssText).toMatch(/\.ts \{\s*color: var\(--dsw-alias-tooltip-label\);\s*font-weight: 600;/)
    expect(cssText).toMatch(/\.tq \{\s*opacity: 0\.75;\s*\}/)
    expect(cssText).not.toMatch(/\.(ts|tq) \{[^}]*--dsw-alias-label-/)
  })

  it('renders two sibling buttons (never nested) with portaled top tooltips', () => {
    const { props, openWorkbench } = setup(pillSnapshot())
    const { container } = render(<StatusPill {...props} />)
    const group = screen.getByRole('group', { name: 'Cacheline cache status' })
    expect(within(group).getAllByRole('button')).toHaveLength(2)
    expect(container.querySelector('button button')).toBeNull()
    const tooltips = [...container.querySelectorAll<HTMLElement>('[data-mock-tooltip]')]
    expect(tooltips).toHaveLength(2)
    for (const tooltip of tooltips) {
      expect(tooltip.dataset).toMatchObject({ portal: 'true', side: 'top', delay: '200' })
    }
    fireEvent.click(screen.getByRole('button', { name: /^Open cache panel/ }))
    expect(openWorkbench).toHaveBeenCalledTimes(1)
  })

  it('toggles a bounded Overtime Lock optimistically and rolls back on failure', async () => {
    const { props, transport, respond } = setup(pillSnapshot())
    render(<StatusPill {...props} />)
    // A fixed name; the state is `aria-pressed` and the 30-minute detail lives in the tooltip.
    const lock = screen.getByRole('button', { name: 'Overtime Lock' })
    expect(lock.getAttribute('aria-pressed')).toBe('false')
    expect(document.body.textContent).toContain('Lock for 30 min: keeps the cache warm while you’re away')

    fireEvent.click(lock)
    const [call] = transport.postsOfType('set-overtime-lock')
    expect(call!.body).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs: 30 * 60_000 })
    expect(screen.getByRole('button', { name: 'Overtime Lock' }).getAttribute('aria-pressed')).toBe('true')

    await respond(call, {}, false)
    expect(screen.getByRole('button', { name: 'Overtime Lock' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('keeps keyboard focus on the lock button when locking an unknown-TTL session (no remount)', async () => {
    // No expiry and no lock: the pill is untimed until the lock (with a deadline) lands.
    const { props, transport, respond } = setup(makeSnapshot())
    render(<StatusPill {...props} />)
    const lock = screen.getByRole('button', { name: 'Overtime Lock' })
    act(() => lock.focus())
    fireEvent.click(lock)
    expect(lock.getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).toBe(lock)
    await tick(1_000)
    await respond(transport.postsOfType('set-overtime-lock')[0], {
      sessions: [makeSession({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 30 * 60_000 } })],
    })
    expect(document.activeElement).toBe(lock)
    fireEvent.click(lock)
    expect(screen.getByRole('button', { name: 'Overtime Lock' })).toBe(lock)
    expect(lock.getAttribute('aria-pressed')).toBe('false')
    expect(document.activeElement).toBe(lock)
  })

  it('shows an expired lock as off as soon as the shared clock passes its deadline', async () => {
    const { props } = setup(pillSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 2_000 } }))
    render(<StatusPill {...props} />)
    expect(screen.getByRole('button', { name: 'Overtime Lock' }).getAttribute('aria-pressed')).toBe('true')
    await tick(2_000)
    expect(screen.getByRole('button', { name: 'Overtime Lock' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('chooses density from the width left after sibling dock pills, and marks stale data', () => {
    let callback: ((entries: { target: Element; contentRect: { width: number } }[]) => void) | null = null
    const observed: Element[] = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: typeof callback) {
        callback = cb
      }
      observe(target: Element) {
        observed.push(target)
      }
      disconnect() {}
    })
    const { props, transport } = setup(pillSnapshot())
    const { container } = render(
      <div data-composer-dock="">
        <span data-sibling="">tokens</span>
        <span>
          <StatusPill {...props} />
        </span>
      </div>,
    )
    const dock = container.querySelector<HTMLElement>('[data-composer-dock]')!
    const sibling = container.querySelector<HTMLElement>('[data-sibling]')!
    vi.spyOn(sibling, 'getBoundingClientRect').mockReturnValue({ width: 200 } as DOMRect)
    const anchor = container.querySelector<HTMLElement>('[data-composer-stat="cacheline"]')!
    // The dock and the sibling pills are observed; never the pill itself.
    expect(observed).toEqual([dock, sibling])

    act(() => callback!([{ target: dock, contentRect: { width: 480 } }]))
    expect(anchor.dataset.density).toBe('full')
    act(() => callback!([{ target: dock, contentRect: { width: 420 } }]))
    // 420px dock minus a 200px sibling is too narrow for the full pill.
    expect(anchor.dataset.density).toBe('compact')
    expect(screen.getByText('40% hit')).toBeTruthy()
    expect(screen.queryByText('2:30')).toBeNull()
    act(() => callback!([{ target: dock, contentRect: { width: 300 } }]))
    expect(anchor.dataset.density).toBe('minimal')
    expect(screen.queryByText('40% hit')).toBeNull()

    act(() => transport.source.fail())
    expect(screen.getByRole('group', { name: 'Cacheline cache status' }).dataset.stale).toBe('true')
  })
})

describe('StatusPill v2', () => {
  it('locks for the 30-minute preset from the dock, which the drawer then shows as pressed', async () => {
    const h = setup(pillSnapshot())
    render(
      <>
        <StatusPill {...h.props} />
        <XRayDrawer {...h.props} />
      </>,
    )
    act(() => h.uiStore.setTab('keepalive'))
    const pillLock = within(screen.getByRole('group', { name: 'Cacheline cache status' })).getByRole('button', { name: 'Overtime Lock' })
    fireEvent.click(pillLock)
    expect(bodies(h, 'set-overtime-lock')).toEqual([{ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs: 1_800_000 }])
    // The host computes the deadline; the memo records the one it acknowledged.
    const deadline = BASE_MS + 1_800_000
    await h.respond(h.transport.postsOfType('set-overtime-lock')[0], {
      sessions: [pillSnapshot().sessions[0]!].map((session) => ({ ...session, overtimeLock: { enabled: true, expiresAtMs: deadline } })),
    })
    expect(h.uiStore.getSnapshot().lockMemo.s1).toEqual({ preset: '30m', expiresAtMs: deadline })
    const presets = within(screen.getByRole('group', { name: 'Lock duration' }))
    expect(presets.getByRole('button', { name: '30 min' }).getAttribute('aria-pressed')).toBe('true')
    // The tooltip uses the drawer's lock wording.
    expect(document.body.textContent).toContain('Overtime Lock: On · turns off in 30:00')
    fireEvent.click(pillLock)
    expect(bodies(h, 'set-overtime-lock').at(-1)).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: false })
    await h.respond(h.transport.postsOfType('set-overtime-lock').at(-1), { sessions: pillSnapshot().sessions })
    expect(h.uiStore.getSnapshot().lockMemo.s1).toBeUndefined()
  })

  it('keeps stale values undimmed and spells out an expiring TTL in the warn style', async () => {
    const cssText = readFileSync(path.join(pkgRoot, 'src/client/components/StatusPill.module.css'), 'utf8')
    const stale = [...cssText.matchAll(/\[data-stale='true'\][^{]*\{([^}]*)\}/g)].map((match) => match[1]!)
    expect(stale.length).toBeGreaterThan(0)
    for (const rule of stale) expect(rule).not.toMatch(/opacity/)
    expect(cssText).toMatch(/\[data-state='expiring'\] \.ttl \{[^}]*color: var\(--p-warn\);[^}]*font-weight: 500;/)
    expect(cssText).not.toMatch(/state-warn-label\);?\s*\}/)

    const h = setup(pillSnapshot({ evaluation: makeEvaluation({ expiresAtMs: BASE_MS + 50_000 }) }))
    render(<StatusPill {...h.props} />)
    const group = screen.getByRole('group', { name: 'Cacheline cache status' })
    expect(group.dataset.state).toBe('expiring')
    expect(within(group).getByText('Expiring 0:50').className).toMatch(/ttl/)
    act(() => h.transport.source.fail())
    expect(group.dataset.stale).toBe('true')
  })
})

// ---------------------------------------------------------------------------------------------
// Drawer shell

describe('drawer shell', () => {
  it('renders the title with link state and an honest hit rate', () => {
    const { props, push } = setup(makeSnapshot())
    const { container } = render(<DrawerTitle {...props} />)
    expect(screen.getByText('Cacheline')).toBeTruthy()
    expect(screen.getByText('Not reported')).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Live' })).toBeTruthy()
    expect(container.querySelector('[data-state-dot]')?.getAttribute('data-state-dot')).toBe('done')
    push(makeSnapshot({ generatedAtMs: BASE_MS + 1, sessions: [makeSession({ ledger: makeLedger({ observedHitRate: 0.873 }) })] }))
    expect(screen.getByText('87% hit')).toBeTruthy()
  })

  it('exposes three tabs with roving focus, Arrow / Home / End activation and aria-controls only on the selected one', () => {
    const h = setup(makeSnapshot())
    render(<XRayDrawer {...h.props} />)
    const tabs = () => within(screen.getByRole('tablist', { name: 'Cacheline views' })).getAllByRole('tab')
    const panel = () => screen.getByRole('tabpanel')
    expect(tabs().map((tab) => tab.textContent)).toEqual(['X-Ray', 'Keepalive & ledger', 'Health'])
    expect(tabs().map((tab) => tab.getAttribute('aria-controls'))).toEqual([panel().id, null, null])
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([0, -1, -1])
    expect(panel().getAttribute('aria-labelledby')).toBe(tabs()[0]!.id)
    // The tab bar stays pinned above the panel, which is the only scroller.
    expect(panel().contains(screen.getByRole('tablist'))).toBe(false)
    expect(panel().previousElementSibling!.contains(screen.getByRole('tablist'))).toBe(true)
    // A live push keeps the same scroller (and its scroll position); only a tab change remounts it.
    const first = panel()
    h.push(makeSnapshot({ generatedAtMs: BASE_MS + 1 }))
    expect(panel()).toBe(first)

    act(() => tabs()[0]!.focus())
    fireEvent.keyDown(tabs()[0]!, { key: 'ArrowRight' })
    expect(h.uiStore.getSnapshot().tab).toBe('keepalive')
    expect(panel()).not.toBe(first)
    expect(document.activeElement).toBe(tabs()[1])
    expect(tabs().map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    expect(tabs().map((tab) => tab.getAttribute('aria-controls'))).toEqual([null, panel().id, null])
    fireEvent.keyDown(tabs()[1]!, { key: 'End' })
    expect(h.uiStore.getSnapshot().tab).toBe('health')
    fireEvent.keyDown(tabs()[2]!, { key: 'ArrowRight' })
    expect(h.uiStore.getSnapshot().tab).toBe('health')
    fireEvent.keyDown(tabs()[2]!, { key: 'Home' })
    expect(h.uiStore.getSnapshot().tab).toBe('xray')
    expect(document.activeElement).toBe(tabs()[0])
    fireEvent.keyDown(tabs()[0]!, { key: 'ArrowLeft' })
    expect(h.uiStore.getSnapshot().tab).toBe('xray')
    fireEvent.click(tabs()[2]!)
    expect(h.uiStore.getSnapshot().tab).toBe('health')
  })

  it('shows six live states with a dot next to the text, using the real capture time', () => {
    const live = () => {
      const dot = document.querySelector<HTMLElement>('[data-s][aria-hidden="true"]')!
      return [dot.dataset.s, dot.nextElementSibling?.textContent]
    }
    const connecting = setup(null)
    const first = render(<XRayDrawer {...connecting.props} />)
    expect(live()).toEqual(['off', 'Connecting'])
    first.unmount()

    const h = setup(makeSnapshot({ sessions: [makeSession({ latestGeneration: null })] }))
    render(<XRayDrawer {...h.props} />)
    expect(live()).toEqual(['off', 'No request captured yet'])
    h.push(makeSnapshot({ sessions: [makeSession({ isGenerating: true, latestGeneration: 7 })] }))
    expect(live()).toEqual(['acc', 'Turn 7 · generating…'])
    h.push(makeSnapshot({ sessions: [makeSession({ latestGeneration: 7, lastTurnAtMs: BASE_MS - 65_000 })] }))
    expect(live()).toEqual(['ok', `Turn 7 · ${clockTime(BASE_MS - 65_000)}`])
    act(() => h.transport.source.fail())
    expect(live()).toEqual(['warn', 'Reconnecting'])
    expect(screen.getByText('Reconnecting…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect now' }))
    expect(h.transport.sources).toHaveLength(2)
    h.push({ ...makeSnapshot(), version: 2 } as unknown as CachelineStateSnapshot)
    expect(live()).toEqual(['bad', 'Incompatible version'])
    expect(screen.getByRole('alert').textContent).toContain('versions differ')
  })

  it('keeps action errors until dismissed, follows the selected session and keeps the announcer mounted', async () => {
    const h = setup(makeSnapshot({
      sessions: [makeSession(), makeSession({ sessionId: 's2', model: 'claude-sonnet', latestBlame: makeBlame({ sessionId: 's2' }) })],
    }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    expect(document.querySelector('[data-announcer][aria-live="polite"][aria-atomic="true"]')).not.toBeNull()
    const switcher = screen.getByLabelText('Session') as HTMLSelectElement
    expect([...switcher.options].map((option) => option.textContent)).toEqual([
      'Follow current session', 'deepseek-chat · s1', 'claude-sonnet · s2',
    ])
    fireEvent.change(switcher, { target: { value: 's2' } })
    fireEvent.click(screen.getByRole('switch', { name: 'Overtime Lock' }))
    expect(h.transport.posts[0]!.body).toMatchObject({ type: 'set-overtime-lock', sessionId: 's2', enabled: true })

    await h.respond(h.transport.posts[0], {}, false)
    // WCAG 2.2.1: no timed auto-dismissal.
    await tick(60_000)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe('That didn’t work: nope')
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(switcher, { target: { value: '' } })
    expect(h.uiStore.getSnapshot().selectedSessionId).toBeNull()
  })

  it('never duplicates DOM ids across two panes and opens exactly one settings dialog', () => {
    const h = setup(xraySnapshot({ healthBoard: [makeHealth('env', 'D')] }))
    const { rerender } = render(
      <>
        <XRayDrawer {...h.props} />
        <XRayDrawer {...h.props} />
      </>,
    )
    for (const tab of ['xray', 'keepalive', 'health'] as const) {
      act(() => h.uiStore.setTab(tab))
      const ids = [...document.querySelectorAll('[id]')].map((element) => element.id)
      expect(ids.length).toBeGreaterThan(2)
      expect(new Set(ids).size).toBe(ids.length)
    }
    act(() => h.uiStore.setTab('keepalive'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Settings' })[1]!)
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(h.uiStore.getSnapshot().settingsOwner).not.toBeNull()
    // Unmounting the owning (second) pane closes its dialog; the remaining pane never opened one.
    rerender(<XRayDrawer {...h.props} />)
    expect(h.uiStore.getSnapshot().settingsOwner).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders every tab in zh with Chinese punctuation and zero raw keys', () => {
    const { props } = setup(xraySnapshot({ healthBoard: [makeHealth('env', 'D', { comparedTurns: 1, invalidations: 1 })] }, {
      latestToolDrift: { hasDrift: true, added: ['web_search', 'fetch'], removed: [], changed: [] },
      latestBreakpoints: [makeBreakpoint('system-section', 'identity', 4_000)],
    }), {}, zh)
    const { container } = render(<XRayDrawer {...props} />)
    expect(screen.getByText('计划缓存断点')).toBeTruthy()
    expect(screen.getByText('工具定义变了：+web_search、fetch')).toBeTruthy()
    expect(container.textContent).toContain('服务商命中 · 最近一轮')
    expect(container.textContent).toContain('本地估算，不代表服务商计费')
    expect(container.textContent).toContain('第 2 轮 ← 第 1 轮')
    fireEvent.click(screen.getByRole('tab', { name: '保活与账本' }))
    expect(screen.getByRole('heading', { name: '临时加时锁' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: '临时加时锁' })).toBeTruthy()
    expect(container.textContent).toMatch(/这次约 (US)?\$0\.0021/)
    fireEvent.click(screen.getByRole('tab', { name: '健康度' }))
    expect(screen.getByRole('button', { name: '在透视里查看 env' })).toBeTruthy()
    expect(container.textContent).toContain('1 轮里让缓存失效 1 次')
    expect(container.textContent).not.toMatch(/⟦|\b(xr|seg|ka|led|set|hb|dr|pill|why)\.[a-z]/)
    expect(container.textContent).not.toMatch(/[一-鿿]: /)
  })
})

// ---------------------------------------------------------------------------------------------
// X-Ray tab

const ID = attribution('section', 'identity', { risk: 'high' })
const ENV_LOW = attribution('section', 'env', { risk: 'low' })
const BASH = attribution('tool', 'tool:bash')
const USER = attribution('message', 'user#3')

function xraySession(patch: Parameters<typeof makeSession>[0] = {}) {
  return makeSession({
    latestBlame: makeBlame({
      culprit: { attribution: ENV_LOW, recommendation: 'review-dynamic-section', volatileVariables: [] },
      segments: [
        segment(0, 4_000, 'cached', ID),
        segment(4_000, 4_200, 'mutated', ENV_LOW),
        segment(4_200, 9_000, 'invalidated-downstream', BASH),
        segment(9_000, 10_000, 'new-tail', USER),
      ],
    }),
    latestSections: [sectionAt('identity', 0, 4_000, 'static-prefix', 'high', ['protected-anchor']), sectionAt('env', 4_000, 4_200)],
    latestUsage: makeUsage({ inputTokens: 6_000, cacheReadTokens: 4_000, cacheWriteTokens: 0 }),
    lastTurnAtMs: BASE_MS - 5_000,
    ...patch,
  })
}

function xraySnapshot(patch: Partial<CachelineStateSnapshot> = {}, sessionPatch: Parameters<typeof makeSession>[0] = {}) {
  return makeSnapshot({ sessions: [xraySession(sessionPatch)], ...patch })
}

const options = () => within(screen.getByRole('listbox', { name: 'Prompt segment strip' })).getAllByRole('option')
const notice = () => document.querySelector<HTMLElement>('[data-notice]')!
/** Text of the info tip beside `label` (the tooltip mock renders it right after its trigger). */
const tipOf = (scope: HTMLElement, label: string) => {
  const tip = within(scope).getByRole('button', { name: `About ${label}` }).nextElementSibling as HTMLElement
  expect([tip.dataset.portal, tip.dataset.side, tip.dataset.click, tip.dataset.max]).toEqual(['true', 'top', '', '280'])
  return tip.textContent
}
const rowOf = (label: string) => screen.getByRole('button', { name: label }).closest<HTMLElement>('[role="row"]')!
const inspector = () => screen.queryByRole('region', { name: 'Segment details' })
const approveButtons = () => screen.queryAllByRole('button', { name: /^Approve move to end/ })

describe('X-Ray tab', () => {
  it('shows the provider-reported hit and the local byte match side by side', () => {
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    const hits = screen.getByRole('region', { name: 'Cache hits this turn' })
    expect(hits.textContent).toContain('Provider hit · latest turnProvider-reported40.0%4,000 / 10,000 tokens read from cache')
    expect(hits.textContent).toContain('Local est.41.0%4,100 / 10,000 bytes match the last turn')
    // The billing caveat is one info tip on the local card; its "Local est." badge stays visible.
    expect(within(hits).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['About Local prefix match'])
    expect(tipOf(hits, 'Local prefix match')).toBe('A local estimate, not provider billing. Billing follows the provider’s report.')
    expect(within(hits).getByText('Local est.').closest('[hidden]')).toBeNull()
    const bars = hits.querySelectorAll<HTMLElement>('i[style]')
    expect([...bars].map((bar) => bar.style.width)).toEqual(['40%', '41%'])
    // The overall rate (shown on the pill) is named here, so the two numbers never look contradictory.
    h.push(xraySnapshot({}, { ledger: makeLedger({ observedHitRate: 0.72 }) }))
    expect(hits.textContent).toContain('4,000 / 10,000 tokens read from cacheOverall 72%')
  })

  it('labels an earlier turn’s rate while generating, shows — for unknown and a real 0% when reported', () => {
    const h = setup(xraySnapshot({}, {
      isGenerating: true,
      latestUsage: null,
      latestBlame: makeBlame({ providerHitRate: null }),
      ledger: makeLedger({ latestTurnHitRate: 0.3 }),
    }))
    render(<XRayDrawer {...h.props} />)
    const hits = () => screen.getByRole('region', { name: 'Cache hits this turn' })
    expect(hits().textContent).toContain('30.0%From the last reported turn, this turn is still generating')
    h.push(xraySnapshot({}, { latestUsage: null, latestBlame: makeBlame({ providerHitRate: null }) }))
    expect(hits().textContent).toContain('Provider-reported—No usage reported this turn')
    expect(hits().textContent).not.toMatch(/Provider-reported0/)
    h.push(xraySnapshot({}, { latestUsage: makeUsage({ cacheReadTokens: 0 }), latestBlame: makeBlame({ providerHitRate: 0 }) }))
    expect(hits().textContent).toContain('Provider-reported0%0 / 1,000 tokens read from cache')
  })

  it('shows the compare empty state on turn 1 and lists sections with their zones, still approvable', () => {
    const h = setup(makeSnapshot({
      sessions: [makeSession({ latestSections: [sectionAt('identity', 0, 800), sectionAt('memory', 802, 1_000, 'dynamic')] })],
    }))
    render(<XRayDrawer {...h.props} />)
    expect(screen.getByText('Two turns are needed to compare')).toBeTruthy()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByText(/^Turn 1 lists system sections only/)).toBeTruthy()
    const table = screen.getByRole('table', { name: 'Prompt segments' })
    expect(within(table).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[2]!.textContent)).toEqual(['Stable prefix', 'Dynamic'])
    expect(table.textContent).not.toContain('≈')
    fireEvent.click(screen.getByRole('button', { name: 'identity' }))
    fireEvent.click(within(inspector()!).getByRole('button', { name: 'Approve move to end' }))
    expect(bodies(h, 'approve-dynamic-section')).toEqual([expect.objectContaining({ sectionName: 'identity', switchModeTo: 'with-approved-overrides' })])
  })

  it('draws three aligned strip rows with breakpoint flags, the first-difference mark and a legend', () => {
    const h = setup(xraySnapshot({}, { latestBreakpoints: [makeBreakpoint('system-section', 'identity', 4_000)] }))
    render(<XRayDrawer {...h.props} />)
    const listbox = screen.getByRole('listbox', { name: 'Prompt segment strip' })
    expect(listbox.getAttribute('aria-orientation')).toBe('horizontal')
    const strip = listbox.parentElement!
    const ticks = listbox.previousElementSibling as HTMLElement
    const marks = strip.children[3] as HTMLElement
    expect(ticks.getAttribute('aria-hidden')).toBe('true')
    expect(marks.getAttribute('aria-hidden')).toBe('true')
    const weights = (row: Element) => [...row.children].map((child) => (child as HTMLElement).style.getPropertyValue('--w'))
    expect(weights(ticks)).toEqual(['4000', '200', '4800', '1000'])
    expect(weights(listbox)).toEqual(weights(ticks))
    expect(weights(marks)).toEqual(weights(ticks))
    expect(ticks.querySelector('[data-bp]')?.textContent).toBe('1')
    expect((marks.children[1] as HTMLElement).dataset.align).toBe('center')
    expect(marks.children[1]!.textContent).toBe('First difference')
    expect(options().map((option) => option.dataset.s)).toEqual(['hit', 'diff', 'collateral', 'new'])
    expect(options()[0]!.getAttribute('aria-label')).toBe('Prefix match: identity, 3.91 KB')
    expect(strip.querySelector('p')?.textContent).toBe('The first 3.91 KB match the last turn, the first difference is in “env”, 4.69 KB after it can’t hit')
    const legend = within(strip.lastElementChild as HTMLElement)
    expect(legend.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Prefix match', 'First difference', 'After first diff · cache miss', 'New or placed last', '1Planned cache breakpoint',
    ])
  })

  it('appends a zero-width end child to every row when the tail was removed', () => {
    const h = setup(xraySnapshot({}, {
      latestBlame: makeBlame({ firstDifferenceByte: 10_000, culprit: { attribution: attribution('section', 'gone'), recommendation: 'inspect-source', volatileVariables: [] } }),
    }))
    render(<XRayDrawer {...h.props} />)
    const listbox = screen.getByRole('listbox')
    const rows = [listbox.previousElementSibling!, listbox, listbox.parentElement!.children[3]!]
    for (const row of rows) expect(row.children).toHaveLength(5)
    expect(rows[2]!.lastElementChild!.textContent).toBe('End removed')
    expect(notice().textContent).toContain('“gone” at the end was removed.')
  })

  it('moves the roving focus with arrows, pins with Enter, and only consumes Escape when something is selected', () => {
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    expect(options().map((option) => option.tabIndex)).toEqual([0, -1, -1, -1])
    act(() => options()[0]!.focus())
    fireEvent.keyDown(options()[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(options()[1])
    expect(options().map((option) => option.tabIndex)).toEqual([-1, 0, -1, -1])
    expect(rowOf('env').hasAttribute('data-hover')).toBe(true)
    fireEvent.keyDown(options()[1]!, { key: 'End' })
    expect(document.activeElement).toBe(options()[3])
    fireEvent.keyDown(options()[3]!, { key: 'Home' })
    fireEvent.keyDown(options()[0]!, { key: 'ArrowRight' })
    fireEvent.keyDown(options()[1]!, { key: 'Enter' })
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('button', { name: 'env' }).getAttribute('aria-pressed')).toBe('true')
    expect(inspector()).not.toBeNull()

    const escape = createEvent.keyDown(options()[1]!, { key: 'Escape' })
    fireEvent(options()[1]!, escape)
    expect(escape.defaultPrevented).toBe(true)
    expect(inspector()).toBeNull()
    expect(options().every((option) => option.getAttribute('aria-selected') === 'false')).toBe(true)
    // Nothing selected: Escape bubbles so DSH can close the pane.
    const passThrough = createEvent.keyDown(options()[1]!, { key: 'Escape' })
    fireEvent(options()[1]!, passThrough)
    expect(passThrough.defaultPrevented).toBe(false)
  })

  it('cross-highlights hovered cells and rows, and pins from the row into an inline inspector', () => {
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    fireEvent.mouseEnter(rowOf('tool:bash'))
    expect(options()[2]!.hasAttribute('data-hover')).toBe(true)
    expect(inspector()).toBeNull()
    fireEvent.mouseEnter(options()[3]!)
    expect(rowOf('user#3').hasAttribute('data-hover')).toBe(true)
    fireEvent.mouseLeave(screen.getByRole('listbox'))
    expect(rowOf('user#3').hasAttribute('data-hover')).toBe(false)

    fireEvent.click(within(rowOf('tool:bash')).getAllByRole('cell')[0]!)
    const name = screen.getByRole('button', { name: 'tool:bash' })
    expect(name.getAttribute('aria-pressed')).toBe('true')
    const region = inspector()!
    expect(name.getAttribute('aria-controls')).toBe(region.id)
    expect(region.textContent).toContain('SourceTool')
    expect(region.textContent).toContain('PositionBytes 4,200–9,000')
    expect(region.textContent).toContain('Length4.69 KB, ≈ 1.2k tokens (est.)')
    expect(region.textContent).toContain('Share48%')
    expect(within(region).queryByRole('button')).toBeNull()
    fireEvent.click(name)
    expect(inspector()).toBeNull()
  })

  it('approves a low-risk culprit in one bound request, flips to approved, then undoes by token', async () => {
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    expect(notice().dataset.notice).toBe('approvable')
    // Downstream bytes are never called unchanged; the USD basis is the lost previous prefix.
    expect(notice().textContent).toContain('“env” changed mid-prompt, so the 4.69 KB (≈ 1.2k tokens) after it can’t reuse this prefix cache, rewriting the lost prefix costs ≈ $0.0004 more at verified prices')
    fireEvent.click(within(notice()).getByRole('button', { name: 'Approve move to end' }))
    expect(bodies(h, 'approve-dynamic-section')).toEqual([{
      type: 'approve-dynamic-section',
      sectionName: 'env',
      sessionId: 's1',
      sourcePlugin: null,
      reviewedRiskLevel: 'low',
      reviewedRiskReasons: [],
      switchModeTo: 'with-approved-overrides',
    }])
    // Optimistic: the rule and the mode switch land together; Undo waits for the token.
    expect(notice().dataset.notice).toBe('approved')
    expect(notice().textContent).toContain('Approving…')
    expect(within(notice()).getByRole('button', { name: 'Undo' }).getAttribute('aria-busy')).toBe('true')
    expect(document.activeElement).toBe(notice())

    await h.respond(h.transport.postsOfType('approve-dynamic-section')[0], {
      policy: policyWithRules([makeRule('env')], { mode: 'with-approved-overrides' }),
    }, true, { undoToken: 'tok-1' })
    expect(notice().textContent).toContain('Approved. From next turn, “env” goes as late as allowed.')
    expect(announcer()).toBe('Approved. From next turn, “env” goes as late as allowed.')
    expect(h.uiStore.getSnapshot().lastActiveMode).toBe('with-approved-overrides')
    expect(screen.getByRole('button', { name: 'env' }).parentElement!.textContent).toContain('Approved · applies next turn')
    fireEvent.click(within(notice()).getByRole('button', { name: 'Undo' }))
    expect(bodies(h, 'undo-approval')).toEqual([{ type: 'undo-approval', undoToken: 'tok-1' }])
    expect(approveButtons()).toHaveLength(0)
  })

  it('confirms medium and high risk in a warning dialog listing the exact reasons; Cancel posts nothing', () => {
    const h = setup(xraySnapshot({}, {
      latestSections: [sectionAt('env', 4_000, 4_200, 'static-prefix', 'medium', ['directive-language', 'positional-reference'])],
    }))
    render(<XRayDrawer {...h.props} />)
    fireEvent.click(within(notice()).getByRole('button', { name: 'Approve move to end…' }))
    let dialog = screen.getByRole('dialog', { name: 'Move “env”?' })
    expect(dialog.dataset.tone).toBe('warning')
    expect(within(dialog).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Guidance wording (“prefer / should”)',
      'Refers to positions (“above / below”)',
    ])
    expect(dialog.textContent).toContain('RiskMedium')
    expect(dialog.textContent).toContain('Not plain data; moving it may change how the model reads it.')
    expect(dialog.textContent).toContain('from the next turn; can be undone')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.transport.posts).toHaveLength(0)
    expect(document.activeElement).toBe(notice())

    fireEvent.click(within(notice()).getByRole('button', { name: 'Approve move to end…' }))
    dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'I understand, approve the move' }))
    expect(bodies(h, 'approve-dynamic-section')).toEqual([expect.objectContaining({
      reviewedRiskLevel: 'medium',
      reviewedRiskReasons: ['directive-language', 'positional-reference'],
      switchModeTo: 'with-approved-overrides',
    })])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('confirms high risk, and marks reasons added since the last approval on re-review', () => {
    const high = setup(xraySnapshot({}, { latestSections: [sectionAt('env', 4_000, 4_200, 'static-prefix', 'high', ['imperative-rule'])] }))
    const first = render(<XRayDrawer {...high.props} />)
    fireEvent.click(within(notice()).getByRole('button', { name: 'Approve move to end…' }))
    expect(screen.getByRole('dialog').textContent).toContain('RiskHigh')
    expect(screen.getByRole('dialog').textContent).toContain('Hard rules (“must / never”)')
    first.unmount()

    const h = setup(xraySnapshot({ policy: policyWithRules([makeRule('env', 'low', ['declarative-context'])]) }, {
      latestSections: [sectionAt('env', 4_000, 4_200, 'static-prefix', 'medium', ['declarative-context', 'directive-language'])],
    }))
    render(<XRayDrawer {...h.props} />)
    expect(rowOf('env').textContent).toContain('Needs re-review')
    fireEvent.click(within(notice()).getByRole('button', { name: 'Approve move to end…' }))
    const dialog = screen.getByRole('dialog')
    // Re-review leads with the risk change, not a claim that the section isn't plain data.
    expect(dialog.textContent).toContain('Its risk changed since you approved it; review again.')
    expect(dialog.textContent).not.toContain('Not plain data')
    expect(dialog.textContent).toContain('Risk when last approved: Low')
    const items = within(dialog).getAllByRole('listitem')
    expect(items.map((item) => within(item).queryByText('New') !== null)).toEqual([false, true])
  })

  it('explains protected, immovable, removed and tool culprits without any approve button', () => {
    const cases: [Parameters<typeof makeSession>[0], RegExp][] = [
      // A sentence break separates the lead from the reason, and `protected` never repeats itself.
      [{ latestSections: [sectionAt('env', 4_000, 4_200, 'static-prefix', 'high', ['protected-anchor'])] }, /verified prices\. Protected content can’t move\.$/],
      [{ latestSections: [sectionAt('env', 4_000, 4_200, 'static-prefix', 'high', ['complete-section'])] }, /verified prices\. It must stay in place\. Declared complete/],
      [{ latestBlame: makeBlame({ culprit: { attribution: attribution('section', 'clock', { sourcePlugin: 'clock' }), recommendation: 'inspect-source', volatileVariables: [] }, segments: xraySession().latestBlame!.segments }) }, /“clock” was removed; what follows shifted/],
      [{ latestBlame: makeBlame({ culprit: { attribution: BASH, recommendation: 'inspect-source', volatileVariables: [] }, segments: [segment(0, 4_000, 'cached', ID), segment(4_000, 9_000, 'mutated', BASH)] }) }, /Tool “tool:bash” changed; tools can’t move/],
    ]
    for (const [patch, text] of cases) {
      const h = setup(xraySnapshot({}, patch))
      const view = render(<XRayDrawer {...h.props} />)
      expect(notice().textContent).toMatch(text)
      expect(approveButtons()).toHaveLength(0)
      // Neither the culprit's row nor the protected identity row offers approval in the inspector.
      for (const label of ['identity', screen.queryByRole('button', { name: 'env' }) ? 'env' : 'identity']) {
        fireEvent.click(screen.getByRole('button', { name: label }))
        expect(approveButtons()).toHaveLength(0)
        fireEvent.click(screen.getByRole('button', { name: label }))
      }
      view.unmount()
    }
    // The protected identity row says why.
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'identity' }))
    expect(inspector()!.textContent).toContain('Protected content can’t move.')
    expect(inspector()!.textContent).not.toContain('can’t move. Protected anchor')
    expect(within(inspector()!).queryByRole('button')).toBeNull()
  })

  it('is honest when an approval is inactive in the current mode', () => {
    const h = setup(xraySnapshot({ policy: policyWithRules([makeRule('env')]) }))
    render(<XRayDrawer {...h.props} />)
    expect(notice().textContent).toContain('“env” is approved but inactive in this mode.')
    expect(rowOf('env').textContent).toContain('Approved · inactive in this mode')
    expect(screen.getByText(/1 approved change is inactive in this mode\./)).toBeTruthy()
    fireEvent.click(within(notice()).getByRole('button', { name: 'Switch to “Include approved changes”' }))
    expect(bodies(h, 'set-mode')).toEqual([{ type: 'set-mode', mode: 'with-approved-overrides' }])
    fireEvent.click(within(notice()).getByRole('button', { name: 'Undo' }))
    expect(bodies(h, 'revoke-dynamic-section')).toEqual([{ type: 'revoke-dynamic-section', sectionName: 'env', sourcePlugin: null }])
  })

  it('revokes per row by undo token or by rule, including orphan rules', () => {
    const rules = [makeRule('env'), makeRule('identity', 'high', ['protected-anchor']), makeRule('ghost')]
    const h = setup(xraySnapshot({ policy: policyWithRules(rules, { mode: 'with-approved-overrides' }) }), { lastApproval: lastApproval('env') })
    render(<XRayDrawer {...h.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Revoke approval of env' }))
    expect(bodies(h, 'undo-approval')).toEqual([{ type: 'undo-approval', undoToken: 'tok-7' }])
    fireEvent.click(screen.getByRole('button', { name: 'Revoke approval of identity' }))
    expect(bodies(h, 'revoke-dynamic-section')).toEqual([{ type: 'revoke-dynamic-section', sectionName: 'identity', sourcePlugin: null }])
    const orphans = screen.getByRole('group', { name: 'Approved, not in this turn' })
    fireEvent.click(within(orphans).getByRole('button', { name: 'Revoke approval of ghost' }))
    expect(bodies(h, 'revoke-dynamic-section').at(-1)).toEqual({ type: 'revoke-dynamic-section', sectionName: 'ghost', sourcePlugin: null })
  })

  it('maps the compile master switch and the mode group onto prompt modes', async () => {
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    const sw = () => screen.getByRole('switch', { name: 'Tidy the prompt before sending' })
    // A visible (aria-hidden) label sits next to the switch.
    const visible = sw().previousElementSibling as HTMLElement
    expect([visible.textContent, visible.getAttribute('aria-hidden')]).toEqual(['Tidy the prompt before sending', 'true'])
    const modes = within(screen.getByRole('group', { name: 'Compile mode' }))
    expect(sw().getAttribute('aria-checked')).toBe('true')
    fireEvent.click(modes.getByRole('button', { name: 'Safe changes only' }))
    expect(h.transport.posts).toHaveLength(0)

    fireEvent.click(sw())
    expect(bodies(h, 'set-mode')).toEqual([{ type: 'set-mode', mode: 'observe-only' }])
    expect(sw().getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Off: the prompt is sent as is. Turning it on returns to “Safe changes only”.')).toBeTruthy()
    fireEvent.click(sw())
    expect(bodies(h, 'set-mode').at(-1)).toEqual({ type: 'set-mode', mode: 'safe-context-only' })
    fireEvent.click(modes.getByRole('button', { name: 'Include approved changes' }))
    expect(bodies(h, 'set-mode').at(-1)).toEqual({ type: 'set-mode', mode: 'with-approved-overrides' })
    await h.respond(h.transport.postsOfType('set-mode').at(-1), { policy: makePolicy({ mode: 'with-approved-overrides' }) })
    // 只看不改 is the same as switching off, and remembers the acknowledged active mode to return to.
    fireEvent.click(modes.getByRole('button', { name: 'Observe only' }))
    expect(bodies(h, 'set-mode').at(-1)).toEqual({ type: 'set-mode', mode: 'observe-only' })
    await h.respond(h.transport.postsOfType('set-mode').at(-1), { policy: makePolicy({ mode: 'observe-only' }) })
    expect(h.uiStore.getSnapshot().lastActiveMode).toBe('with-approved-overrides')
    expect(modes.getByRole('button', { name: 'Observe only' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('offers the compile fix for a dynamic section stuck mid-prompt in observe-only', () => {
    const tail = attribution('section', 'clock', { risk: 'low' })
    const h = setup(xraySnapshot({ policy: makePolicy({ mode: 'observe-only' }) }, {
      latestBlame: makeBlame({
        culprit: { attribution: tail, recommendation: 'review-dynamic-section', volatileVariables: [] },
        segments: [segment(0, 4_000, 'cached', ID), segment(4_000, 4_200, 'dynamic-tail', tail), segment(4_200, 9_000, 'invalidated-downstream', BASH)],
      }),
    }))
    render(<XRayDrawer {...h.props} />)
    expect(notice().textContent).toContain('“clock” could move safely but wasn’t moved this turn')
    fireEvent.click(within(notice()).getByRole('button', { name: 'Turn on prompt tidying' }))
    expect(bodies(h, 'set-mode')).toEqual([{ type: 'set-mode', mode: 'safe-context-only' }])
  })

  it('shows tool drift and a route change as slim lines', () => {
    const h = setup(xraySnapshot({}, {
      latestBlame: makeBlame({ sameRoute: false, culprit: { attribution: ENV_LOW, recommendation: 'inspect-source', volatileVariables: [] }, segments: xraySession().latestBlame!.segments }),
      latestToolDrift: { hasDrift: true, added: ['web_search', 'fetch'], removed: ['old'], changed: ['bash'] },
    }))
    render(<XRayDrawer {...h.props} />)
    expect(screen.getByText('Model or provider changed; the cache started over.')).toBeTruthy()
    const drift = screen.getByText('Tool definitions changed: +web_search, fetch · −old · ~bash')
    expect(drift.getAttribute('title')).toBe('+web_search, fetch · −old · ~bash')
  })

  it('lists exact bytes with estimates always marked ≈, and survives 150 segments', () => {
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    const table = screen.getByRole('table', { name: 'Prompt segments' })
    expect(screen.getByText('4 segments · 9.77 KB, ≈ 2.5k tokens (est.)')).toBeTruthy()
    const bytes = within(table).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[3]!.textContent)
    // A concise per-row estimate (the header already says it is estimated).
    expect(bytes).toEqual(['3.91 KB≈ 1k tokens', '200 B≈ 50 tokens', '4.69 KB≈ 1.2k tokens', '1000 B≈ 250 tokens'])
    for (const meta of table.querySelectorAll('[role="cell"] span')) {
      if (/token/.test(meta.textContent ?? '')) expect(meta.textContent).toMatch(/^≈ /)
    }

    const segments = Array.from({ length: 150 }, (_, i) =>
      segment(i * 100, i * 100 + 100, i < 60 ? 'cached' : i === 60 ? 'mutated' : 'invalidated-downstream', attribution('section', `s${i}`)))
    h.push(makeSnapshot({
      sessions: [makeSession({
        latestBlame: makeBlame({ segments, nextBytes: 15_000, firstDifferenceByte: 6_000, culprit: { attribution: segments[60]!.attribution, recommendation: 'inspect-source', volatileVariables: [] } }),
      })],
    }))
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(151)
    expect(options().length).toBeLessThanOrEqual(24)
    expect(options().filter((option) => option.dataset.s === 'diff')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------
// Keepalive & ledger tab

const ECONOMICS = {
  allowed: true,
  reason: 'allowed',
  cacheRebuildCostUsd: 0.01,
  nextProbeCostUsd: 0.0021,
  projectedSpendUsd: 0.0021,
  spendLimitUsd: 0.0065,
} as const

function keepaliveSnapshot(sessionPatch: Parameters<typeof makeSession>[0] = {}, patch: Partial<CachelineStateSnapshot> = {}) {
  return makeSnapshot({
    sessions: [
      makeSession({
        evaluation: makeEvaluation({ expiresAtMs: BASE_MS + 90_000, dueAtMs: BASE_MS + 60_000, economics: ECONOMICS }),
        lastTurnAtMs: BASE_MS - 210_000,
        ...sessionPatch,
      }),
    ],
    ...patch,
  })
}

const ttlCard = () => screen.getByRole('region', { name: 'Cache lifetime left' })
const lockRegion = () => screen.getByRole('region', { name: 'Overtime Lock' })
const presets = () => within(screen.getByRole('group', { name: 'Lock duration' }))
const lockSwitch = () => screen.getByRole('switch', { name: 'Overtime Lock' })
const pressed = () => presets().getAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.textContent)

describe('Keepalive & ledger tab', () => {
  it('ticks the TTL value and bar, and shows keeping state, TTL source and the last request', async () => {
    const h = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    const timer = within(ttlCard()).getByRole('timer')
    expect(timer.textContent).toBe('1:30')
    const bar = () => ttlCard().querySelector<HTMLElement>('i[style]')!
    expect(bar().style.width).toBe('30%')
    expect(bar().parentElement!.dataset.tone).toBeUndefined()
    expect(ttlCard().textContent).toContain('Keeping warm')
    // One note row: the renewal line, then the quiet facts joined at its far end.
    expect(ttlCard().querySelector('p')!.textContent)
      .toBe(`Renews automatically near expiryLast request ${clockTime(BASE_MS - 210_000)} · TTL 5 min · built-in`)
    await tick(1_000)
    expect(within(ttlCard()).getByRole('timer').textContent).toBe('1:29')
    expect(Number.parseFloat(bar().style.width)).toBeCloseTo(29.667, 2)
    await tick(30_000)
    // At or under max(lead, 20 % of the TTL) the bar turns to the warning tone.
    expect(bar().parentElement!.dataset.tone).toBe('warn')
    await tick(60_000)
    expect(within(ttlCard()).queryByRole('timer')).toBeNull()
    expect(ttlCard().textContent).toContain('Expired')
    expect(ttlCard().textContent).toContain('Expired; the next turn rewrites it')
  })

  it('shows opaque, unknown and no-request states honestly, with settings as the TTL source', () => {
    const opaque = makeProfile({ ttlKind: 'long-opaque', ttlMs: null })
    const h = setup(keepaliveSnapshot({ profile: opaque, evaluation: makeEvaluation({ reason: 'auto-disabled' }) }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    expect(ttlCard().textContent).toContain('Provider-managed')
    expect(ttlCard().textContent).toContain('Not kept warm')
    // The long explanation is the info tip beside the label, never a second line in the card.
    expect(tipOf(ttlCard(), 'Provider-managed')).toBe('Provider-managed cache, expiry hidden; only Overtime Lock renews it, periodically.')
    expect(within(ttlCard()).queryByRole('timer')).toBeNull()
    // Hidden expiry is not the same as "unavailable": under the lock the cache is renewed.
    h.push(keepaliveSnapshot({
      profile: opaque,
      overtimeLock: { enabled: true },
      evaluation: makeEvaluation({ overtimeLocked: true, reason: 'not-due', dueAtMs: BASE_MS + 60_000 }),
    }))
    expect(ttlCard().textContent).toContain('Keeping warm')
    expect(ttlCard().textContent).toContain('Expiry is hidden; renewing periodically.')
    expect(ttlCard().textContent).not.toContain('only Overtime Lock renews it')

    h.push(makeSnapshot())
    expect(ttlCard().textContent).toContain('TTL unknownSet a TTL in settings to keep it warm')

    h.push(makeSnapshot({ sessions: [makeSession({ latestGeneration: null, evaluation: makeEvaluation({ reason: 'no-snapshot' }) })] }))
    // "No request captured yet" is the drawer's live status; the card shows a bare dash and nothing else.
    expect(ttlCard().textContent).toMatch(/^Cache lifetime leftNot kept warm—/)
    expect(ttlCard().textContent).not.toContain('No request captured yet')

    h.push(keepaliveSnapshot({ profile: makeProfile({ ttlMs: 600_000 }) }, {
      policy: makePolicy({ providerOverrides: [{ model: 'deepseek-*', ttlMs: 600_000 }] }),
    }))
    expect(ttlCard().textContent).toContain('TTL 10 min · from settings')

    h.push(keepaliveSnapshot({
      manualProbe: makeManualProbe({ eligible: false, reason: 'spend-limit', economics: { ...ECONOMICS, allowed: false, reason: 'spend-limit' } }),
    }))
    expect(ttlCard().textContent).toContain('Won’t auto-renew: Reached the spending cap')
  })

  it('lets an open circuit outrank not-due, and keeps a streaming turn warm', () => {
    const h = setup(keepaliveSnapshot({ evaluation: makeEvaluation({ reason: 'not-due', circuitStatus: 'open', expiresAtMs: BASE_MS + 90_000 }) }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    expect(ttlCard().textContent).toContain('Not kept warm')
    expect(ttlCard().textContent).toContain('1:30Paused after repeated failures')
    expect(ttlCard().textContent).not.toContain('Renews automatically')
    h.push(keepaliveSnapshot({ evaluation: makeEvaluation({ reason: 'generating', expiresAtMs: BASE_MS + 90_000 }) }))
    expect(ttlCard().textContent).toContain('Keeping warm')
    expect(ttlCard().textContent).not.toContain('Reply in progress')
  })

  it('turns the lock on with one preset click, re-arms on the selected preset, and announces it', async () => {
    const h = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    const posts = () => bodies(h, 'set-overtime-lock') as { enabled: boolean; durationMs?: number }[]
    // The visible heading names the switch; there is no duplicate label.
    expect(within(lockRegion()).getByRole('heading', { name: 'Overtime Lock' })).toBeTruthy()
    expect(within(lockRegion()).getAllByText('Overtime Lock')).toHaveLength(1)
    expect(lockSwitch().getAttribute('aria-checked')).toBe('false')
    expect(pressed()).toEqual([])
    // Off is the switch's own state: no status line repeats it.
    expect(lockRegion().querySelector('i[data-s]')).toBeNull()
    expect(tipOf(lockRegion(), 'Overtime Lock')).toBe('Keeps the cache warm while you’re away. Pick a duration to start.')

    fireEvent.click(presets().getByRole('button', { name: '15 min' }))
    // A duration: the host computes the deadline on its own clock.
    expect(posts()).toEqual([{ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs: 900_000 }])
    // Announced only after the host acknowledges.
    expect(announcer()).toBe('')
    await h.respond(h.transport.postsOfType('set-overtime-lock')[0], keepaliveSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 900_000 } }))
    expect(announcer()).toBe('Timer restarted for 15 min')
    expect(pressed()).toEqual(['15 min'])
    expect(lockSwitch().getAttribute('aria-checked')).toBe('true')
    expect(within(lockRegion()).getByRole('timer').textContent).toBe('On · turns off in 15:00')

    await tick(10_000)
    fireEvent.click(presets().getByRole('button', { name: '15 min' }))
    expect(posts()[1]).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs: 900_000 })
    // The memo follows the host's new deadline, so the re-armed preset stays pressed.
    await h.respond(h.transport.postsOfType('set-overtime-lock')[1], keepaliveSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 910_000 } }))
    expect(pressed()).toEqual(['15 min'])
    // The same message again is still read out (it differs by an invisible character).
    expect(announcer()).not.toBe('Timer restarted for 15 min')
    expect(announcer().replace('\u200b', '')).toBe('Timer restarted for 15 min')

    // A rejected renewal announces nothing and keeps the remembered preset.
    const before = announcer()
    fireEvent.click(presets().getByRole('button', { name: '1 h' }))
    await h.respond(h.transport.postsOfType('set-overtime-lock')[2], {}, false)
    expect(announcer()).toBe(before)
    expect(h.uiStore.getSnapshot().lastLockPreset).toBe('15m')

    fireEvent.click(presets().getByRole('button', { name: 'Until stopped' }))
    expect(posts()[3]).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: true })
    await h.respond(h.transport.postsOfType('set-overtime-lock')[3], keepaliveSnapshot({ overtimeLock: { enabled: true } }))
    expect(pressed()).toEqual(['Until stopped'])
    expect(lockRegion().textContent).toContain('On · renews until you turn it off')

    fireEvent.click(lockSwitch())
    expect(posts()[4]).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: false })
    await h.respond(h.transport.postsOfType('set-overtime-lock')[4], keepaliveSnapshot())
    // Turning it back on uses the last acknowledged preset.
    fireEvent.click(lockSwitch())
    expect(posts()[5]).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: true })
  })

  it('switches on with the default 30-minute preset and presses no preset for a lock of unknown origin', async () => {
    const h = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    fireEvent.click(lockSwitch())
    expect(bodies(h, 'set-overtime-lock')).toEqual([{ type: 'set-overtime-lock', sessionId: 's1', enabled: true, durationMs: 1_800_000 }])
    await h.respond(h.transport.postsOfType('set-overtime-lock')[0], keepaliveSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 1_800_000 } }))
    expect(pressed()).toEqual(['30 min'])
    cleanup()
    // Set elsewhere (another client or before a reload): only the live remaining time is shown.
    const foreign = setup(keepaliveSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 1_234_000 } }), { tab: 'keepalive' })
    render(<XRayDrawer {...foreign.props} />)
    expect(lockSwitch().getAttribute('aria-checked')).toBe('true')
    expect(pressed()).toEqual([])
    expect(within(lockRegion()).getByRole('timer').textContent).toBe('On · turns off in 20:34')
  })

  it('shows an expired lock and a blocked renewal reason on the shared clock', async () => {
    const h = setup(keepaliveSnapshot({
      overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 2_000 },
      evaluation: makeEvaluation({ eligible: false, reason: 'spend-limit', expiresAtMs: BASE_MS + 90_000 }),
    }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    expect(lockSwitch().getAttribute('aria-checked')).toBe('true')
    expect(lockRegion().textContent).toContain('but not renewing now: Reached the spending cap')
    // A blocked lock's status dot is a warning, not the running accent.
    expect(lockRegion().querySelector<HTMLElement>('i[data-s]')!.dataset.s).toBe('warn')
    await tick(2_000)
    expect(lockSwitch().getAttribute('aria-checked')).toBe('false')
    expect(lockRegion().textContent).toContain('Expired. Pick a duration to restart')
    expect(lockRegion().textContent).not.toContain('not renewing now')
  })

  it('renews manually with pips from the config, a cost quote, and the exact reason when blocked', () => {
    const h = setup(keepaliveSnapshot({ evaluation: makeEvaluation({ consecutiveCount: 1, expiresAtMs: BASE_MS + 90_000 }) }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    const probe = () => screen.getByRole('region', { name: 'Manual renewal' })
    const pips = () => probe().querySelectorAll('[aria-hidden="true"] > i')
    expect(pips()).toHaveLength(3)
    expect([...pips()].filter((pip) => pip.hasAttribute('data-on'))).toHaveLength(1)
    expect(probe().textContent).toContain('1 / 3 renewals in a row')
    expect(probe().textContent).toContain('About $0.0021 this time')
    const renew = within(probe()).getByRole('button', { name: 'Renew now' }) as HTMLButtonElement
    expect(renew.disabled).toBe(false)
    fireEvent.click(renew)
    expect(h.transport.posts[0]!.body).toEqual({ type: 'trigger-keepalive', sessionId: 's1' })
    expect(renew.getAttribute('aria-busy')).toBe('true')
    expect(renew.disabled).toBe(true)

    h.push(keepaliveSnapshot({ manualProbe: makeManualProbe({ eligible: false, reason: 'cache-expired', economics: null }) }, {
      policy: makePolicy({ keepaliveConfig: { ...DEFAULT_CONFIG, maxConsecutiveKeepalives: 40 } }),
    }))
    expect(pips()).toHaveLength(12)
    const blocked = within(probe()).getByRole('button', { name: 'Renew now' }) as HTMLButtonElement
    expect(blocked.disabled).toBe(true)
    expect(document.getElementById(blocked.getAttribute('aria-describedby')!)!.textContent).toBe('Cache already expired')
    expect(probe().textContent).not.toContain('About')
  })

  it('shows the circuit breaker and resets it when open', () => {
    const h = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    const probe = () => screen.getByRole('region', { name: 'Manual renewal' })
    expect(probe().textContent).toContain('Circuit breakerStops automatically after repeated failuresNormal')
    expect(within(probe()).queryByRole('button', { name: 'Reset breaker' })).toBeNull()
    h.push(keepaliveSnapshot({ evaluation: makeEvaluation({ circuitStatus: 'open' }) }))
    expect(probe().textContent).toContain('Tripped')
    fireEvent.click(within(probe()).getByRole('button', { name: 'Reset breaker' }))
    expect(h.transport.posts[0]!.body).toEqual({ type: 'reset-circuit', sessionId: 's1' })
  })

  it('logs the six latest renewals with trigger, read tokens or failure, and an honest cost', () => {
    const probes = [
      makeProbe({ atMs: BASE_MS - 1_000 }),
      makeProbe({ atMs: BASE_MS - 2_000, trigger: 'manual', status: 'error', cacheReadTokens: null, costUsd: null, error: 'HTTP 529' }),
      makeProbe({ atMs: BASE_MS - 3_000, status: 'aborted', cacheReadTokens: null, costUsd: null }),
      makeProbe({ atMs: BASE_MS - 4_000, cacheReadTokens: null, costUsd: null }),
      makeProbe({ atMs: BASE_MS - 5_000 }),
      makeProbe({ atMs: BASE_MS - 6_000 }),
      makeProbe({ atMs: BASE_MS - 7_000 }),
      makeProbe({ atMs: BASE_MS - 8_000 }),
    ]
    const h = setup(keepaliveSnapshot({ recentProbes: probes }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    const rows = within(screen.getByRole('list', { name: 'Recent renewals' })).getAllByRole('listitem')
    expect(rows).toHaveLength(6)
    expect(rows.slice(0, 4).map((row) => [...row.children].slice(1).map((cell) => cell.textContent))).toEqual([
      ['Auto', 'Read 39.7k tokens', '$0.012'],
      ['Manual', 'Failed: HTTP 529', '—'],
      ['Auto', 'Aborted', '—'],
      ['Auto', 'Read count not reported', 'Unpriced'],
    ])
    expect(rows[0]!.firstElementChild!.textContent).toBe(clockTime(BASE_MS - 1_000))
    expect(rows[1]!.children[2]!.getAttribute('title')).toBe('Failed: HTTP 529')
    h.push(keepaliveSnapshot({ recentProbes: [] }))
    expect(screen.getByText('No renewals yet.')).toBeTruthy()
  })

  it('shows known net savings, or a labelled accounted subtotal with its gaps, per scope', () => {
    const partial = makeLedger({
      turns: 5,
      probes: 1,
      unreportedTurns: 2,
      unpricedTurns: 1,
      unpricedProbes: 1,
      accountedNetSavingsUsd: 0.5,
      readDiscountUsd: 0.6,
      writePremiumUsd: 0.08,
      keepaliveSpendUsd: 0.02,
      turnUsage: { inputTokens: 12_000, outputTokens: 900, cacheReadTokens: null, cacheWriteTokens: null },
    })
    const h = setup(keepaliveSnapshot({ ledger: partial }, { globalLedger: makeLedger({ netSavingsUsd: 1.25, turns: 9, readDiscountUsd: 1.25 }) }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    const ledger = () => screen.getByRole('region', { name: 'Ledger' })
    expect(within(ledger()).getByText('Accounted subtotal')).toBeTruthy()
    expect(ledger().querySelector('[data-partial]')!.textContent).toBe('$0.500')
    expect(tipOf(ledger(), 'Accounted subtotal')).toBe('Savings minus extra cost')
    expect(ledger().textContent).not.toContain('Net savings$')
    const note = within(ledger()).getByRole('note')
    expect(within(note).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '2 turns had no cache data', '1 turn had no pricing', '1 renewal had no pricing',
    ])
    expect(ledger().textContent).toContain('Cache read+$0.600Cache write−$0.080Keepalive−$0.020')
    const widths = [...ledger().querySelectorAll<HTMLElement>('i[style]')].map((bar) => Number.parseFloat(bar.style.width))
    expect(widths[0]).toBe(100)
    expect(widths[1]).toBeCloseTo((0.08 / 0.6) * 100, 3)
    expect(widths[2]).toBeCloseTo((0.02 / 0.6) * 100, 3)
    const usage = within(ledger()).getByRole('region', { name: 'Token usage' })
    expect(usage.tabIndex).toBe(0)
    const turns = within(usage).getByRole('rowheader', { name: 'Turns · 5' }).closest('tr')!
    expect(within(turns).getAllByText('Not reported')).toHaveLength(2)
    expect(within(turns).getByText('12k').getAttribute('title')).toBe('12,000')

    fireEvent.click(within(ledger()).getByRole('button', { name: 'All sessions' }))
    expect(h.uiStore.getSnapshot().ledgerScope).toBe('global')
    expect(tipOf(ledger(), 'Net savings')).toBe('Savings minus extra cost')
    expect(ledger().textContent).toContain('$1.25Cache read+$1.25')
    expect(within(ledger()).queryByRole('note')).toBeNull()
  })

  it('signs each ledger contribution by its value, and discloses a missing write bucket', () => {
    // Cache writes cheaper than input: a positive contribution, with a positive bar and tone.
    const ledger = makeLedger({
      turns: 2, readDiscountUsd: 0, writePremiumUsd: -0.1, keepaliveSpendUsd: 0.05,
      unreportedWriteTurns: 1, accountedNetSavingsUsd: 0.05, netSavingsUsd: null,
    })
    const h = setup(keepaliveSnapshot({ ledger }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    const region = screen.getByRole('region', { name: 'Ledger' })
    expect(region.textContent).toContain('Cache read$0.00Cache write+$0.100Keepalive−$0.050')
    const rows = [...region.querySelectorAll<HTMLElement>('i[style]')].map((bar) => [
      Number.parseFloat(bar.style.width), bar.parentElement!.dataset.tone ?? null,
    ])
    expect(rows).toEqual([[0, null], [100, null], [50, 'warn']])
    expect(within(within(region).getByRole('note')).getAllByRole('listitem').map((item) => item.textContent))
      .toEqual(['1 turn had no cache-write data'])
  })

  it('resets exactly the target captured when the inline confirmation opened', () => {
    const h = setup(keepaliveSnapshot({}, {
      sessions: [keepaliveSnapshot().sessions[0]!, makeSession({ sessionId: 's2', model: 'claude-sonnet' })],
    }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    const scope = () => within(screen.getByRole('group', { name: 'Scope' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset ledger' }))
    let confirm = screen.getByRole('group', { name: 'Reset ledger' })
    expect(confirm.textContent).toBe('This can’t be undone. Resets: this session (deepseek-chat · s1)CancelConfirm reset')
    // The irreversible warning and the locked scope describe the group for screen readers.
    const described = document.getElementById(confirm.getAttribute('aria-describedby')!)
    expect(described?.textContent).toBe('This can’t be undone. Resets: this session (deepseek-chat · s1)')
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    // Escape cancels here and never reaches DSH.
    const outer = vi.fn()
    document.addEventListener('keydown', outer)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    document.removeEventListener('keydown', outer)
    expect(outer).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Reset ledger' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reset ledger' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset ledger' }))
    // Changing the scope cancels the pending confirmation.
    fireEvent.click(scope().getByRole('button', { name: 'All sessions' }))
    expect(screen.queryByRole('group', { name: 'Reset ledger' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Reset ledger' }))
    confirm = screen.getByRole('group', { name: 'Reset ledger' })
    expect(confirm.textContent).toContain('Resets: all sessions')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reset ledger' }))
    expect(h.transport.posts).toHaveLength(0)

    fireEvent.click(scope().getByRole('button', { name: 'This session' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset ledger' }))
    // Switching sessions resets the confirmation instead of retargeting it.
    fireEvent.change(screen.getByLabelText('Session'), { target: { value: 's2' } })
    expect(screen.queryByRole('group', { name: 'Reset ledger' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reset ledger' }))
    fireEvent.click(within(screen.getByRole('group', { name: 'Reset ledger' })).getByRole('button', { name: 'Confirm reset' }))
    expect(h.transport.posts.map((call) => call.body)).toEqual([{ type: 'reset-ledger', sessionId: 's2' }])
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reset ledger' }))
  })
})

// ---------------------------------------------------------------------------------------------
// Settings dialog

const openSettings = () => fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
const settings = () => screen.getByRole('dialog', { name: 'Settings' })

describe('SettingsModal', () => {
  it('opens from the footer, switches suffix precedence with a visible label, and closes', () => {
    const h = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    openSettings()
    const suffix = within(settings()).getByRole('switch', { name: 'Keep tail instructions last' })
    expect(suffix.getAttribute('aria-checked')).toBe('true')
    expect((suffix.previousElementSibling as HTMLElement).textContent).toBe('Keep tail instructions last')
    expect((suffix.previousElementSibling as HTMLElement).getAttribute('aria-hidden')).toBe('true')
    fireEvent.click(suffix)
    expect(h.transport.posts[0]!.body).toEqual({ type: 'set-preserve-suffix', preserveSuffixPrecedence: false })
    expect(within(settings()).getAllByRole('textbox')).toHaveLength(8)
    expect(within(settings()).getByRole('group', { name: 'Per-model overrides' })).toBeTruthy()
    fireEvent.click(within(settings()).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps unsaved drafts across close, reopen and tab switches, flagged on the footer', () => {
    const h = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    openSettings()
    const form = () => within(settings()).getByRole('form', { name: 'Keepalive' })
    fireEvent.change(within(form()).getByLabelText('Max renewals in a row'), { target: { value: '5' } })
    fireEvent.click(within(settings()).getByRole('button', { name: 'Close' }))
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'X-Ray' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Keepalive & ledger' }))
    openSettings()
    expect((within(form()).getByLabelText('Max renewals in a row') as HTMLInputElement).value).toBe('5')
    fireEvent.click(within(form()).getByRole('button', { name: 'Save' }))
    expect(h.transport.posts[0]!.body).toEqual({ type: 'update-keepalive-config', patch: { maxConsecutiveKeepalives: 5 }, expectedPolicyRevision: 1 })
  })

  it('protects dirty keepalive fields, rebases on unrelated policy changes and flags real conflicts', async () => {
    const h = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    openSettings()
    const form = () => within(settings()).getByRole('form', { name: 'Keepalive' })
    const field = (label: string) => within(form()).getByLabelText(label) as HTMLInputElement
    const save = () => within(form()).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save().disabled).toBe(true)

    fireEvent.change(field('Max renewals in a row'), { target: { value: '5' } })
    h.push(keepaliveSnapshot({}, {
      generatedAtMs: BASE_MS + 5,
      policyRevision: 3,
      policy: makePolicy({ mode: 'observe-only', keepaliveConfig: { ...DEFAULT_CONFIG, minCachedTokens: 20_000 } }),
    }))
    expect(field('Min cached tokens to keep warm').value).toBe('20000')
    expect(field('Max renewals in a row').value).toBe('5')
    expect(within(settings()).queryByRole('alert')).toBeNull()

    fireEvent.click(save())
    expect(h.transport.posts[0]!.body).toEqual({ type: 'update-keepalive-config', patch: { maxConsecutiveKeepalives: 5 }, expectedPolicyRevision: 3 })
    expect(field('Max renewals in a row').readOnly).toBe(true)
    await h.respond(h.transport.posts[0], {
      policyRevision: 4,
      policy: makePolicy({ mode: 'observe-only', keepaliveConfig: { ...DEFAULT_CONFIG, minCachedTokens: 20_000, maxConsecutiveKeepalives: 4 } }),
    })
    expect(field('Max renewals in a row').value).toBe('4')
    expect(field('Max renewals in a row').readOnly).toBe(false)

    fireEvent.change(field('Max renewals in a row'), { target: { value: '2.5' } })
    expect(within(form()).getByText('Must be a whole number')).toBeTruthy()
    expect(save().disabled).toBe(true)
    fireEvent.change(field('Max renewals in a row'), { target: { value: '6' } })
    h.push(keepaliveSnapshot({}, {
      policyRevision: 5,
      policy: makePolicy({ keepaliveConfig: { ...DEFAULT_CONFIG, minCachedTokens: 20_000, maxConsecutiveKeepalives: 9 } }),
    }))
    const conflict = within(form()).getByRole('alert')
    expect(conflict.textContent).toContain('Changed elsewhere. Reload the latest before saving.')
    expect(save().disabled).toBe(true)
    expect(field('Max renewals in a row').value).toBe('6')
    fireEvent.click(within(conflict).getByRole('button', { name: 'Reload latest' }))
    expect(field('Max renewals in a row').value).toBe('9')
    expect(within(form()).queryByRole('alert')).toBeNull()
  })

  it('shows a conflict banner when the host rejects a stale expectedPolicyRevision', async () => {
    const h = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    openSettings()
    const form = within(settings()).getByRole('form', { name: 'Keepalive' })
    fireEvent.change(within(form).getByLabelText('Max renewals in a row'), { target: { value: '5' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await act(async () => {
      h.transport.posts[0]!.deferred.resolve({
        ok: false,
        error: 'Policy changed concurrently; please refresh settings before saving.',
        state: makeSnapshot({ revision: 2 }),
      })
      await flushMicrotasks()
    })
    expect(within(within(settings()).getByRole('form', { name: 'Keepalive' })).getByRole('button', { name: 'Reload latest' })).toBeTruthy()
  })

  it('edits provider overrides: explicit verified, live alert only on toggle, tri-state null round-trip', async () => {
    const h = setup(keepaliveSnapshot({}, {
      policy: makePolicy({
        providerOverrides: [
          { provider: 'relay', pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0.1, cacheWriteRate: 1.25 }, verified: true },
          { model: 'cleared', ttlMs: null, pricing: null, verified: false },
        ],
      }),
    }), { tab: 'keepalive' })
    render(<XRayDrawer {...h.props} />)
    openSettings()
    const editor = within(settings()).getByRole('group', { name: 'Per-model overrides' })
    const save = () => within(editor).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(within(editor).queryByRole('alert')).toBeNull()
    expect(within(editor).getByText(/let keepalive spend real money/)).toBeTruthy()
    const cleared = within(editor).getByRole('group', { name: 'Override 2' })
    expect((within(cleared).getByLabelText('TTL setting') as HTMLSelectElement).value).toBe('clear')
    expect((within(cleared).getByLabelText('Pricing (USD per 1M tokens)') as HTMLSelectElement).value).toBe('clear')
    expect(save().disabled).toBe(true)

    fireEvent.click(within(editor).getByRole('button', { name: 'Add override' }))
    const added = within(editor).getByRole('group', { name: 'Override 3' })
    fireEvent.change(within(added).getByLabelText('TTL behavior'), { target: { value: 'sliding' } })
    expect(within(added).getByText('A sliding TTL needs a TTL value')).toBeTruthy()
    expect(save().disabled).toBe(true)
    fireEvent.change(within(added).getByLabelText('TTL (ms)'), { target: { value: '300000' } })
    expect(within(added).queryByText('A sliding TTL needs a TTL value')).toBeNull()
    fireEvent.change(within(added).getByLabelText('Pricing (USD per 1M tokens)'), { target: { value: 'set' } })
    for (const [label, value] of [['Input', '3'], ['Output', '15'], ['Cache read', '0.3'], ['Cache write', '3.75']]) {
      fireEvent.change(within(added).getByLabelText(label!), { target: { value } })
    }
    expect(within(added).getByText('Unverified prices are saved but never authorize spend.')).toBeTruthy()
    expect(within(added).queryByRole('alert')).toBeNull()
    fireEvent.click(within(added).getByRole('button', { name: 'Move Override 3 up' }))
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    expect(h.transport.posts[0]!.body).toEqual({
      type: 'set-provider-overrides',
      overrides: [
        { provider: 'relay', pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0.1, cacheWriteRate: 1.25 }, verified: true },
        { ttlKind: 'sliding', ttlMs: 300_000, pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 }, verified: false },
        { model: 'cleared', ttlMs: null, pricing: null, verified: false },
      ],
      expectedPolicyRevision: 1,
    })
    await h.respond(h.transport.posts[0], { policyRevision: 2 })

    const row = within(within(settings()).getByRole('group', { name: 'Per-model overrides' })).getByRole('group', { name: 'Override 2' })
    fireEvent.click(within(row).getByLabelText('Pricing verified'))
    expect(within(row).getByRole('alert').textContent).toContain('let keepalive spend real money')
  })
})

// ---------------------------------------------------------------------------------------------
// Health board

describe('HealthBoardTab', () => {
  const board = [
    makeHealth('env', 'D', { invalidations: 4, comparedTurns: 5, estimatedWastedTokens: 900 }),
    makeHealth('dsh:identity', 'A', { invalidations: 0, estimatedWastedTokens: 0, wastedBytes: 0 }),
    makeHealth('tool:bash', 'F', { kind: 'tool', invalidations: 3, comparedTurns: 3, estimatedWastedTokens: 200 }),
    makeHealth('user#2', 'B', { kind: 'message', invalidations: 6, comparedTurns: 20, estimatedWastedTokens: 5_000, estimatedWastedUsd: null, confidence: 'unknown' }),
  ]
  const table = () => screen.getByRole('table', { name: 'Prompt health' })
  const rowLabels = () => within(table()).getAllByRole('row').slice(1).map((row) => within(row).queryAllByRole('button')[0]?.textContent)

  it('summarizes the whole board with a five-grade legend and a distribution of the grades present', () => {
    const h = setup(xraySnapshot({ healthBoard: board }), { tab: 'health' })
    const { container } = render(<XRayDrawer {...h.props} />)
    expect(tipOf(container, 'Prompt health')).toContain('Across all sessions. Lower scores break the cache more often.')
    // The board is global whatever the session picker shows, and says so without the tip.
    expect(screen.getByText('All sessions').closest('[hidden]')).toBeNull()
    expect(container.textContent).toContain('Tracked4 items')
    expect(container.textContent).toContain('Wasted so far≈6.1k tokens (est.)')
    expect(container.textContent).toContain('Worth fixing2 items · grade C or lower')
    const dist = screen.getByRole('img', { name: 'Grade distribution: Grade A 1, Grade B 1, Grade C 0, Grade D 1, Grade F 1' })
    expect([...dist.children].map((bar) => (bar as HTMLElement).dataset.g)).toEqual(['A', 'B', 'D', 'F'])
    expect([...dist.children].map((bar) => (bar as HTMLElement).style.getPropertyValue('--w'))).toEqual(['1', '1', '1', '1'])
    expect(container.textContent).toContain('Grade A1Grade B1Grade C0Grade D1Grade F1')
  })

  it('sorts worst-first by score, toggles the direction and exposes aria-sort on the active header', () => {
    const h = setup(xraySnapshot({ healthBoard: board }), { tab: 'health' })
    render(<XRayDrawer {...h.props} />)
    const header = (name: string) => screen.getByRole('button', { name }).closest('[role="columnheader"]')!
    expect(rowLabels()).toEqual(['tool:bash', 'env', 'user#2', 'dsh:identity'])
    expect(header('Score').getAttribute('aria-sort')).toBe('ascending')
    fireEvent.click(screen.getByRole('button', { name: 'Score' }))
    expect(header('Score').getAttribute('aria-sort')).toBe('descending')
    expect(rowLabels()).toEqual(['dsh:identity', 'user#2', 'env', 'tool:bash'])
    fireEvent.click(screen.getByRole('button', { name: 'Wasted tokens (est.)' }))
    expect(header('Wasted tokens (est.)').getAttribute('aria-sort')).toBe('descending')
    expect(header('Score').getAttribute('aria-sort')).toBeNull()
    expect(rowLabels()[0]).toBe('user#2')
    fireEvent.click(screen.getByRole('button', { name: 'Breaks' }))
    expect(rowLabels()).toEqual(['user#2', 'env', 'tool:bash', 'dsh:identity'])
    expect(within(table()).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Score', 'Item', 'Breaks', 'Break rate', 'Wasted tokens (est.)'])
    // The header's aria-sort is the only sort state: no redundant pressed state on the buttons.
    expect(within(table()).getAllByRole('button').filter((button) => button.hasAttribute('aria-pressed') && button.closest('[role="columnheader"]'))).toEqual([])
  })

  it('shows grade badges, in-band scores, reasons, low confidence and USD only when priced', () => {
    const h = setup(xraySnapshot({ healthBoard: board }), { tab: 'health' })
    render(<XRayDrawer {...h.props} />)
    const row = (label: string) => screen.getByRole('button', { name: `View ${label} in X-Ray` }).closest<HTMLElement>('[role="row"]')!
    expect(within(row('tool:bash')).getByRole('img', { name: 'Grade F' }).textContent).toBe('F')
    const score = within(row('env')).getByRole('img', { name: /^Grade / }).nextElementSibling!
    expect(Number(score.textContent)).toBeGreaterThanOrEqual(35)
    expect(Number(score.textContent)).toBeLessThanOrEqual(54)
    expect(row('env').textContent).toContain('Broke the cache 4 times in 5 turns')
    expect(row('env').textContent).toContain('4×')
    expect(row('env').textContent).toContain('80%')
    expect(row('env').textContent).toContain('≈ $0.0010')
    // Estimated wasted tokens always carry the ≈ marker.
    expect(within(row('env')).getAllByRole('cell')[4]!.textContent).toMatch(/^≈\d/)
    expect(row('tool:bash').textContent).toContain('Changes almost every turn (3 of 3)')
    const user = row('user#2')
    expect(within(user).getByText('Low confidence')).toBeTruthy()
    expect(user.textContent).toContain('source guessed from name')
    expect(user.textContent).not.toContain('$')
    expect(row('dsh:identity').textContent).toContain('Unchanged across 10 compared turns')
  })

  it('filters by kind and hides A grades, with an empty-filter message', () => {
    const h = setup(xraySnapshot({ healthBoard: board }), { tab: 'health' })
    render(<XRayDrawer {...h.props} />)
    const kinds = within(screen.getByRole('group', { name: 'Filter by kind' }))
    fireEvent.click(kinds.getByRole('button', { name: 'Tool' }))
    expect(rowLabels()).toEqual(['tool:bash'])
    fireEvent.click(kinds.getByRole('button', { name: 'All' }))
    fireEvent.click(screen.getByLabelText('Hide A grades'))
    expect(rowLabels()).not.toContain('dsh:identity')
    fireEvent.click(kinds.getByRole('button', { name: 'Section' }))
    expect(rowLabels()).toEqual(['env'])
    h.push(xraySnapshot({ healthBoard: [board[1]!] }))
    expect(screen.getByText('Nothing matches this filter.')).toBeTruthy()
    h.push(xraySnapshot({ healthBoard: [] }))
    expect(screen.getByText('Nothing to show yet')).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('drills into the X-Ray by contributor identity, pinning, focusing and announcing the row', () => {
    const h = setup(xraySnapshot({ healthBoard: [makeHealth('env', 'D'), ...board.slice(1)] }), { tab: 'health' })
    render(<XRayDrawer {...h.props} />)
    const healthPanel = screen.getByRole('tabpanel')
    fireEvent.click(screen.getByRole('button', { name: 'View env in X-Ray' }))
    expect(screen.getByRole('tab', { name: 'X-Ray' }).getAttribute('aria-selected')).toBe('true')
    const name = screen.getByRole('button', { name: 'env' })
    expect(name.getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).toBe(name)
    // The panel is keyed by tab, so it opens at its top; focus still reaches the row in the new one.
    expect(screen.getByRole('tabpanel')).not.toBe(healthPanel)
    expect(screen.getByRole('tabpanel').contains(name)).toBe(true)
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true')
    expect(announcer()).toBe('Showing env in the X-Ray')
  })

  it('explains (and focuses) a notice when the contributor is not in the latest comparison', () => {
    const ghost = makeHealth('env', 'F')
    const ghostBoard = [{ ...ghost, attribution: { ...ghost.attribution, sourcePlugin: 'other-plugin' } }]
    const h = setup(xraySnapshot({ healthBoard: ghostBoard }), { tab: 'health' })
    render(<XRayDrawer {...h.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'View env in X-Ray' }))
    const drill = document.querySelector<HTMLElement>('[data-drill-notice]')!
    expect(drill.textContent).toContain('env isn’t in the latest comparison.')
    expect(document.activeElement).toBe(drill)
    expect(drill.parentElement).toBe(screen.getByRole('tabpanel'))
    expect(announcer()).toBe('env isn’t in the latest comparison.')
    // Same name, different plugin: nothing was pinned silently.
    expect(options().some((option) => option.getAttribute('aria-selected') === 'true')).toBe(false)
    fireEvent.click(within(drill).getByRole('button', { name: 'Dismiss' }))
    expect(document.querySelector('[data-drill-notice]')).toBeNull()

    const noComparison = setup(makeSnapshot({ healthBoard: [makeHealth('env', 'D')] }), { tab: 'health' })
    cleanup()
    render(<XRayDrawer {...noComparison.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'View env in X-Ray' }))
    expect(document.querySelector('[data-drill-notice]')!.textContent).toContain('No two turns to compare yet; can’t show env.')
  })
})

// ---------------------------------------------------------------------------------------------
// Cordis entry

describe('Cordis client entry', () => {
  it('registers native slots, the sidebar tab and inject faces without exposing ctx', async () => {
    const fetchMock = stubNetwork()
    const harness = createMockContext()
    apply(harness.ctx as never)

    expect(name).toBe('dsh-cacheline')
    expect(inject).toEqual(['slots', 'sessions', 'locale', 'sidebarRight', 'sidebarRightTabs'])
    expect(harness.dictionaries.get(CACHELINE_LOCALE_NS)).toEqual({ zh, en })

    const [tab] = harness.tabs as [{
      id: string; kind: string; priority: string; title: (address: string) => string
      guide: { id: string; order: number; title: () => string; description: () => string; icon: unknown }[]
    }]
    expect(tab).toMatchObject({ id: 'dsh-cacheline', kind: 'cacheline', priority: 'extension' })
    expect(tab.title('any')).toBe('Cacheline')
    expect(tab.guide[0]).toMatchObject({ id: 'open', order: 60, icon: primitives.IconLayersOutlineRegular })
    expect(tab.guide[0]!.title()).toBe('Cacheline')
    expect(tab.guide[0]!.description()).toContain('keep it warm')

    const dock = harness.slot('conversation.composer.dock')
    const pane = harness.slot('sidebar.right.pane.tab')
    const title = harness.slot('sidebar.right.pane.tab.title')
    expect(dock.registration).toMatchObject({ id: 'cacheline', order: 2, locale: 'cacheline' })
    expect(dock.component).toBe(StatusPill)
    expect(pane.registration).toMatchObject({ key: 'dsh-cacheline', locale: 'cacheline' })
    expect(pane.component).toBe(XRayDrawer)
    expect(title.registration).toMatchObject({ key: 'dsh-cacheline', locale: 'cacheline' })
    expect(title.component).toBe(DrawerTitle)

    const face = dock.registration.inject!('s1') as CachelineInjectFace
    expect(dock.registration.inject!('s1')).toBe(face)
    expect(pane.registration.inject!('s1')).toBe(face)
    expect(Object.keys(face)).toEqual(['hooks', 'actions'])
    expect(Object.keys(face.hooks)).toEqual(['cacheline', 'clock', 'ui'])
    expect(face.hooks.clock).toBe(face.hooks.cacheline.clock)
    face.actions.openWorkbench()
    expect(harness.openTab).toHaveBeenCalledWith('cacheline')

    expect(GlobalEventSource.instances[0]!.url).toBe('http://localhost:3000/api/cacheline/events')
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain('http://localhost:3000/api/cacheline/state')
    await act(async () => {
      GlobalEventSource.instances[0]!.emit('snapshot', makeSnapshot())
      await flushMicrotasks()
    })
    expect(face.hooks.cacheline.getSnapshot().link.status).toBe('live')

    // A new DSH connection generation reconnects the stream in a new epoch.
    harness.emit('connection/reset')
    expect(GlobalEventSource.instances).toHaveLength(2)
    expect(GlobalEventSource.instances[0]!.closed).toBe(true)
    expect(face.hooks.cacheline.getEpoch()).toBe(1)

    await harness.effects[0]!()
  })

  it('mounts the plugin stylesheet per apply() and removes it on fiber disposal (re-mount safe)', async () => {
    stubNetwork()
    const selector = 'style[data-plugin="@kyf-eng/dsh-cacheline"][data-plugin-css="@kyf-eng/dsh-cacheline/client.css"]'
    ;(globalThis as { __dshclCss?: string }).__dshclCss = '.dshcl_abcdef_x{color:inherit}'
    try {
      const first = createMockContext()
      apply(first.ctx as never)
      expect(document.querySelectorAll(selector)).toHaveLength(1)
      expect(document.querySelector(selector)!.textContent).toBe('.dshcl_abcdef_x{color:inherit}')
      await first.effects[0]!()
      expect(document.querySelectorAll(selector)).toHaveLength(0)

      const second = createMockContext()
      apply(second.ctx as never)
      expect(document.querySelectorAll(selector)).toHaveLength(1)
      await second.effects[0]!()
      expect(document.querySelectorAll(selector)).toHaveLength(0)
    } finally {
      delete (globalThis as { __dshclCss?: string }).__dshclCss
    }
  })

  it('unwinds every registration in LIFO order and leaves nothing running', async () => {
    stubNetwork()
    const added: string[] = []
    const removed: string[] = []
    for (const target of [window, document]) {
      const add = target.addEventListener.bind(target)
      const remove = target.removeEventListener.bind(target)
      vi.spyOn(target, 'addEventListener').mockImplementation((type, listener, options) => {
        added.push(type)
        add(type, listener, options)
      })
      vi.spyOn(target, 'removeEventListener').mockImplementation((type, listener, options) => {
        removed.push(type)
        remove(type, listener, options)
      })
    }
    const harness = createMockContext()
    apply(harness.ctx as never)
    const face = harness.slot('conversation.composer.dock').registration.inject!('s1') as CachelineInjectFace
    const uiListener = vi.fn()
    await flushMicrotasks()

    await harness.effects[0]!()
    await flushMicrotasks()
    expect(harness.log).toEqual([
      'inject:sidebar.right.pane.tab.title',
      'register:sidebar.right.pane.tab.title',
      'inject:sidebar.right.pane.tab',
      'register:sidebar.right.pane.tab',
      'inject:conversation.composer.dock',
      'register:conversation.composer.dock',
      'tab:dsh-cacheline',
      'off:connection/reset',
      'locale:cacheline',
    ])
    expect(face.hooks.cacheline.getSnapshot().link.status).toBe('disposed')
    expect(GlobalEventSource.instances.every((source) => source.closed)).toBe(true)
    face.hooks.ui.subscribe(uiListener)
    face.hooks.ui.setTab('health')
    expect(uiListener).not.toHaveBeenCalled()
    expect(removed.sort()).toEqual(added.sort())
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ---------------------------------------------------------------------------------------------
// Stage 3 Fix Wave B regressions

describe('fix wave B drawer', () => {
  const HIGH_ENV = sectionAt('env', 4_000, 4_200, 'static-prefix', 'high', ['imperative-rule'])
  const IDENTITY = sectionAt('identity', 0, 4_000, 'static-prefix', 'high', ['protected-anchor'])
  const reviewButton = () => within(notice()).getByRole('button', { name: 'Approve move to end…' })

  it('binds an open risk review to its host, session, turn and risk, and never approves into another session', async () => {
    const s1 = xraySession({ latestSections: [IDENTITY, HIGH_ENV] })
    const s2 = makeSession({ sessionId: 's2', latestSections: [sectionAt('other', 0, 100)], latestBlame: makeBlame({ sessionId: 's2' }) })
    const h = setup(makeSnapshot({ sessions: [s1, s2] }))
    render(<XRayDrawer {...h.props} />)
    const session = screen.getByLabelText('Session')

    fireEvent.click(reviewButton())
    expect(screen.getByRole('dialog', { name: 'Move “env”?' })).toBeTruthy()
    fireEvent.change(session, { target: { value: 's2' } })
    expect(screen.queryByRole('dialog')).toBeNull()

    // A new turn of the same session dismisses it too.
    fireEvent.change(session, { target: { value: 's1' } })
    fireEvent.click(reviewButton())
    h.push(makeSnapshot({ sessions: [{ ...s1, latestGeneration: 3 }, s2] }))
    expect(screen.queryByRole('dialog')).toBeNull()

    // So does a risk change under the open dialog, within the same turn.
    const s1Turn3 = { ...s1, latestGeneration: 3 }
    fireEvent.click(reviewButton())
    const medium = sectionAt('env', 4_000, 4_200, 'static-prefix', 'medium', ['directive-language'])
    h.push(makeSnapshot({ sessions: [{ ...s1Turn3, latestSections: [IDENTITY, medium] }, s2] }))
    expect(screen.queryByRole('dialog')).toBeNull()

    // And a host restart.
    fireEvent.click(reviewButton())
    h.push(makeSnapshot({ hostInstanceId: 'host-b', revision: 1, sessions: [{ ...s1Turn3, latestSections: [IDENTITY, medium] }, s2] }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.transport.postsOfType('approve-dynamic-section')).toHaveLength(0)

    // A still-matching review approves exactly what was reviewed, in its own session.
    fireEvent.click(reviewButton())
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'I understand, approve the move' }))
    expect(bodies(h, 'approve-dynamic-section')).toEqual([expect.objectContaining({
      sessionId: 's1', sectionName: 'env', reviewedRiskLevel: 'medium', reviewedRiskReasons: ['directive-language'],
    })])
  })

  it('selects exactly one strip option for a split section, highlighting its sibling cell', () => {
    const h = setup(xraySnapshot({}, {
      latestBlame: makeBlame({
        firstDifferenceByte: 4_100,
        matchingPrefixBytes: 4_100,
        culprit: { attribution: ENV_LOW, recommendation: 'review-dynamic-section', volatileVariables: [] },
        segments: [segment(0, 4_000, 'cached', ID), segment(4_000, 4_100, 'cached', ENV_LOW), segment(4_100, 4_200, 'mutated', ENV_LOW), segment(4_200, 10_000, 'invalidated-downstream', BASH)],
      }),
    }))
    render(<XRayDrawer {...h.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'env' }))
    const selected = options().filter((option) => option.getAttribute('aria-selected') === 'true')
    expect(selected.map((option) => option.dataset.s)).toEqual(['diff'])
    expect(options().filter((option) => option.dataset.rowSel !== undefined).map((option) => option.dataset.s)).toEqual(['hit'])
    // The triangle sits on the first different byte: the start of the changed cell.
    const marks = screen.getByRole('listbox').parentElement!.children[3] as HTMLElement
    const marked = [...marks.children].find((child) => (child as HTMLElement).dataset.align) as HTMLElement
    expect(marked.style.getPropertyValue('--at')).toBe('0%')
  })

  it('reports a joined section’s own byte range, and offers a quiet, explained inspector approval', () => {
    // Wire spans include the separator before a section; the inspector shows the section itself.
    const memo = sectionAt('memo', 4_002, 4_500)
    const h = setup(xraySnapshot({ policy: makePolicy({ mode: 'observe-only' }) }, {
      latestSections: [IDENTITY, memo, sectionAt('env', 4_502, 4_700)],
      latestBlame: makeBlame({
        firstDifferenceByte: 4_500,
        matchingPrefixBytes: 4_500,
        culprit: { attribution: ENV_LOW, recommendation: 'review-dynamic-section', volatileVariables: [] },
        segments: [segment(0, 4_000, 'cached', ID), segment(4_000, 4_500, 'cached', attribution('section', 'memo', { risk: 'low' })), segment(4_500, 4_700, 'mutated', ENV_LOW)],
      }),
    }))
    render(<XRayDrawer {...h.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'memo' }))
    expect(inspector()!.textContent).toContain('PositionBytes 4,002–4,500')
    expect(inspector()!.textContent).toContain('Length498 B')
    const approve = within(inspector()!).getByRole('button', { name: 'Approve move to end' })
    expect(approve.dataset.variant).toBe('outline')
    expect(inspector()!.textContent).toContain('It hits the cache now; moving it shortens the cached prefix. Approving also turns on prompt tidying.')
    expect(approve.getAttribute('title')).toBe('Approving also turns on prompt tidying.')
  })

  it('offers no stale Undo, disables a pending one and names the secondary one', async () => {
    // Revoked in another pane: the token is spent, so no Undo is offered.
    const stale = setup(xraySnapshot({ policy: policyWithRules([], { mode: 'with-approved-overrides' }) }), { lastApproval: lastApproval('env') })
    const first = render(<XRayDrawer {...stale.props} />)
    expect(notice().dataset.notice).toBe('approvable')
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    first.unmount()

    const h = setup(xraySnapshot({ policy: policyWithRules([makeRule('env')], { mode: 'with-approved-overrides' }) }), { lastApproval: lastApproval('env') })
    render(<XRayDrawer {...h.props} />)
    const undo = within(notice()).getByRole('button', { name: 'Undo' })
    fireEvent.click(undo)
    expect(bodies(h, 'undo-approval')).toEqual([{ type: 'undo-approval', undoToken: 'tok-7' }])
    expect(undo.hasAttribute('disabled')).toBe(true)
    expect(undo.getAttribute('aria-busy')).toBe('true')
    const revoke = screen.getByRole('button', { name: 'Revoke approval of env' })
    expect(revoke.getAttribute('title')).toBe('Revoke approval of env')
    expect(revoke.hasAttribute('disabled')).toBe(true)
    cleanup()

    // The secondary notice (another section's approval) is named for its section and warns when inactive.
    const other = setup(xraySnapshot({ policy: policyWithRules([makeRule('memo')]) }), { lastApproval: lastApproval('memo') })
    render(<XRayDrawer {...other.props} />)
    const secondary = screen.getAllByRole('button', { name: 'Revoke approval of memo' }).find((button) => button.textContent === 'Undo')!
    expect(screen.queryAllByRole('button', { name: 'Undo' })).toHaveLength(0)
    expect(secondary.closest<HTMLElement>('[role="status"]')!.dataset.tone).toBe('warn')
  })

  it('drops a pinned row after a host restart at the same session and generation', () => {
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    fireEvent.click(screen.getByRole('button', { name: 'env' }))
    expect(inspector()).not.toBeNull()
    expect(h.uiStore.getSnapshot().selectionBySession.s1).toMatchObject({ hostInstanceId: HOST_ID, pinnedIndex: 1 })
    h.push(xraySnapshot({ hostInstanceId: 'host-b', revision: 1 }))
    expect(inspector()).toBeNull()
  })

  it('shows a zero-byte comparison as a removal with an empty strip, not as a missing comparison', () => {
    const h = setup(xraySnapshot({}, {
      latestSections: [],
      latestBlame: makeBlame({
        previousBytes: 500, nextBytes: 0, matchingPrefixBytes: 0, firstDifferenceByte: 0, localPrefixMatchRatio: 1, segments: [],
        culprit: { attribution: attribution('section', 'all'), recommendation: 'inspect-source', volatileVariables: [] },
      }),
    }))
    render(<XRayDrawer {...h.props} />)
    expect(screen.queryByText('Two turns are needed to compare')).toBeNull()
    expect(notice().dataset.notice).toBe('removed')
    expect(notice().textContent).toContain('“all” at the end was removed.')
    expect(within(screen.getByRole('listbox')).queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByText('End removed')).toBeTruthy()
    expect(screen.getByText('No compiled segments yet')).toBeTruthy()
  })

  it('makes a switch’s visible label toggle it', () => {
    const h = setup(xraySnapshot())
    render(<XRayDrawer {...h.props} />)
    const sw = screen.getByRole('switch', { name: 'Tidy the prompt before sending' })
    expect(sw.closest('label')).not.toBeNull()
    fireEvent.click(sw.previousElementSibling!)
    expect(bodies(h, 'set-mode')).toEqual([{ type: 'set-mode', mode: 'observe-only' }])
  })

  it('keeps the CSS contrast, focus and layout fixes', () => {
    const drawer = readFileSync(path.join(pkgRoot, 'src/client/components/XRayDrawer.module.css'), 'utf8')
    const bar = readFileSync(path.join(pkgRoot, 'src/client/components/XRayBar.module.css'), 'utf8')
    // Tab focus rings are never clipped by a scroll container.
    expect(drawer).toMatch(/\.tabs \{[^}]*\}/)
    expect(drawer.match(/\.tabs \{[^}]*\}/)![0]).not.toMatch(/overflow/)
    // The danger outline recolors rc.5's inset hairline instead of adding a second border.
    expect(drawer).toContain('.vars .danger { --dsh-button-outline-color: var(--cl-bad); color: var(--cl-bad); }')
    expect(drawer).toContain('.srow[data-sel] { background: var(--dsw-alias-interactive-bg-active); box-shadow: inset 2px 0 var(--cl-acc); }')
    // Small sidebar-title text uses the contrast-safe secondary label.
    expect(drawer).toMatch(/\.tm \{[^}]*color: var\(--dsw-alias-label-secondary\)/)
    // Narrow health table: room for the badge and score; reasons wrap until the wide layout.
    expect(drawer).toMatch(/\.hrow \{ grid-template: [^/]*\/ 52px /)
    expect(drawer).toMatch(/@container dshcl[\s\S]*\.reason \{ overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/)
    expect(drawer).toContain('.lrow { grid-template-columns: 64px max-content minmax(0, 1fr) 84px; }')
    expect(drawer).toContain("'i n s l' / 28px minmax(0, 1fr) 168px 120px")
    // The drawer fills DSH's fixed-height tab body and `.panel` is its only scroller.
    expect(drawer).toMatch(/\.drawer \{[^}]*container: dshcl \/ inline-size;[^}]*flex-direction: column;[^}]*height: 100%;[^}]*min-height: 0;/)
    expect(drawer).toMatch(/\.panel \{[^}]*align-content: start;[^}]*overflow: hidden auto;[^}]*scrollbar-gutter: stable;/)
    // Element resets never outrank a class rule (the note's margin under a 6px bar, the strip legend's).
    expect(drawer).toContain('.vars :where(p, ul, dl, dd, h3) { margin: 0; }')
    expect(drawer).not.toMatch(/\.vars (:is\()?(p|ul|dl|dd|h3)\b/)
    expect(bar).toContain('.strip .legend {')
    expect(bar).toContain(':has(+ .end)')
    expect(bar).toContain('box-shadow: inset -1px 0 var(--cl-mute)')
    expect(bar.endsWith('}\n')).toBe(true)
  })
})
