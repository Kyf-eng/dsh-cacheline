/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from './jsx.js'
import type { StateDotProps } from '@deepseek-ai/dsh-client-ui-primitives'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DrawerTitleProps } from '../inject.js'
import type { LinkStatus } from '../optimistic.js'
import { findSession, formatPercent, resolveSessionId } from '../selectors.js'
import css from './XRayDrawer.module.css'

export const LINK_DOT: Readonly<Record<LinkStatus, StateDotProps['state']>> = {
  connecting: 'ongoing',
  live: 'done',
  reconnecting: 'warning',
  incompatible: 'error',
  disposed: 'idle',
}

/** Sidebar tab chip: title, live-link dot, and the provider-reported hit rate (never a fake 0%). */
export function DrawerTitle({ useCacheline, useUi, actions, sessionId, t }: DrawerTitleProps) {
  const view = useCacheline((state) => state.view)
  const status = useCacheline((state) => state.link.status)
  const selectedSessionId = useUi((state) => state.selectedSessionId)
  const session = findSession(view, resolveSessionId(view, selectedSessionId, sessionId ?? actions.sessionId))
  const rate = session?.ledger.observedHitRate ?? null
  return (
    <span className={css.title}>
      <span role="img" aria-label={t(`dr.link.${status}`)} data-link={status}>
        <StateDot state={LINK_DOT[status]} size={8} />
      </span>
      <span className={css.tt}>{t('dr.title')}</span>
      <span className={`${css.tt} ${css.tm}`}>
        {rate === null ? t('pill.unreported') : t('pill.hitRate', { rate: formatPercent(rate) })}
      </span>
    </span>
  )
}
