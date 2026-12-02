// @vitest-environment jsdom
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentType } from 'react'
import * as primitives from './mocks/dsh-primitives.js'
import { SEED } from '../scripts/seed-modules.mjs'
import { BUNDLE_BUDGET_BYTES, checkClientBundle, checkCss } from '../scripts/check-client-bundle.mjs'
import { scopeCssModule, scopeHash } from '../scripts/css-scope.mjs'
import type { CachelineInjectFace, CachelineSlotProps } from '../src/client/inject.js'
import {
  BASE_MS,
  bindHook,
  createMockContext,
  createTranslator,
  flushMicrotasks,
  GlobalEventSource,
  makeEvaluation,
  makeLedger,
  makeSession,
  makeSnapshot,
  stubNetwork,
} from './client-fixtures.js'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const libBundle = path.join(pkgRoot, 'lib', 'client.js')
const STYLE_SELECTOR = 'style[data-plugin="dsh-cacheline"][data-plugin-css="dsh-cacheline/client.css"]'

let tmpDir = ''
let code = ''
let libMtimeBefore: number | null = null

beforeAll(() => {
  // Build into an isolated temp dir: tests never write lib/client.js, so they cannot race `pnpm build`.
  libMtimeBefore = existsSync(libBundle) ? statSync(libBundle).mtimeMs : null
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dshcl-bundle-'))
  const outFile = path.join(tmpDir, 'client.js')
  execFileSync(process.execPath, ['scripts/build-client.mjs', '--outfile', outFile], { cwd: pkgRoot, stdio: 'pipe' })
  execFileSync(process.execPath, ['scripts/check-client-bundle.mjs', outFile], { cwd: pkgRoot, stdio: 'pipe' })
  code = readFileSync(outFile, 'utf8')
}, 120_000)

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

beforeEach(() => {
  for (const style of document.querySelectorAll('style[data-plugin]')) style.remove()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function extractCss(source: string): string {
  const match = /var __dshclCss=("(?:[^"\\\n]|\\.)*");\n/.exec(source)
  if (!match) throw new Error('no __dshclCss literal')
  return JSON.parse(match[1]!) as string
}

function loadBundle() {
  const loads: { id: string; factory: (require: (id: string) => unknown) => Record<string, unknown> }[] = []
  ;(window as unknown as { __ModuleLoader__: unknown }).__ModuleLoader__ = { load: (entry: (typeof loads)[number]) => loads.push(entry) }
  new Function(code)()
  const requested: string[] = []
  const modules: Record<string, unknown> = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'react-dom': ReactDOM,
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
  }
  const requireSeed = (id: string) => {
    requested.push(id)
    if (!(SEED as readonly string[]).includes(id)) throw new Error(`non-seed require: ${id}`)
    return modules[id] ?? {}
  }
  return { loads, requested, requireSeed }
}

