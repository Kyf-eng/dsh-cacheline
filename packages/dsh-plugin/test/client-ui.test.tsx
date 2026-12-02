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
import { CACHELINE_LOCALE_NS, en, zh } from '../src/client/locales.js'
import { createCachelineStore, type CachelineStore } from '../src/client/store.js'
import { createCachelineUiStore, type CachelineUiState, type CachelineUiStore } from '../src/client/ui-store.js'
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
  ENV_ATTRIBUTION,
  FakeDocument,
  FakeTransport,
  flushMicrotasks,
  GlobalEventSource,
  HOST_ID,
  makeBlame,
  makeEvaluation,
  makeHealth,
  makeLedger,
  makeManualProbe,
  makePolicy,
  makeProfile,
  makeRule,
  makeSection,
  makeSession,
  makeSnapshot,
  policyWithRules,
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

function setup(
  snapshot: CachelineStateSnapshot = makeSnapshot(),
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
  transport.source.emit('snapshot', snapshot)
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

describe('locales', () => {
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
    expect(zh['keepalive.overtimeLock']).toBe('临时加时锁')
    expect(en['segment.cached']).toBe('Matching prefix')
    expect(zh['segment.cached']).toBe('前缀字节一致')
    expect(en['xray.breakpointsTitle']).toBe('Planned breakpoints')
    expect(zh['xray.breakpointsTitle']).toBe('计划缓存断点')
  })

  it('has no unused keys: each is referenced literally or through a dynamic prefix', () => {
    const source = sourceFiles(path.join(pkgRoot, 'src', 'client')).map((file) => readFileSync(file, 'utf8')).join('\n')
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
    expect(screen.getByText('Partial $0.120')).toBeTruthy()
    const button = screen.getByRole('button', { name: /^Open cache panel/ })
    expect(button.textContent).not.toMatch(/\b0%/)
    expect(container.textContent).toContain('Partial $0.120, 2 turns unreported, 1 unpriced')
    cleanup()
    const one = setup(pillSnapshot({ ledger: makeLedger({ turns: 2, unreportedTurns: 1, accountedNetSavingsUsd: 0.1 }) }))
    const rendered = render(<StatusPill {...one.props} />)
    expect(rendered.container.textContent).toContain('1 turn unreported')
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
    const lock = screen.getByRole('button', { name: 'Turn on Overtime Lock (30 min)' })
    expect(lock.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(lock)
    const [call] = transport.postsOfType('set-overtime-lock')
    const body = call!.body as { expiresAtMs: number }
    expect(body).toMatchObject({ type: 'set-overtime-lock', sessionId: 's1', enabled: true })
    expect(Math.abs(body.expiresAtMs - (BASE_MS + 30 * 60_000))).toBeLessThan(1_000)
    expect(screen.getByRole('button', { name: 'Turn off Overtime Lock' }).getAttribute('aria-pressed')).toBe('true')

    await respond(call, {}, false)
    expect(screen.getByRole('button', { name: 'Turn on Overtime Lock (30 min)' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('keeps keyboard focus on the lock button when locking an unknown-TTL session (no remount)', async () => {
    // No expiry and no lock: the pill is untimed until the lock (with a deadline) lands.
    const { props, transport, respond } = setup(makeSnapshot())
    render(<StatusPill {...props} />)
    const lock = screen.getByRole('button', { name: 'Turn on Overtime Lock (30 min)' })
    act(() => lock.focus())
    fireEvent.click(lock)
    expect(screen.getByRole('button', { name: 'Turn off Overtime Lock' })).toBe(lock)
    expect(document.activeElement).toBe(lock)
    await tick(1_000)
    await respond(transport.postsOfType('set-overtime-lock')[0], {
      sessions: [makeSession({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 30 * 60_000 } })],
    })
    expect(document.activeElement).toBe(lock)
    fireEvent.click(lock)
    expect(screen.getByRole('button', { name: 'Turn on Overtime Lock (30 min)' })).toBe(lock)
    expect(document.activeElement).toBe(lock)
  })

  it('shows an expired lock as off as soon as the shared clock passes its deadline', async () => {
    const { props } = setup(pillSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 2_000 } }))
    render(<StatusPill {...props} />)
    expect(screen.getByRole('button', { name: 'Turn off Overtime Lock' }).getAttribute('aria-pressed')).toBe('true')
    await tick(2_000)
    expect(screen.getByRole('button', { name: 'Turn on Overtime Lock (30 min)' }).getAttribute('aria-pressed')).toBe('false')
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

// ---------------------------------------------------------------------------------------------
// X-Ray tab

function xraySnapshot(patch: Partial<CachelineStateSnapshot> = {}, sessionPatch: Parameters<typeof makeSession>[0] = {}) {
  const rules = attribution('section', 'rules', { risk: 'high' })
  const identity = attribution('section', 'dsh:identity', { risk: 'high' })
  return makeSnapshot({
    sessions: [
      makeSession({
        latestBlame: makeBlame({
          segments: [
            segment(0, 4_000, 'cached', identity),
            segment(4_000, 4_200, 'mutated', ENV_ATTRIBUTION),
            segment(4_200, 6_000, 'invalidated-downstream', rules),
            segment(6_000, 9_000, 'invalidated-downstream', attribution('tool', 'tool:bash')),
            segment(9_000, 10_000, 'new-tail', attribution('message', 'user#3')),
          ],
        }),
        latestSections: [
          makeSection('dsh:identity', 'static-prefix', 'high', ['protected-anchor'], 0),
          makeSection('env', 'static-prefix', 'medium', [], 1),
          makeSection('rules', 'static-prefix', 'high', ['imperative-rule'], 2),
        ],
        ...sessionPatch,
      }),
    ],
    ...patch,
  })
}

const options = () => within(screen.getByRole('listbox')).getAllByRole('option')
const inspector = () => screen.getByRole('region', { name: 'Segment details' })
const inspected = () => inspector().querySelector('[data-inspected-label]')?.textContent
const culpritCard = () => document.querySelector<HTMLElement>('[data-culprit-card]')!
const approvedSection = () => screen.getByRole('region', { name: 'Approved moves' })

describe('XRayBar and X-Ray tab', () => {
  it('exposes a horizontal listbox with a roving tabindex that follows keyboard focus', () => {
    const { props } = setup(xraySnapshot())
    render(<XRayDrawer {...props} />)
    const listbox = screen.getByRole('listbox', { name: 'Prompt prefix, colored by segment' })
    expect(listbox.getAttribute('aria-orientation')).toBe('horizontal')
    expect(options().map((option) => option.dataset.status)).toEqual([
      'cached', 'mutated', 'invalidated-downstream', 'invalidated-downstream', 'new-tail',
    ])
    expect(options().map((option) => option.tabIndex)).toEqual([0, -1, -1, -1, -1])
    const legend = within(screen.getByRole('list', { name: 'Legend' }))
    expect(legend.getAllByRole('listitem')).toHaveLength(5)
    // Honest label: the bar compares local bytes, which is not provider-reported caching.
    expect(legend.getByText('Matching prefix')).toBeTruthy()
    expect(screen.getByText('Click a block or use the arrow keys to see its details.')).toBeTruthy()

    act(() => options()[0]!.focus())
    fireEvent.keyDown(options()[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(options()[1])
    expect(inspected()).toBe('env')
    expect(options()[1]!.dataset.hovered).toBe('true')

    fireEvent.keyDown(options()[1]!, { key: 'Enter' })
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true')
    expect(options().map((option) => option.tabIndex)).toEqual([-1, 0, -1, -1, -1])

    fireEvent.keyDown(options()[1]!, { key: 'End' })
    expect(document.activeElement).toBe(options()[4])
    // The tab stop follows focus, not the pinned block.
    expect(options().map((option) => option.tabIndex)).toEqual([-1, -1, -1, -1, 0])
    fireEvent.keyDown(options()[4]!, { key: 'Home' })
    expect(document.activeElement).toBe(options()[0])
    expect(inspected()).toBe('env')
    const escape = createEvent.keyDown(options()[0]!, { key: 'Escape' })
    fireEvent(options()[0]!, escape)
    expect(escape.defaultPrevented).toBe(true)
    expect(options()[1]!.getAttribute('aria-selected')).toBe('false')

    fireEvent.mouseEnter(options()[3]!)
    expect(inspected()).toBe('tool:bash')
    fireEvent.click(options()[3]!)
    expect(options()[3]!.getAttribute('aria-selected')).toBe('true')
    fireEvent.click(options()[3]!)
    expect(options()[3]!.getAttribute('aria-selected')).toBe('false')
    fireEvent.mouseLeave(screen.getByRole('listbox'))
    expect(screen.queryByRole('region', { name: 'Segment details' })).toBeNull()
  })

  it('lets Escape through when nothing is pinned or hovered', () => {
    const { props } = setup(xraySnapshot())
    render(<XRayDrawer {...props} />)
    act(() => options()[0]!.focus())
    const escape = createEvent.keyDown(options()[0]!, { key: 'Escape' })
    fireEvent(options()[0]!, escape)
    expect(escape.defaultPrevented).toBe(false)
  })

  it('locates the culprit, focuses the pinned block and announces it; the evidence card comes from blame.culprit', () => {
    const { props } = setup(xraySnapshot())
    const { container } = render(<XRayDrawer {...props} />)
    const caret = container.querySelector<HTMLElement>('[data-xray-caret]')!
    expect(Number.parseFloat(caret.style.left)).toBeCloseTo(41, 5)
    expect(screen.getByText('First differing byte: 4,100')).toBeTruthy()
    expect(options()[1]!.dataset.culprit).toBe('true')

    const card = culpritCard()
    expect(within(card).getByText('Cache breaker')).toBeTruthy()
    expect(within(card).getByText('Changes every turn: date')).toBeTruthy()
    expect(card.textContent).toContain('Recommendation: This section changes every turn. Consider approving a move to the end.')
    expect(card.textContent).toContain('Name only')
    expect(card.textContent).toContain('byte 4,100')

    fireEvent.click(screen.getByRole('button', { name: 'Find what broke the cache' }))
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(options()[1])
    expect(announcer()).toBe('Located the cache breaker: env')
    expect(inspector().textContent).toContain('Bytes 4,000–4,200, 200 bytes, 2% of prefix, ≈ 50 tokens')
    expect(within(inspector()).getByText('Cache breaker')).toBeTruthy()
    // The approval lives on the culprit card only, never offered twice.
    expect(screen.getAllByRole('button', { name: 'Move env to the end' })).toHaveLength(1)
  })

  it('approves and switches mode in ONE atomic request bound to the reviewed risk, then undoes by token', async () => {
    const { props, transport, uiStore, respond } = setup(xraySnapshot())
    render(<XRayDrawer {...props} />)
    const trigger = within(culpritCard()).getByRole('button', { name: 'Move env to the end' })
    fireEvent.click(trigger)
    const choice = screen.getByRole('group', { name: /Approving env only takes effect/ })
    expect(choice.textContent).toContain('The mode is “Safe changes only”.')
    // Focus moves to the step's primary action.
    expect(document.activeElement).toBe(within(choice).getByRole('button', { name: 'Approve and switch mode' }))
    expect(transport.posts).toHaveLength(0)

    fireEvent.click(within(choice).getByRole('button', { name: 'Approve and switch mode' }))
    const [approve] = transport.postsOfType('approve-dynamic-section')
    expect(approve!.body).toEqual({
      type: 'approve-dynamic-section',
      sectionName: 'env',
      sessionId: 's1',
      sourcePlugin: null,
      reviewedRiskLevel: 'medium',
      reviewedRiskReasons: [],
      switchModeTo: 'with-approved-overrides',
    })
    expect(document.activeElement?.textContent).toBe('Approving the move of env…')
    // Optimistic: chip and mode switch appear immediately.
    expect(within(approvedSection()).getByRole('button', { name: 'Revoke env' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Include approved changes' }).getAttribute('aria-selected')).toBe('true')

    await respond(approve, { policy: policyWithRules([makeRule('env', 'medium')], { mode: 'with-approved-overrides' }) }, true, { undoToken: 'undo-1' })
    expect(transport.postsOfType('set-mode')).toHaveLength(0)
    expect(uiStore.getSnapshot().lastApproval).toEqual({
      sessionId: 's1',
      hostInstanceId: HOST_ID,
      sectionName: 'env',
      sourcePlugin: null,
      undoToken: 'undo-1',
      appliedInMode: 'with-approved-overrides',
    })
    const banner = document.querySelector<HTMLElement>('[data-approval-banner]')!
    expect(banner.textContent).toContain('Approved moving env to the end, takes effect next turn')
    expect(document.activeElement).toBe(banner)
    expect(within(culpritCard()).getByText('Already approved.')).toBeTruthy()

    const undo = within(banner).getByRole('button', { name: 'Undo' })
    fireEvent.click(undo)
    const [undoCall] = transport.postsOfType('undo-approval')
    expect(undoCall!.body).toEqual({ type: 'undo-approval', undoToken: 'undo-1' })
    expect((undo as HTMLButtonElement).disabled).toBe(true)
    expect(undo.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(undo)
    expect(transport.postsOfType('undo-approval')).toHaveLength(1)

    await respond(undoCall, { policy: makePolicy({ mode: 'with-approved-overrides' }) }, true, {
      message: 'Section approval revoked. Override mode remains active for other approvals.',
    })
    expect(document.querySelector('[data-approval-banner]')).toBeNull()
    expect(document.querySelector('[data-approval-notice]')?.textContent).toContain('Override mode remains active for other approvals.')
    expect(document.activeElement).toBe(within(approvedSection()).getByRole('heading', { name: 'Approved moves' }))
    expect(within(approvedSection()).getByText('Nothing approved yet.')).toBeTruthy()
    // Never a second client-side mode request.
    expect(transport.postsOfType('set-mode')).toHaveLength(0)
  })

  it('keeps the undo token after a network failure so Undo can be retried, and drops it once the host rejects it', async () => {
    const { props, transport, uiStore, respond } = setup(xraySnapshot({ policy: makePolicy({ mode: 'with-approved-overrides' }) }))
    render(<XRayDrawer {...props} />)
    fireEvent.click(within(culpritCard()).getByRole('button', { name: 'Move env to the end' }))
    await respond(transport.postsOfType('approve-dynamic-section')[0], {
      policy: policyWithRules([makeRule('env', 'medium')], { mode: 'with-approved-overrides' }),
    }, true, { undoToken: 'undo-9' })
    const undo = () => within(document.querySelector<HTMLElement>('[data-approval-banner]')!).getByRole('button', { name: 'Undo' })
    fireEvent.click(undo())
    await act(async () => {
      transport.postsOfType('undo-approval')[0]!.deferred.reject(new TypeError('Failed to fetch'))
      await flushMicrotasks()
    })
    expect(uiStore.getSnapshot().lastApproval?.undoToken).toBe('undo-9')
    expect((undo() as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(undo())
    expect(transport.postsOfType('undo-approval').map((call) => call.body)).toEqual([
      { type: 'undo-approval', undoToken: 'undo-9' },
      { type: 'undo-approval', undoToken: 'undo-9' },
    ])
    await act(async () => {
      transport.postsOfType('undo-approval')[1]!.deferred.resolve({ ok: false, error: 'Undo token is no longer valid', state: makeSnapshot({ revision: 9 }) })
      await flushMicrotasks()
    })
    expect(uiStore.getSnapshot().lastApproval).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('Undo token is no longer valid')
  })

  it('"Approve only" in safe-context-only is honest: inactive banner, Switch mode, Inactive chip', async () => {
    const { props, transport, respond } = setup(xraySnapshot())
    render(<XRayDrawer {...props} />)
    fireEvent.click(within(culpritCard()).getByRole('button', { name: 'Move env to the end' }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve only' }))
    const [approve] = transport.postsOfType('approve-dynamic-section')
    expect(approve!.body).not.toHaveProperty('switchModeTo')
    await respond(approve, { policy: policyWithRules([makeRule('env', 'medium')]) }, true, { undoToken: 'undo-2' })

    const banner = document.querySelector<HTMLElement>('[data-approval-banner]')!
    expect(banner.textContent).toContain('saved, but inactive until “Include approved changes” mode is on')
    expect(banner.textContent).not.toContain('takes effect next turn')
    const chip = within(approvedSection()).getByText('env').closest('li')!
    expect(within(chip).getByText('Medium')).toBeTruthy()
    expect(within(chip).getByText('Inactive')).toBeTruthy()
    expect(within(approvedSection()).getByText(/These approvals are inactive in the current mode/)).toBeTruthy()

    fireEvent.click(within(banner).getByRole('button', { name: 'Switch mode' }))
    expect(transport.postsOfType('set-mode').map((call) => call.body)).toEqual([{ type: 'set-mode', mode: 'with-approved-overrides' }])
    await respond(transport.postsOfType('set-mode')[0], { policy: policyWithRules([makeRule('env', 'medium')], { mode: 'with-approved-overrides' }) })
    expect(document.querySelector('[data-approval-banner]')!.textContent).toContain('takes effect next turn')
    expect(within(approvedSection()).queryByText('Inactive')).toBeNull()
  })

  it('guards high-risk sections with a focused second confirmation; Cancel returns focus to the trigger', () => {
    const { props, transport } = setup(xraySnapshot({ policy: makePolicy({ mode: 'with-approved-overrides' }) }))
    render(<XRayDrawer {...props} />)
    fireEvent.click(options()[2]!)
    const trigger = within(inspector()).getByRole('button', { name: 'Move rules to the end' })
    act(() => trigger.focus())
    fireEvent.click(trigger)
    const risk = screen.getByRole('group', { name: 'Moving this section may change how the model behaves.' })
    expect(document.activeElement).toBe(within(risk).getByRole('button', { name: 'I understand, move it' }))
    expect(transport.posts).toHaveLength(0)

    fireEvent.click(within(risk).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('group', { name: /may change how the model behaves/ })).toBeNull()
    const again = within(inspector()).getByRole('button', { name: 'Move rules to the end' })
    expect(document.activeElement).toBe(again)
    expect(document.activeElement).not.toBe(document.body)

    fireEvent.click(again)
    fireEvent.click(screen.getByRole('button', { name: 'I understand, move it' }))
    // Already in override mode: no mode prompt, one request carrying the reviewed risk.
    expect(transport.posts.map((call) => call.body)).toEqual([{
      type: 'approve-dynamic-section',
      sectionName: 'rules',
      sessionId: 's1',
      sourcePlugin: null,
      reviewedRiskLevel: 'high',
      reviewedRiskReasons: ['imperative-rule'],
    }])
  })

  it('attributes a removed culprit without blaming its unchanged successor or offering a bogus approval', () => {
    const clock = attribution('section', 'custom:clock', { sourcePlugin: 'clock-plugin', risk: 'low' })
    const planPolicy = attribution('section', 'plan:policy', { risk: 'low' })
    const { props } = setup(makeSnapshot({
      sessions: [makeSession({
        latestBlame: makeBlame({
          firstDifferenceByte: 4_000,
          matchingPrefixBytes: 4_000,
          culprit: { attribution: clock, recommendation: 'review-dynamic-section', volatileVariables: ['now'] },
          segments: [
            segment(0, 4_000, 'cached', attribution('section', 'identity')),
            segment(4_000, 6_000, 'mutated', planPolicy),
            segment(6_000, 10_000, 'invalidated-downstream', attribution('tool', 'tool:bash')),
          ],
        }),
        latestSections: [
          makeSection('identity', 'static-prefix', 'low', [], 0),
          makeSection('plan:policy', 'static-prefix', 'low', [], 1),
        ],
      })],
    }))
    render(<XRayDrawer {...props} />)
    const card = culpritCard()
    expect(within(card).getByText('custom:clock')).toBeTruthy()
    expect(card.querySelector('[data-culprit-presence]')?.getAttribute('data-culprit-presence')).toBe('absent')
    expect(card.textContent).toContain('removed this turn')
    expect(card.textContent).toContain('clock-plugin')
    expect(within(card).getByText('This section is no longer in the prompt, so there is nothing to approve.')).toBeTruthy()
    expect(within(card).queryByRole('button')).toBeNull()
    expect(options().some((option) => option.dataset.culprit === 'true')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Find what broke the cache' }))
    expect(document.activeElement).toBe(card)
    expect(announcer()).toBe('The cache breaker custom:clock was removed this turn; see the card below')
    expect(options().some((option) => option.getAttribute('aria-selected') === 'true')).toBe(false)

    // The innocent successor is inspectable but never labelled as the cache breaker.
    fireEvent.click(options()[1]!)
    expect(inspected()).toBe('plan:policy')
    expect(within(inspector()).queryByText('Cache breaker')).toBeNull()
  })

  it('locates a removed tail past the end of the prefix', () => {
    const { props } = setup(makeSnapshot({
      sessions: [makeSession({
        latestBlame: makeBlame({
          previousBytes: 12_000,
          nextBytes: 10_000,
          matchingPrefixBytes: 10_000,
          firstDifferenceByte: 10_000,
          culprit: { attribution: attribution('message', 'user#2'), recommendation: 'inspect-source', volatileVariables: [] },
          segments: [segment(0, 10_000, 'cached', attribution('section', 'identity'))],
        }),
      })],
    }))
    const { container } = render(<XRayDrawer {...props} />)
    expect(screen.getByText(/Differs from byte 10,000/)).toBeTruthy()
    expect(container.querySelector<HTMLElement>('[data-xray-caret]')!.style.left).toBe('100%')
    const locate = screen.getByRole('button', { name: 'Find what broke the cache' }) as HTMLButtonElement
    expect(locate.disabled).toBe(false)
    fireEvent.click(locate)
    expect(document.activeElement).toBe(culpritCard())
    expect(culpritCard().textContent).toContain('Content at the end of the last turn was removed this turn.')
  })

  it('refuses to move protected anchors and flags approvals that need re-review', () => {
    const { props } = setup(xraySnapshot({ policy: policyWithRules([makeRule('rules', 'medium')]) }))
    render(<XRayDrawer {...props} />)
    fireEvent.click(options()[0]!)
    expect(within(inspector()).getByText('This is a protected anchor and can’t be moved.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Move dsh:identity/ })).toBeNull()

    const chip = within(approvedSection()).getByText('rules').closest('li')!
    expect(within(chip).getByText('Needs re-review')).toBeTruthy()
    expect(within(chip).getByText('Inactive')).toBeTruthy()
    fireEvent.click(options()[2]!)
    expect(within(inspector()).getByRole('button', { name: 'Review and re-approve moving rules' })).toBeTruthy()
  })

  it('separates provider hit rate from local byte match and is honest about unverified pricing', () => {
    const { props, push } = setup(xraySnapshot({}, {
      latestBlame: makeBlame({ providerHitRate: null, sameRoute: false, estimatedWastedUsd: null }),
      latestToolDrift: { hasDrift: true, added: ['web_search', 'fetch'], removed: ['old_tool'], changed: ['bash'] },
    }))
    render(<XRayDrawer {...props} />)
    expect(within(screen.getByRole('group', { name: 'Provider cache hit' })).getByText('Not reported')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Local prefix match' })).getByText('41%')).toBeTruthy()
    expect(screen.getByText(/1\.48k tokens wasted, Unpriced: no verified pricing for this route/)).toBeTruthy()
    expect(screen.getByText('Model or provider changed since the last turn, so the cache started over.')).toBeTruthy()
    expect(screen.getByText('+ Added: web_search, fetch')).toBeTruthy()
    expect(screen.getByText('− Removed: old_tool')).toBeTruthy()
    expect(screen.getByText('~ Changed: bash')).toBeTruthy()

    push(makeSnapshot({ generatedAtMs: BASE_MS + 10, sessions: [makeSession({ ledger: makeLedger({ latestTurnHitRate: 0.873 }) })] }))
    expect(screen.getByText('Need at least two turns to compare.')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Provider cache hit' })).getByText('87%')).toBeTruthy()
  })

  it('drives the prompt compiler controls and lists sections and planned breakpoints', () => {
    const { props, transport } = setup(xraySnapshot())
    render(<XRayDrawer {...props} />)
    // rc.5 SegmentedControl ignores the already-selected option.
    fireEvent.click(screen.getByRole('tab', { name: 'Safe changes only' }))
    expect(transport.posts).toHaveLength(0)
    fireEvent.click(screen.getByRole('tab', { name: 'Observe only' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Leave the tail as is' }))
    expect(transport.posts.map((call) => call.body)).toEqual([
      { type: 'set-mode', mode: 'observe-only' },
      { type: 'set-preserve-suffix', preserveSuffixPrecedence: false },
    ])
    expect(screen.getByText('Stable prefix · 3')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Planned breakpoints' })).toBeTruthy()
    expect(screen.getByText('The provider caches automatically. No breakpoints needed.')).toBeTruthy()
  })

  it('renders an empty bar without an empty listbox and survives 150 segments and zero width', () => {
    const { props, push } = setup(xraySnapshot({}, { latestBlame: makeBlame({ segments: [], culprit: null, firstDifferenceByte: null }) }))
    render(<XRayDrawer {...props} />)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByText('No prefix segments to show for this turn.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Find what broke the cache' }) as HTMLButtonElement).disabled).toBe(true)

    const many = Array.from({ length: 150 }, (_, i) => segment(i * 10, i * 10 + 10, i % 7 === 3 ? 'mutated' : 'cached'))
    push(xraySnapshot({}, { latestBlame: makeBlame({ segments: many, nextBytes: 1_500, firstDifferenceByte: 30 }) }))
    const rendered = options()
    expect(rendered.length).toBeGreaterThan(0)
    expect(rendered.length).toBeLessThanOrEqual(150)
    expect(rendered.filter((option) => option.tabIndex === 0)).toHaveLength(1)
    expect(new Set(rendered.map((option) => option.getAttribute('aria-label'))).size).toBeGreaterThan(1)
  })
})

// ---------------------------------------------------------------------------------------------
// Keepalive & ledger tab

function keepaliveSnapshot(sessionPatch: Parameters<typeof makeSession>[0] = {}, patch: Partial<CachelineStateSnapshot> = {}) {
  return makeSnapshot({
    sessions: [
      makeSession({
        evaluation: makeEvaluation({
          expiresAtMs: BASE_MS + 90_000,
          dueAtMs: BASE_MS + 60_000,
          economics: {
            allowed: true,
            reason: 'allowed',
            cacheRebuildCostUsd: 0.01,
            nextProbeCostUsd: 0.0021,
            projectedSpendUsd: 0.0021,
            spendLimitUsd: 0.0065,
          },
        }),
        ...sessionPatch,
      }),
    ],
    ...patch,
  })
}

const settingsToggle = () => screen.getByRole('button', { name: 'Settings' })

describe('KeepaliveLedgerTab', () => {
  it('shows live sliding-TTL countdowns and honest notes for opaque, unknown and generating', async () => {
    const { props, push } = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...props} />)
    expect(screen.getByText('1:30')).toBeTruthy()
    expect(screen.getByText('Ping due in 1:00')).toBeTruthy()
    expect(screen.getByText('Not pinging: Not time yet')).toBeTruthy()
    await tick(1_000)
    expect(screen.getByText('1:29')).toBeTruthy()
    expect(screen.getByText('Ping due in 0:59')).toBeTruthy()

    push(keepaliveSnapshot({ profile: makeProfile({ ttlKind: 'long-opaque', ttlMs: null }) }, { generatedAtMs: BASE_MS + 1_001 }))
    expect(screen.getByText(/manages its cache on its own/)).toBeTruthy()
    expect(screen.queryByRole('timer')).toBeNull()
    push(makeSnapshot({ generatedAtMs: BASE_MS + 1_002 }))
    expect(screen.getByText(/Cache lifetime is unknown for this model/)).toBeTruthy()
    push(keepaliveSnapshot({ isGenerating: true }, { generatedAtMs: BASE_MS + 1_003 }))
    expect(screen.getByText('Waiting for the current reply to finish.')).toBeTruthy()
    push(keepaliveSnapshot({ evaluation: makeEvaluation({ eligible: true, reason: null }) }, { generatedAtMs: BASE_MS + 1_004 }))
    expect(screen.getByText('Keepalive on')).toBeTruthy()
  })

  it('never starts a lock from a preset; the Switch engages it and Renew re-applies the chosen duration', async () => {
    const { props, transport, respond } = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...props} />)
    const lockPosts = () => transport.postsOfType('set-overtime-lock')
    expect(screen.getByText('Off')).toBeTruthy()

    // Choosing a duration while unlocked only selects it: no request, no spend.
    fireEvent.click(screen.getByRole('tab', { name: '1 hour' }))
    fireEvent.click(screen.getByRole('tab', { name: '15 min' }))
    fireEvent.click(screen.getByRole('tab', { name: '1 hour' }))
    expect(lockPosts()).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /^Renew/ })).toBeNull()

    fireEvent.click(screen.getByRole('switch', { name: 'Overtime Lock' }))
    expect(Math.abs((lockPosts()[0]!.body as { expiresAtMs: number }).expiresAtMs - (BASE_MS + 3_600_000))).toBeLessThan(1_000)
    await respond(lockPosts()[0], keepaliveSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 3_600_000 } }))
    expect(screen.getByText('Overtime Lock: 1:00:00 left')).toBeTruthy()

    // Re-clicking the selected preset cannot renew (rc.5 suppresses it); Renew can.
    fireEvent.click(screen.getByRole('tab', { name: '1 hour' }))
    expect(lockPosts()).toHaveLength(1)
    await tick(10_000)
    fireEvent.click(screen.getByRole('button', { name: 'Renew for 1 hour' }))
    expect(Math.abs((lockPosts()[1]!.body as { expiresAtMs: number }).expiresAtMs - (BASE_MS + 10_000 + 3_600_000))).toBeLessThan(1_000)
    await respond(lockPosts()[1], keepaliveSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 3_610_000 } }))

    fireEvent.click(screen.getByRole('tab', { name: 'Until stopped' }))
    expect(lockPosts()).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Renew for Until stopped' }))
    expect(lockPosts()[2]!.body).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: true })
    await respond(lockPosts()[2], keepaliveSnapshot({ overtimeLock: { enabled: true } }))
    expect(screen.getByText('Overtime Lock stays on until you turn it off.')).toBeTruthy()

    fireEvent.click(screen.getByRole('switch', { name: 'Overtime Lock' }))
    expect(lockPosts()[3]!.body).toEqual({ type: 'set-overtime-lock', sessionId: 's1', enabled: false })
  })

  it('shows an expired lock as Expired and unlocked on the shared clock, in the drawer and the pill', async () => {
    const { props } = setup(keepaliveSnapshot({ overtimeLock: { enabled: true, expiresAtMs: BASE_MS + 2_000 } }), { tab: 'keepalive' })
    render(
      <>
        <StatusPill {...props} />
        <XRayDrawer {...props} />
      </>,
    )
    expect(screen.getByRole('switch', { name: 'Overtime Lock' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('button', { name: 'Turn off Overtime Lock' })).toBeTruthy()
    await tick(2_000)
    expect(screen.getByRole('switch', { name: 'Overtime Lock' }).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Expired. Turn it on again if you still need it.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Renew/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Turn on Overtime Lock (30 min)' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('resets the lock duration choice when switching sessions', () => {
    const { props } = setup(keepaliveSnapshot({}, {
      sessions: [makeSession(), makeSession({ sessionId: 's2', model: 'claude-sonnet' })],
    }), { tab: 'keepalive' })
    render(<XRayDrawer {...props} />)
    fireEvent.click(screen.getByRole('tab', { name: '1 hour' }))
    expect(screen.getByRole('tab', { name: '1 hour' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.change(screen.getByLabelText('Session to inspect'), { target: { value: 's2' } })
    expect(screen.getByRole('tab', { name: '30 min' }).getAttribute('aria-selected')).toBe('true')
  })

  it('quotes the manual probe when eligible and disables it with the exact reason when not', () => {
    const { props, transport, push } = setup(keepaliveSnapshot({
      evaluation: makeEvaluation({ circuitStatus: 'open' }),
      lastProbeError: 'HTTP 529',
    }), { tab: 'keepalive' })
    render(<XRayDrawer {...props} />)
    const section = screen.getByRole('region', { name: 'Manual keepalive' })
    const probe = within(section).getByRole('button', { name: 'Ping now (≈ $0.0021)' }) as HTMLButtonElement
    expect(probe.disabled).toBe(false)
    fireEvent.click(probe)
    expect(transport.posts[0]!.body).toEqual({ type: 'trigger-keepalive', sessionId: 's1' })
    expect(probe.getAttribute('aria-busy')).toBe('true')
    expect(probe.disabled).toBe(true)
    expect(within(section).getByText('Tripped, paused')).toBeTruthy()
    expect(within(section).getByText('Last ping failed: HTTP 529')).toBeTruthy()
    fireEvent.click(within(section).getByRole('button', { name: 'Reset' }))
    expect(transport.posts[1]!.body).toEqual({ type: 'reset-circuit', sessionId: 's1' })

    push(keepaliveSnapshot({ manualProbe: makeManualProbe({ eligible: false, reason: 'cache-expired', economics: null }) }))
    const blocked = within(screen.getByRole('region', { name: 'Manual keepalive' })).getByRole('button', { name: 'Ping now' }) as HTMLButtonElement
    expect(blocked.disabled).toBe(true)
    const reason = screen.getByText('Manual ping unavailable: Cache already expired, so a ping can’t save it')
    expect(blocked.getAttribute('aria-describedby')).toBe(reason.id)
    for (const why of ['spend-limit', 'circuit-open', 'no-snapshot', 'generating', 'in-flight'] as const) {
      push(keepaliveSnapshot({ manualProbe: makeManualProbe({ eligible: false, reason: why, economics: null }) }))
      expect((screen.getByRole('button', { name: 'Ping now' }) as HTMLButtonElement).disabled).toBe(true)
      expect(document.querySelector('[data-probe-blocked]')?.getAttribute('data-probe-blocked')).toBe(why)
    }
  })

  it('keeps null net savings honest, switches scope, and resets exactly the target captured when the dialog opened', () => {
    const { props, transport } = setup(keepaliveSnapshot({
      ledger: makeLedger({
        turns: 5,
        probes: 1,
        unreportedTurns: 2,
        unpricedTurns: 1,
        accountedNetSavingsUsd: 0.5,
        readDiscountUsd: 0.6,
        writePremiumUsd: 0.08,
        keepaliveSpendUsd: 0.02,
        turnUsage: { inputTokens: 12_000, outputTokens: 900, cacheReadTokens: null, cacheWriteTokens: null },
      }),
    }, {
      globalLedger: makeLedger({ netSavingsUsd: 1.25, turns: 9 }),
      sessions: [
        makeSession({
          ledger: makeLedger({ turns: 5, unreportedTurns: 2, unpricedTurns: 1, accountedNetSavingsUsd: 0.5, turnUsage: { inputTokens: 12_000, outputTokens: 900, cacheReadTokens: null, cacheWriteTokens: null } }),
        }),
        makeSession({ sessionId: 's2', model: 'claude-sonnet' }),
      ],
    }), { tab: 'keepalive' })
    render(<XRayDrawer {...props} />)
    const ledger = screen.getByRole('region', { name: 'Ledger' })
    expect(within(ledger).getByText('Can’t tell yet')).toBeTruthy()
    expect(within(ledger).getByText('Partial total (some turns not counted): $0.500')).toBeTruthy()
    expect(within(ledger).getByText('2 turns had no cache data and aren’t counted.')).toBeTruthy()
    expect(within(ledger).getByText('1 turn had no pricing and isn’t counted.')).toBeTruthy()
    const table = within(ledger).getByRole('region', { name: 'Token usage' })
    const turnsRow = within(table).getByRole('rowheader', { name: 'Turns (5)' }).closest('tr')!
    expect(within(turnsRow).getAllByText('Not reported')).toHaveLength(2)
    expect(within(turnsRow).getByText('12k')).toBeTruthy()

    fireEvent.click(within(ledger).getByRole('tab', { name: 'All sessions' }))
    expect(ledger.querySelector('[data-ledger-net]')?.textContent).toBe('$1.25')
    fireEvent.click(within(ledger).getByRole('button', { name: 'Reset' }))
    let dialog = screen.getByRole('dialog', { name: 'Reset the ledger?' })
    expect(dialog.textContent).toContain('This clears the numbers for every session.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(transport.posts).toHaveLength(0)

    fireEvent.click(within(ledger).getByRole('tab', { name: 'This session' }))
    fireEvent.click(within(screen.getByRole('region', { name: 'Ledger' })).getByRole('button', { name: 'Reset' }))
    dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('This clears the numbers for session deepseek-chat · s1.')
    // Switching the inspected session while the dialog is open must not retarget the reset.
    fireEvent.change(screen.getByLabelText('Session to inspect'), { target: { value: 's2' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm' }))
    expect(transport.posts[0]!.body).toEqual({ type: 'reset-ledger', sessionId: 's1' })
  })

  it('controls the Settings DisclosureRow and keeps unsaved drafts across collapse and tab switches', () => {
    const { props, transport } = setup(keepaliveSnapshot(), { tab: 'keepalive' })
    render(<XRayDrawer {...props} />)
    expect(settingsToggle().getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('form', { name: 'Keepalive' })).toBeNull()
    fireEvent.click(settingsToggle())
    expect(settingsToggle().getAttribute('aria-expanded')).toBe('true')
    const form = screen.getByRole('form', { name: 'Keepalive' })
    expect(within(form).getAllByRole('textbox')).toHaveLength(8)
    expect(screen.getByRole('group', { name: 'Per-model overrides' })).toBeTruthy()
    fireEvent.change(within(form).getByLabelText('Max pings in a row'), { target: { value: '5' } })

    fireEvent.click(settingsToggle())
    expect(screen.queryByRole('form', { name: 'Keepalive' })).toBeNull()
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'X-Ray' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Keepalive & ledger' }))
    expect(settingsToggle().getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(settingsToggle())
    const restored = screen.getByRole('form', { name: 'Keepalive' })
    expect((within(restored).getByLabelText('Max pings in a row') as HTMLInputElement).value).toBe('5')
    fireEvent.click(within(restored).getByRole('button', { name: 'Save' }))
    expect(transport.posts[0]!.body).toEqual({
      type: 'update-keepalive-config',
      patch: { maxConsecutiveKeepalives: 5 },
      expectedPolicyRevision: 1,
    })
  })

  it('protects dirty keepalive fields, rebases on unrelated policy changes and flags real conflicts', async () => {
    const { props, transport, push, respond } = setup(keepaliveSnapshot(), { tab: 'keepalive', settingsOpen: true })
    render(<XRayDrawer {...props} />)
    const form = () => screen.getByRole('form', { name: 'Keepalive' })
    const field = (label: string) => within(form()).getByLabelText(label) as HTMLInputElement
    const save = () => within(form()).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save().disabled).toBe(true)

    fireEvent.change(field('Max pings in a row'), { target: { value: '5' } })
    // An unrelated live update (another field + another policy change) refreshes untouched fields only.
    push(keepaliveSnapshot({}, {
      generatedAtMs: BASE_MS + 5,
      policyRevision: 3,
      policy: makePolicy({ mode: 'observe-only', keepaliveConfig: { ...DEFAULT_CONFIG, minCachedTokens: 20_000 } }),
    }))
    expect(field('Min cached tokens to keep warm').value).toBe('20000')
    expect(field('Max pings in a row').value).toBe('5')
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.click(save())
    expect(transport.posts[0]!.body).toEqual({ type: 'update-keepalive-config', patch: { maxConsecutiveKeepalives: 5 }, expectedPolicyRevision: 3 })
    expect(field('Max pings in a row').readOnly).toBe(true)
    // The host clamps or accepts the value; the saved draft is reconciled and follows the host again.
    await respond(transport.posts[0], {
      policyRevision: 4,
      policy: makePolicy({ mode: 'observe-only', keepaliveConfig: { ...DEFAULT_CONFIG, minCachedTokens: 20_000, maxConsecutiveKeepalives: 4 } }),
    })
    expect(field('Max pings in a row').value).toBe('4')
    expect(field('Max pings in a row').readOnly).toBe(false)

    fireEvent.change(field('Max pings in a row'), { target: { value: '2.5' } })
    expect(within(form()).getByText('Must be a whole number')).toBeTruthy()
    expect(save().disabled).toBe(true)
    fireEvent.change(field('Max pings in a row'), { target: { value: '6' } })
    // Someone else changes the very field being edited: conflict, never a silent clobber.
    push(keepaliveSnapshot({}, {
      policyRevision: 5,
      policy: makePolicy({ keepaliveConfig: { ...DEFAULT_CONFIG, minCachedTokens: 20_000, maxConsecutiveKeepalives: 9 } }),
    }))
    const conflict = within(form()).getByRole('alert')
    expect(conflict.textContent).toContain('These settings changed elsewhere')
    expect(save().disabled).toBe(true)
    expect(field('Max pings in a row').value).toBe('6')
    fireEvent.click(within(conflict).getByRole('button', { name: 'Reload latest' }))
    expect(field('Max pings in a row').value).toBe('9')
    expect(within(form()).queryByRole('alert')).toBeNull()
  })

  it('shows a conflict banner when the host rejects a stale expectedPolicyRevision', async () => {
    const { props, transport } = setup(keepaliveSnapshot(), { tab: 'keepalive', settingsOpen: true })
    render(<XRayDrawer {...props} />)
    const form = screen.getByRole('form', { name: 'Keepalive' })
    fireEvent.change(within(form).getByLabelText('Max pings in a row'), { target: { value: '5' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await act(async () => {
      transport.posts[0]!.deferred.resolve({
        ok: false,
        error: 'Policy changed concurrently; please refresh settings before saving.',
        state: makeSnapshot({ revision: 2 }),
      })
      await flushMicrotasks()
    })
    expect(within(screen.getByRole('form', { name: 'Keepalive' })).getByRole('button', { name: 'Reload latest' })).toBeTruthy()
  })

  it('edits provider overrides: explicit verified, live alert only on toggle, tri-state null round-trip', async () => {
    const { props, transport, respond } = setup(keepaliveSnapshot({}, {
      policy: makePolicy({
        providerOverrides: [
          { provider: 'relay', pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0.1, cacheWriteRate: 1.25 }, verified: true },
          { model: 'cleared', ttlMs: null, pricing: null, verified: false },
        ],
      }),
    }), { tab: 'keepalive', settingsOpen: true })
    render(<XRayDrawer {...props} />)
    const editor = screen.getByRole('group', { name: 'Per-model overrides' })
    const save = () => within(editor).getByRole('button', { name: 'Save' }) as HTMLButtonElement
    // Existing verified pricing is described, not shouted on mount.
    expect(within(editor).queryByRole('alert')).toBeNull()
    expect(within(editor).getByText(/keepalive spends real money/)).toBeTruthy()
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
    // Custom prices without the check are saved as unverified and never authorize spend.
    expect(within(added).getByText('Unverified pricing: saved, but it won’t authorize keepalive spend.')).toBeTruthy()
    expect(within(added).queryByRole('alert')).toBeNull()
    fireEvent.click(within(added).getByRole('button', { name: 'Move Override 3 up' }))
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    expect(transport.posts[0]!.body).toEqual({
      type: 'set-provider-overrides',
      overrides: [
        { provider: 'relay', pricing: { inputRate: 1, outputRate: 2, cacheReadRate: 0.1, cacheWriteRate: 1.25 }, verified: true },
        { ttlKind: 'sliding', ttlMs: 300_000, pricing: { inputRate: 3, outputRate: 15, cacheReadRate: 0.3, cacheWriteRate: 3.75 }, verified: false },
        { model: 'cleared', ttlMs: null, pricing: null, verified: false },
      ],
      expectedPolicyRevision: 1,
    })
    await respond(transport.posts[0], { policyRevision: 2 })

    const row = within(screen.getByRole('group', { name: 'Per-model overrides' })).getByRole('group', { name: 'Override 2' })
    fireEvent.click(within(row).getByLabelText('Pricing verified'))
    expect(within(row).getByRole('alert').textContent).toContain('keepalive spends real money')
  })
})

// ---------------------------------------------------------------------------------------------
// Health board

describe('HealthBoardTab', () => {
  const board = [
    makeHealth('env', 'D', { invalidations: 4, comparedTurns: 5, estimatedWastedTokens: 900 }),
    makeHealth('dsh:identity', 'A', { invalidations: 0, estimatedWastedTokens: 0 }),
    makeHealth('tool:bash', 'F', { kind: 'tool', invalidations: 3, comparedTurns: 3, estimatedWastedTokens: 200 }),
    makeHealth('user#2', 'B', { kind: 'message', invalidations: 6, comparedTurns: 20, estimatedWastedTokens: 5_000, estimatedWastedUsd: null, confidence: 'unknown' }),
  ]
  const rowLabels = () =>
    within(screen.getByRole('list', { name: 'Prompt health' })).getAllByRole('listitem').map((row) => row.dataset.contributor)

  it('sorts and filters with accessible grades and uniquely named drill-in buttons', () => {
    const { props } = setup(xraySnapshot({ healthBoard: board }), { tab: 'health' })
    render(<XRayDrawer {...props} />)
    expect(screen.getByText('Combined across all sessions, not just this one.')).toBeTruthy()
    expect(rowLabels()).toEqual(['tool:bash', 'env', 'user#2', 'dsh:identity'])
    expect(screen.getByRole('img', { name: 'Grade F' })).toBeTruthy()

    const userRow = screen.getByText('user#2').closest('li')!
    expect(within(userRow).getByText('Low confidence')).toBeTruthy()
    expect(within(userRow).getByText(/Unpriced/)).toBeTruthy()
    expect(within(userRow).getByText(/6 of 20 turns invalidated/)).toBeTruthy()
    const names = screen.getAllByRole('button', { name: /in X-Ray$/ }).map((button) => button.getAttribute('aria-label'))
    expect(names).toEqual(['View tool:bash in X-Ray', 'View env in X-Ray', 'View user#2 in X-Ray', 'View dsh:identity in X-Ray'])

    fireEvent.click(screen.getByRole('tab', { name: 'Wasted tokens' }))
    expect(rowLabels()[0]).toBe('user#2')
    fireEvent.click(screen.getByRole('tab', { name: 'Tools' }))
    expect(rowLabels()).toEqual(['tool:bash'])
    fireEvent.click(screen.getByRole('tab', { name: 'All' }))
    fireEvent.click(screen.getByLabelText('Hide A grades'))
    expect(rowLabels()).not.toContain('dsh:identity')
  })

  it('drills into the X-Ray by contributor identity, focusing and announcing the pinned block', () => {
    const { props } = setup(xraySnapshot({ healthBoard: board }), { tab: 'health' })
    render(<XRayDrawer {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'View env in X-Ray' }))
    expect(screen.getByRole('tab', { name: 'X-Ray' }).getAttribute('aria-selected')).toBe('true')
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(options()[1])
    expect(inspected()).toBe('env')
    expect(announcer()).toBe('Showing env in the X-Ray')
  })

  it('explains (and focuses) a notice when the contributor is not in the latest comparison', () => {
    const ghost = makeHealth('env', 'F', { sourcePlugin: 'other-plugin' } as never)
    const ghostBoard = [{ ...ghost, attribution: { ...ghost.attribution, sourcePlugin: 'other-plugin' } }]
    const { props } = setup(xraySnapshot({ healthBoard: ghostBoard }), { tab: 'health' })
    render(<XRayDrawer {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'View env in X-Ray' }))
    const notice = document.querySelector<HTMLElement>('[data-drill-notice]')!
    expect(notice.textContent).toContain('env isn’t part of this session’s latest comparison')
    expect(document.activeElement).toBe(notice)
    expect(announcer()).toContain('isn’t part of this session’s latest comparison')
    // Same name, different plugin: nothing was pinned silently.
    expect(options().some((option) => option.getAttribute('aria-selected') === 'true')).toBe(false)
    fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }))
    expect(document.querySelector('[data-drill-notice]')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Drawer chrome, title and zh

describe('XRayDrawer chrome and DrawerTitle', () => {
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

  it('keeps action errors until dismissed, wires aria-controls only to the mounted panel, and switches sessions', async () => {
    const { props, transport, push, respond } = setup(makeSnapshot({
      sessions: [makeSession(), makeSession({ sessionId: 's2', model: 'claude-sonnet', latestBlame: makeBlame({ sessionId: 's2' }) })],
    }))
    render(<XRayDrawer {...props} />)
    const tabs = within(screen.getByRole('tablist', { name: 'Cacheline views' })).getAllByRole('tab')
    const panel = screen.getByRole('tabpanel')
    expect(tabs.map((tab) => tab.getAttribute('aria-controls'))).toEqual([panel.id, null, null])
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs[0]!.id)
    expect(screen.getByText('Need at least two turns to compare.')).toBeTruthy()

    const switcher = screen.getByLabelText('Session to inspect') as HTMLSelectElement
    expect([...switcher.options].map((option) => option.textContent)).toEqual([
      'Follow the current session', 'deepseek-chat · s1', 'claude-sonnet · s2',
    ])
    fireEvent.change(switcher, { target: { value: 's2' } })
    expect(screen.getByRole('listbox')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Keepalive & ledger' }))
    expect(within(screen.getByRole('tablist', { name: 'Cacheline views' })).getAllByRole('tab').map((tab) => tab.getAttribute('aria-controls')))
      .toEqual([null, screen.getByRole('tabpanel').id, null])
    fireEvent.click(screen.getByRole('switch', { name: 'Overtime Lock' }))
    expect(transport.posts[0]!.body).toMatchObject({ type: 'set-overtime-lock', sessionId: 's2', enabled: true })

    await respond(transport.posts[0], {}, false)
    // WCAG 2.2.1: no timed auto-dismissal.
    await tick(60_000)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe('That didn’t work: nope')
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()

    act(() => transport.source.fail())
    expect(screen.getByText('Reconnecting…')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect now' }))
    expect(transport.sources).toHaveLength(2)

    push({ ...makeSnapshot(), version: 2 } as unknown as CachelineStateSnapshot)
    expect(screen.getByRole('alert').textContent).toContain('out of sync')
    fireEvent.click(screen.getByRole('switch', { name: 'Overtime Lock' }))
    expect(transport.posts).toHaveLength(1)
  })

  it('never duplicates DOM ids when two panes are mounted', () => {
    const { props } = setup(xraySnapshot({ healthBoard: [makeHealth('env', 'D')] }), { settingsOpen: true })
    render(
      <>
        <XRayDrawer {...props} />
        <XRayDrawer {...props} />
      </>,
    )
    for (const tab of ['xray', 'keepalive', 'health'] as const) {
      const ui = harnesses[0]!.uiStore
      act(() => ui.setTab(tab))
      const ids = [...document.querySelectorAll('[id]')].map((element) => element.id)
      expect(ids.length).toBeGreaterThan(2)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })

  it('renders every tab in zh with Chinese punctuation, zh number formatting and zero raw keys', () => {
    const { props } = setup(xraySnapshot({ healthBoard: [makeHealth('env', 'D', { comparedTurns: 1, invalidations: 1 })] }, {
      latestToolDrift: { hasDrift: true, added: ['web_search', 'fetch'], removed: [], changed: [] },
    }), { settingsOpen: true }, zh)
    const { container } = render(<XRayDrawer {...props} />)
    expect(screen.getByText('前缀字节一致')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '计划缓存断点' })).toBeTruthy()
    expect(screen.getByText('+ 新增：web_search、fetch')).toBeTruthy()
    expect(container.textContent).toContain('建议：这一段每轮都会变')
    expect(container.textContent).toContain('第一个不同的字节：第 4,100 字节')
    fireEvent.click(screen.getByRole('tab', { name: '保活与账本' }))
    expect(screen.getByRole('region', { name: '手动续期' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /立即续期（约 US\$0\.0021）|立即续期（约 \$0\.0021）/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: '健康度' }))
    expect(screen.getByRole('button', { name: '在透视里查看 env' })).toBeTruthy()
    expect(container.textContent).toContain('1 轮里失效 1 次')
    expect(container.textContent).not.toMatch(/⟦|\b(xray|pill|config|ledger|keepalive|health)\.[a-z]/)
    expect(container.textContent).not.toMatch(/[一-鿿]: /)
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
    const selector = 'style[data-plugin="dsh-cacheline"][data-plugin-css="dsh-cacheline/client.css"]'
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
