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
import { scopeCssModule, scopeHash, splitSelectorList, walkCss } from '../scripts/css-scope.mjs'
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
const STYLE_SELECTOR = 'style[data-plugin="@kyf-eng/dsh-cacheline"][data-plugin-css="@kyf-eng/dsh-cacheline/client.css"]'

/** Theme tokens verified in the installed DSH 0.2.2-rc.5 theme CSS (spec §0 / §2). */
const VERIFIED_TOKENS = new Set([
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-module-platform',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-interactive-bg-active',
  '--dsw-alias-border-l2',
  '--dsw-alias-border-l3',
  '--dsw-alias-border-l4',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-state-business-primary',
  '--dsw-alias-state-business-tertiary',
  '--dsw-alias-state-warn-label',
  '--dsw-alias-state-warn-tertiary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-success-tertiary',
  '--dsw-font-xs-13',
  '--dsw-font-family',
  '--ds-font-family-code',
  '--dsw-radius-md',
  '--dsw-radius-sm',
  '--dsw-focus-ring-width',
  '--dsw-focus-ring-color',
  // The rc.5 tooltip's own label color (dark tooltip in both themes).
  '--dsw-alias-tooltip-label',
  // DSH composer font scale, and the rc.5 outline button's inset-hairline color.
  '--dsh-content-font-size-secondary',
  '--dsh-content-font-delta-secondary',
  '--dsh-button-outline-color',
])