describe('build-client + check-client-bundle', () => {
  it('builds into a temp dir without touching lib/client.js', () => {
    expect(existsSync(libBundle) ? statSync(libBundle).mtimeMs : null).toBe(libMtimeBefore)
  })

  it('passes every bundle check within the size budget', () => {
    const report = checkClientBundle(code)
    expect(report.failures).toEqual([])
    expect(report.bytes).toBeLessThanOrEqual(BUNDLE_BUDGET_BYTES)
    expect(report.requires.every((id: string) => (SEED as readonly string[]).includes(id))).toBe(true)
    expect(report.requires).toContain('react')
    expect(code.startsWith('window.__ModuleLoader__.load({id:"dsh-cacheline",factory:function(require){\n')).toBe(true)
    // charset: utf8 keeps Chinese copy raw instead of \u escapes.
    expect(code).toContain('前缀字节一致')
  })

  it('scopes every class and keyframes to dshcl_<6hex>_ and inlines the CSS literal exactly once', () => {
    const css = extractCss(code)
    const report = checkCss(css)
    expect(report.failures).toEqual([])
    expect(report.classes.length).toBeGreaterThan(40)
    for (const name of report.classes) expect(name).toMatch(/^dshcl_[0-9a-f]{6}_[A-Za-z][\w-]*$/)
    expect(report.keyframes.length).toBeGreaterThan(0)
    for (const name of report.keyframes) expect(name).toMatch(/^dshcl_[0-9a-f]{6}_/)
    // No minified 1–2 letter global classes, no global selectors, theme tokens only.
    expect(css).not.toMatch(/(^|[^\w-])\.[a-z]{1,2}[{,:\s.[>]/)
    expect(css).not.toMatch(/:root|(^|[}\s,])(html|body)[\s{,.]/)
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    // Chart and focus-ring tokens always carry DSH fallbacks.
    expect(css).toMatch(/var\(--dsw-alias-chart-system, ?var\(--dsw-alias-label-secondary\)\)/)
    expect(css).toMatch(/var\(--dsw-alias-chart-tools, ?var\(--dsw-alias-brand-primary\)\)/)
    expect(css).toMatch(/var\(--dsw-alias-chart-messages, ?var\(--dsw-alias-border-l3\)\)/)
    expect(css).toMatch(/var\(--dsw-focus-ring-color, ?var\(--dsw-alias-brand-primary\)\)/)
    expect(css).not.toMatch(/var\(--dsw-alias-chart-[a-z]+\)/)
    expect(css).toContain('color-scheme:light dark')
    const literal = JSON.stringify(css)
    expect(code.split(literal).length - 1).toBe(1)
    expect(code.match(/var __dshclCss=/g)).toHaveLength(1)
    // The JS class map is generated from the same prefix (hash of the package-relative path).
    const hash = scopeHash('src/client/components/StatusPill.module.css')
    expect(code).toContain(`"dshcl_${hash}_"`)
    expect(code).toMatch(/\["anchor","group",/)
    expect(css).toContain(`.dshcl_${hash}_anchor{`)
  })

  it('rejects unscoped, global, hex-colored or unscoped-keyframe CSS', () => {
    expect(checkCss('.a{color:red}').failures.join('\n')).toMatch(/unscoped class/)
    expect(checkCss(':root{--x:1}').failures.join('\n')).toMatch(/:root|does not target/)
    expect(checkCss('body .dshcl_abcdef_x{color:inherit}').failures.join('\n')).toMatch(/bare global/)
    expect(checkCss('body[data-ds-dark-theme] .dshcl_abcdef_x{color:inherit}').failures).toEqual([])
    expect(checkCss('.dshcl_abcdef_x{color:#fff}').failures.join('\n')).toMatch(/hex/)
    expect(checkCss('@keyframes spin{to{opacity:0}}.dshcl_abcdef_x{animation:spin 1s linear}').failures.join('\n'))
      .toMatch(/unscoped @keyframes spin[\s\S]*unscoped keyframes "spin"/)
    expect(checkClientBundle('window.__ModuleLoader__.load({id:"dsh-cacheline",factory:function(require){\nrequire(x)\n}});').failures.join('\n'))
      .toMatch(/non-literal require/)
  })

  it('scopes CSS modules deterministically without touching values, strings or attributes', () => {
    const source = `/* .comment {} */
.root[data-x='a.b'] .item:hover { opacity: 0.35; animation: spin 1.2s linear infinite; }
@media (prefers-reduced-motion: reduce) { .item { animation: none; } }
@keyframes spin { to { transform: rotate(360deg); } }`
    const { css, classes } = scopeCssModule(source, 'abc123')
    expect(classes).toEqual({ root: 'dshcl_abc123_root', item: 'dshcl_abc123_item' })
    expect(css).toContain(".dshcl_abc123_root[data-x='a.b'] .dshcl_abc123_item:hover")
    expect(css).toContain('opacity: 0.35; animation: dshcl_abc123_spin 1.2s linear infinite')
    expect(css).toContain('@keyframes dshcl_abc123_spin')
    expect(css).toContain('animation: none')
    expect(css).not.toContain('comment')
    expect(scopeHash('src/client/components/StatusPill.module.css')).toMatch(/^[0-9a-f]{6}$/)
  })
})

describe('loading the built bundle', () => {
  it('loads through window.__ModuleLoader__, requires only seed modules and injects owned CSS once', () => {
    const { loads, requested, requireSeed } = loadBundle()
    expect(loads).toHaveLength(1)
    expect(loads[0]!.id).toBe('dsh-cacheline')

    const exports = loads[0]!.factory(requireSeed)
    expect(typeof exports.apply).toBe('function')
    expect(exports.inject).toEqual(['slots', 'sessions', 'locale', 'sidebarRight', 'sidebarRightTabs'])
    expect(exports.name).toBe('dsh-cacheline')
    expect(Object.prototype.toString.call(exports)).toBe('[object Module]')
    expect(requested.length).toBeGreaterThan(0)
    expect(requested.every((id) => (SEED as readonly string[]).includes(id))).toBe(true)

    // Factory materialization inserts the stylesheet with both ownership attributes (DSH claimStyles).
    const styles = document.querySelectorAll(STYLE_SELECTOR)
    expect(styles).toHaveLength(1)
    const style = styles[0] as HTMLStyleElement
    expect(style.dataset.plugin).toBe('dsh-cacheline')
    expect(style.dataset.pluginCss).toBe('dsh-cacheline/client.css')
    expect(style.textContent).toBe(extractCss(code))

    loads[0]!.factory(requireSeed)
    expect(document.querySelectorAll('style[data-plugin="dsh-cacheline"]')).toHaveLength(1)
  })

  it('apply() ensures the style on mount, removes it on disposal and re-inserts it on re-mount', async () => {
    stubNetwork()
    const { loads, requireSeed } = loadBundle()
    const exports = loads[0]!.factory(requireSeed) as { apply: (ctx: unknown) => void }
    for (const style of document.querySelectorAll(STYLE_SELECTOR)) style.remove()

    const first = createMockContext()
    exports.apply(first.ctx)
    expect(document.querySelectorAll(STYLE_SELECTOR)).toHaveLength(1)
    await first.effects[0]!()
    expect(document.querySelectorAll(STYLE_SELECTOR)).toHaveLength(0)

    const second = createMockContext()
    exports.apply(second.ctx)
    expect(document.querySelectorAll(STYLE_SELECTOR)).toHaveLength(1)
    await second.effects[0]!()
    expect(document.querySelectorAll(STYLE_SELECTOR)).toHaveLength(0)
  })

  it('runs the bundled apply() and renders the bundled StatusPill with scoped classes', async () => {
    stubNetwork()
    const { loads, requireSeed } = loadBundle()
    const exports = loads[0]!.factory(requireSeed) as { apply: (ctx: unknown) => void }
    const harness = createMockContext()
    exports.apply(harness.ctx)
    const dock = harness.slot('conversation.composer.dock')
    expect(dock.registration).toMatchObject({ id: 'cacheline', order: 2 })
    const face = dock.registration.inject!('s1') as CachelineInjectFace
    const translator = createTranslator()
    const Pill = dock.component as unknown as ComponentType<CachelineSlotProps>
    const { container } = render(
      <Pill
        useCacheline={bindHook(face.hooks.cacheline)}
        useClock={bindHook(face.hooks.clock)}
        useUi={bindHook(face.hooks.ui)}
        actions={face.actions}
        t={translator.t}
        sessionId="s1"
      />,
    )
    await act(async () => {
      GlobalEventSource.instances.at(-1)!.emit('snapshot', makeSnapshot({
        revision: 2,
        generatedAtMs: Date.now(),
        sessions: [makeSession({
          evaluation: makeEvaluation({ expiresAtMs: Date.now() + 150_000 }),
          ledger: makeLedger({ turns: 3, observedHitRate: 0.4, netSavingsUsd: 0.25, accountedNetSavingsUsd: 0.25 }),
        })],
      }))
      await flushMicrotasks()
    })
    expect(screen.getByText('40% hit')).toBeTruthy()
    const anchor = container.querySelector<HTMLElement>('[data-composer-stat="cacheline"]')!
    expect(anchor.className).toMatch(/^dshcl_[0-9a-f]{6}_anchor$/)
    fireEvent.click(screen.getByRole('button', { name: /^Open cache panel/ }))
    expect(harness.openTab).toHaveBeenCalledWith('cacheline')
    cleanup()
    await harness.effects[0]!()
    expect(face.hooks.cacheline.getSnapshot().link.status).toBe('disposed')
    expect(translator.missing.size).toBe(0)
    expect(BASE_MS).toBeGreaterThan(0)
  })
})
