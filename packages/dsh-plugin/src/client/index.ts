/**
 * Cordis client entry for DSH 0.2.2-rc.5: composer status pill, right-sidebar workbench, and the
 * focus heartbeat lease. This is the only module that touches `ctx`; React components receive
 * observables through `hooks` and plain closures through `actions`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { IconLayersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { createActiveSessionSource } from './active-session.js'
import { DrawerTitle } from './components/DrawerTitle.js'
import { StatusPill } from './components/StatusPill.js'
import { XRayDrawer } from './components/XRayDrawer.js'
import { createFocusLeaseController } from './focus-lease.js'
import { createInjectFactory } from './inject.js'
import { CACHELINE_LOCALE_NS, en, zh } from './locales.js'
import { createCachelineStore } from './store.js'
import { ensureStyles, mountStyles } from './styles.js'
import { createCachelineUiStore } from './ui-store.js'

// Factory materialization: insert the plugin stylesheet as soon as the module evaluates, so DSH's
// `claimStyles` sees it as owned by this plugin.
ensureStyles()

export const name = 'dsh-cacheline'

export const inject = ['slots', 'sessions', 'locale', 'sidebarRight', 'sidebarRightTabs'] as const

/** Sidebar tab definition id; also the dispatch key of the pane body and title slots. */
export const CACHELINE_TAB_ID = 'dsh-cacheline'
/** Sidebar tab kind opened by the status pill. */
export const CACHELINE_TAB_KIND = 'cacheline'

export function apply(ctx: Context): void {
  // Generator effect: every yielded disposer runs in reverse order on unload (LIFO), so slots
  // unmount before the stores they read are disposed.
  ctx.effect(function* () {
    // First in, last out: the stylesheet is removed only after every slot has unmounted.
    yield mountStyles()
    yield ctx.locale.register(CACHELINE_LOCALE_NS, { zh, en })
    const t = ctx.locale.bind(CACHELINE_LOCALE_NS)

    const store = createCachelineStore()
    yield () => store.dispose()
    const uiStore = createCachelineUiStore()
    yield () => uiStore.dispose()

    const activeSession = createActiveSessionSource(ctx.sidebarRight.mounted, ctx.sessions.list)
    const focusLease = createFocusLeaseController({ activeSession })
    yield () => focusLease.dispose()

    // A new DSH connection generation means the host may have restarted: start a new epoch.
    yield ctx.on('connection/reset', () => {
      store.resync('connection-reset')
      focusLease.resync()
    })

    const injectFace = createInjectFactory(store, uiStore, () => ctx.sidebarRight.openTab(CACHELINE_TAB_KIND))
    yield () => injectFace.dispose()

    yield ctx.sidebarRightTabs.register({
      id: CACHELINE_TAB_ID,
      kind: CACHELINE_TAB_KIND,
      priority: 'extension',
      title: () => t('drawer.title'),
      guide: [
        {
          id: 'open',
          order: 60,
          title: () => t('drawer.title'),
          description: () => t('drawer.guideDescription'),
          icon: IconLayersOutlineRegular,
        },
      ],
    })

    yield ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
      name: 'conversation.composer.dock',
      id: 'cacheline',
      order: 2,
      locale: CACHELINE_LOCALE_NS,
      inject: injectFace,
    }, StatusPill))

    yield ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: CACHELINE_TAB_ID,
      locale: CACHELINE_LOCALE_NS,
      inject: injectFace,
    }, XRayDrawer))

    yield ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: CACHELINE_TAB_ID,
      locale: CACHELINE_LOCALE_NS,
      inject: injectFace,
    }, DrawerTitle))
  }, 'dsh-cacheline: client')
}
