/**
 * Plugin stylesheet ownership. `scripts/build-client.mjs` hoists the scoped CSS into one
 * factory-local `var __dshclCss`; outside the bundle (tests, source builds) it is undefined and
 * these helpers are no-ops. The `<style>` carries both `data-plugin` and `data-plugin-css`, which
 * DSH 0.2.2-rc.5 `claimStyles` / `removeOwnedStyles` use to track plugin-owned styles.
 */
declare const __dshclCss: string | undefined

export const STYLE_PLUGIN_ID = '@kyf-eng/dsh-cacheline'
export const STYLE_CSS_ID = '@kyf-eng/dsh-cacheline/client.css'
const STYLE_SELECTOR = `style[data-plugin="${STYLE_PLUGIN_ID}"][data-plugin-css="${STYLE_CSS_ID}"]`

function bundledCss(): string {
  return typeof __dshclCss === 'string' ? __dshclCss : ''
}

/** Inserts (or refreshes) the plugin `<style>` once; idempotent. */
export function ensureStyles(doc: Document | undefined = globalThis.document): HTMLStyleElement | null {
  const css = bundledCss()
  if (!css || !doc) return null
  let tag = doc.querySelector<HTMLStyleElement>(STYLE_SELECTOR)
  if (!tag) {
    tag = doc.createElement('style')
    tag.dataset.plugin = STYLE_PLUGIN_ID
    tag.dataset.pluginCss = STYLE_CSS_ID
    ;(doc.head ?? doc.documentElement).appendChild(tag)
  }
  if (tag.textContent !== css) tag.textContent = css
  return tag
}

export function removeStyles(doc: Document | undefined = globalThis.document): void {
  if (!doc) return
  for (const tag of doc.querySelectorAll(STYLE_SELECTOR)) tag.remove()
}

let mounts = 0

/**
 * Ensures the stylesheet for one `apply()` mount and returns its disposer. The last disposer to run
 * removes the `<style>`, so nothing leaks even outside DSH's `ClientModuleLoader`, and a re-mount
 * re-inserts it.
 */
export function mountStyles(doc: Document | undefined = globalThis.document): () => void {
  mounts++
  ensureStyles(doc)
  let active = true
  return () => {
    if (!active) return
    active = false
    mounts = Math.max(0, mounts - 1)
    if (mounts === 0) removeStyles(doc)
  }
}