/** The text of every `@container` block (prelude and body). */
function containerBlocks(css: string): { prelude: string; body: string }[] {
  const blocks: { prelude: string; body: string }[] = []
  for (const match of css.matchAll(/@container[^{]*\{/g)) {
    let depth = 1
    let i = match.index! + match[0].length
    while (depth > 0 && i < css.length) {
      if (css[i] === '{') depth++
      else if (css[i] === '}') depth--
      i++
    }
    blocks.push({ prelude: match[0].slice(0, -1).trim(), body: css.slice(match.index! + match[0].length, i - 1) })
  }
  return blocks
}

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
    expect(code.startsWith('window.__ModuleLoader__.load({id:"@kyf-eng/dsh-cacheline",factory:function(require){\n')).toBe(true)
    // charset: utf8 keeps Chinese copy raw instead of \u escapes.
    expect(code).toContain('前缀一致')
    expect(code).toContain('已核算小计')
  })

  it('stays under the v2 soft cap (early warning; the 160 KB gate is unchanged)', () => {
    const report = checkClientBundle(code)
    expect(BUNDLE_BUDGET_BYTES).toBe(160_000)
    expect(report.bytes).toBeLessThanOrEqual(156_000)
  })

  it('uses only verified DSH rc.5 tokens and the font shorthand correctly', () => {
    const css = extractCss(code)
    const tokens = [...new Set(css.match(/--(?:dsw|dsh|ds)-[\w-]+/g) ?? [])]
    expect(tokens.length).toBeGreaterThan(15)
    expect(tokens.filter((token) => !VERIFIED_TOKENS.has(token))).toEqual([])
    expect(css).not.toMatch(/--dsw-alias-fill-l[12]|--dsw-alias-state-error-tertiary/)
    // `--dsw-font-xs-13` is a `font` shorthand: never a font-size value or a calc() operand.
    expect(css).not.toContain('font-size:var(--dsw-font-xs-13')
    expect(css).not.toContain('calc(var(--dsw-font-xs-13')
    expect(css).toContain('font:var(--dsw-font-xs-13, 13px/20px var(--dsw-font-family))')
  })

  it('has exactly one @container dshcl (min-width: 620px) block whose selectors are all scoped', () => {
    const css = extractCss(code)
    const blocks = containerBlocks(css)
    expect(blocks.map((block) => block.prelude.replace(/\s+/g, ' '))).toEqual(['@container dshcl (min-width: 620px)'])
    expect(css).toMatch(/container:dshcl ?\/ ?inline-size/)
    const selectors: string[] = []
    walkCss(blocks[0]!.body, { selector: (prelude: string) => (selectors.push(...splitSelectorList(prelude)), prelude) })
    expect(selectors.length).toBeGreaterThan(20)
    for (const selector of selectors) expect(selector).toMatch(/\.dshcl_[0-9a-f]{6}_/)
    expect(checkCss(blocks[0]!.body).failures).toEqual([])
  })

  it('ships the pinned-header scroll shell and the zero-specificity resets intact after minification', () => {
    const css = extractCss(code)
    expect(css).toMatch(/_drawer\{container:dshcl ?\/ ?inline-size;[^}]*flex-direction:column;[^}]*height:100%;[^}]*min-height:0\}/)
    expect(css).toMatch(/_panel\{[^}]*align-content:start;[^}]*overflow:hidden auto;[^}]*scrollbar-gutter:stable\}/)
    expect(css).toMatch(/_vars :where\(p,ul,dl,dd,h3\)\{margin:0\}/)
    expect(css).not.toMatch(/_vars (:is\()?(p|ul|dl|dd|h3)\b/)
    // XRayBar's rules are emitted before the drawer's, so its legend needs the second class to win.
    expect(css).toMatch(/\.dshcl_[0-9a-f]{6}_strip \.dshcl_[0-9a-f]{6}_legend\{margin-top:12px\}/)
  })

  it('carries no core barrel code and none of the retired rc.5 primitives', () => {
    expect(code).not.toContain('Deployment persona prefix')
    for (const name of ['SegmentedControl', 'SegmentedTabs', 'DisclosureRow']) expect(code).not.toContain(name)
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
    // The focus ring falls back to the accent (not the near-black/white brand colour), and the drawer
    // aliases every theme colour through `--cl-*`.
    expect(css).toMatch(/var\(--dsw-focus-ring-color, ?var\(--dsw-alias-state-business-primary\)\)/)
    expect(css).not.toMatch(/--dsw-alias-(chart|brand)-/)
    expect(css).toMatch(/--cl-acc:var\(--dsw-alias-state-business-primary\)/)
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
    expect(checkClientBundle('window.__ModuleLoader__.load({id:"@kyf-eng/dsh-cacheline",factory:function(require){\nrequire(x)\n}});').failures.join('\n'))
      .toMatch(/non-literal require/)
  })

  it('rejects unscoped selectors inside @container and @media, and hex colours inside color-mix()', () => {
    expect(checkCss('@container dshcl (min-width:620px){.dshcl_abcdef_x{gap:1px}.a{gap:2px}}').failures.join('\n'))
      .toMatch(/unscoped class selector\(s\) \.a/)
    expect(checkCss('@container dshcl (min-width:620px){div{gap:2px}}').failures.join('\n')).toMatch(/does not target a dshcl_ class/)
    expect(checkCss('@media (prefers-reduced-motion:no-preference){.b{transition:none}}').failures.join('\n')).toMatch(/unscoped class/)
    expect(checkCss('@media (hover:hover){:root{--x:1}}').failures.join('\n')).toMatch(/:root|does not target/)
    expect(checkCss('.dshcl_abcdef_x{color:color-mix(in srgb,#ff0000 50%,var(--dsw-alias-label-primary))}').failures.join('\n')).toMatch(/hex/)
    expect(checkCss('@container dshcl (min-width:620px){.dshcl_abcdef_x{gap:2px}}').failures).toEqual([])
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
    expect(loads[0]!.id).toBe('@kyf-eng/dsh-cacheline')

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
    expect(style.dataset.plugin).toBe('@kyf-eng/dsh-cacheline')
    expect(style.dataset.pluginCss).toBe('@kyf-eng/dsh-cacheline/client.css')
    expect(style.textContent).toBe(extractCss(code))

    loads[0]!.factory(requireSeed)
    expect(document.querySelectorAll('style[data-plugin="@kyf-eng/dsh-cacheline"]')).toHaveLength(1)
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
