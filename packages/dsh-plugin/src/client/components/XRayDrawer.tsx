import { useCallback, useId, useMemo, useRef, useState } from 'react'
import type { ContributorHealth } from '@dsh-cacheline/core'
import { Button, IconCloseOutlineRegular, SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionCachelineView } from '../../shared/protocol.js'
import { useFormatter } from '../format.js'
import type { XRayDrawerProps } from '../inject.js'
import type { ActionError, ActionKey } from '../optimistic.js'
import { findContributorSegmentIndex, findSession, resolveSessionId } from '../selectors.js'
import type { XRayTabId } from '../ui-store.js'
import { HealthBoardTab } from './tabs/HealthBoardTab.js'
import { KeepaliveLedgerTab } from './tabs/KeepaliveLedgerTab.js'
import { useFocusTarget, XRayTab, type XRayFocusRequest, type XRayFocusTarget } from './tabs/XRayTab.js'
import css from './XRayDrawer.module.css'

const TABS: readonly XRayTabId[] = ['xray', 'keepalive', 'health']
const TAB_LABEL_KEYS: Readonly<Record<XRayTabId, string>> = {
  xray: 'tab.xray',
  keepalive: 'tab.keepalive',
  health: 'tab.health',
}

function sessionLabel(session: SessionCachelineView): string {
  const route = session.model ?? session.provider
  const id = session.sessionId.length > 10 ? `${session.sessionId.slice(0, 8)}…` : session.sessionId
  return route ? `${route} · ${id}` : id
}

function latestError(errors: Readonly<Record<ActionKey, ActionError>>): [ActionKey, ActionError] | null {
  let latest: [ActionKey, ActionError] | null = null
  for (const entry of Object.entries(errors)) {
    if (latest === null || entry[1].atMs >= latest[1].atMs) latest = entry
  }
  return latest
}

export function XRayDrawer({ useCacheline, useClock, useUi, actions: slotActions, sessionId, t }: XRayDrawerProps) {
  const view = useCacheline((state) => state.view)
  const link = useCacheline((state) => state.link)
  const pending = useCacheline((state) => state.pending)
  const actionErrors = useCacheline((state) => state.actionErrors)
  const ui = useUi((state) => state)
  const fmt = useFormatter(t)
  const ids = useId()

  const effectiveId = resolveSessionId(view, ui.selectedSessionId, sessionId ?? slotActions.sessionId)
  const session = findSession(view, effectiveId)
  const actions = effectiveId === null ? slotActions : slotActions.forSession(effectiveId)
  const pendingKeys = useMemo(() => new Set(pending.map((entry) => entry.key)), [pending])
  const error = useMemo(() => latestError(actionErrors), [actionErrors])

  // Focus moves are one-shot requests consumed by whichever element they target; announcements go
  // to a polite live region that is always mounted so screen readers pick up every change.
  const nonce = useRef(0)
  const [focusRequest, setFocusRequest] = useState<XRayFocusRequest | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [drillNotice, setDrillNotice] = useState<{ readonly sessionId: string | null; readonly text: string } | null>(null)
  const requestFocus = useCallback((target: XRayFocusTarget) => setFocusRequest({ nonce: ++nonce.current, target }), [])
  const onFocusDone = useCallback(() => setFocusRequest(null), [])
  const announce = useCallback((text: string) => setAnnouncement(text), [])
  const noticeRef = useFocusTarget<HTMLDivElement>('notice', focusRequest, onFocusDone)

  const drillIn = (entry: ContributorHealth): void => {
    actions.setTab('xray')
    const { label } = entry.attribution
    const blame = session?.latestBlame ?? null
    // Same contributor identity as the health row (kind, plugin, section, source kind, label).
    const index = findContributorSegmentIndex(blame, entry.attribution)
    if (blame !== null && index !== null) {
      setDrillNotice(null)
      actions.setPinned(blame.generation, index)
      requestFocus('pinned')
      announce(t('health.drillShown', { label }))
      return
    }
    const text = session === null
      ? t('health.drillNoSession', { label })
      : blame === null
        ? t('health.drillNoComparison', { label })
        : t('health.drillAbsent', { label })
    setDrillNotice({ sessionId: session?.sessionId ?? null, text })
    requestFocus('notice')
    announce(text)
  }

  const hostInstanceId = view?.hostInstanceId ?? null
  const lastApproval = session !== null && ui.lastApproval?.sessionId === session.sessionId
    && ui.lastApproval.hostInstanceId === hostInstanceId ? ui.lastApproval : null
  const approvalNotice = session !== null && ui.approvalNotice?.sessionId === session.sessionId ? ui.approvalNotice.message : null
  const notice = ui.tab === 'xray' && drillNotice !== null && drillNotice.sessionId === (session?.sessionId ?? null) ? drillNotice.text : null

  let content
  if (ui.tab === 'health') {
    content = view === null ? (
      <p className={css.empty}>{t('health.empty')}</p>
    ) : (
      <HealthBoardTab
        board={view.healthBoard}
        sort={ui.healthSort}
        kind={ui.healthKindFilter}
        hideA={ui.healthHideA}
        actions={actions}
        onDrillIn={drillIn}
        t={t}
        fmt={fmt}
      />
    )
  } else if (view === null || session === null) {
    content = <p className={css.empty}>{t('drawer.emptySession')}</p>
  } else if (ui.tab === 'xray') {
    content = (
      <XRayTab
        session={session}
        policy={view.policy}
        selection={ui.selectionBySession[session.sessionId]}
        lastApproval={lastApproval}
        approvalNotice={approvalNotice}
        pendingKeys={pendingKeys}
        focusRequest={focusRequest}
        requestFocus={requestFocus}
        onFocusDone={onFocusDone}
        announce={announce}
        actions={actions}
        t={t}
        fmt={fmt}
      />
    )
  } else {
    content = (
      <KeepaliveLedgerTab
        session={session}
        policy={view.policy}
        policyRevision={view.policyRevision}
        globalLedger={view.globalLedger}
        ledgerScope={ui.ledgerScope}
        pendingKeys={pendingKeys}
        settingsOpen={ui.settingsOpen}
        keepaliveDraft={ui.keepaliveDraft}
        overridesDraft={ui.overridesDraft}
        useClock={useClock}
        actions={actions}
        t={t}
        fmt={fmt}
      />
    )
  }

  const tabId = (tab: XRayTabId) => `${ids}-tab-${tab}`
  const panelId = `${ids}-panel`

  return (
    <div className={css.drawer} data-link={link.status}>
      <div className={css.srOnly} aria-live="polite" aria-atomic="true" data-announcer="">{announcement}</div>
      {link.status === 'reconnecting' && (
        <div className={css.banner} data-tone="warning" role="status">
          <span className={css.bannerText}>{t('drawer.reconnecting')}</span>
          <Button variant="ghost" size="sm" onClick={() => actions.reconnect()}>{t('drawer.reconnectNow')}</Button>
        </div>
      )}
      {link.status === 'incompatible' && (
        <div className={css.banner} data-tone="danger" role="alert">
          <span className={css.bannerText}>{t('drawer.incompatible')}</span>
        </div>
      )}
      {error !== null && (
        // Stays until dismissed or until the same action succeeds (no timed auto-clear, WCAG 2.2.1).
        <div className={css.banner} data-tone="danger" role="alert">
          <span className={css.bannerText}>{t('drawer.actionError', { message: error[1].message })}</span>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('drawer.dismiss')}
            onClick={() => actions.clearActionError(error[0])}
          >
            <IconCloseOutlineRegular size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {view !== null && view.sessions.length > 1 && (
        <div className={css.field}>
          <label htmlFor={`${ids}-session`}>{t('drawer.sessionSwitcher')}</label>
          <select
            id={`${ids}-session`}
            className={css.select}
            value={ui.selectedSessionId !== null && effectiveId === ui.selectedSessionId ? ui.selectedSessionId : ''}
            onChange={(event) => actions.selectSession(event.currentTarget.value || null)}
          >
            <option value="">{t('drawer.sessionFocused')}</option>
            {view.sessions.map((entry) => (
              <option key={entry.sessionId} value={entry.sessionId}>{sessionLabel(entry)}</option>
            ))}
          </select>
        </div>
      )}
      <SegmentedTabs
        items={TABS.map((tab) => ({
          id: tabId(tab),
          value: tab,
          label: t(TAB_LABEL_KEYS[tab]),
          // Only the active tab controls the (single) mounted panel: no dangling aria-controls.
          ...(tab === ui.tab ? { panelId } : {}),
        }))}
        value={ui.tab}
        onChange={(tab) => actions.setTab(tab)}
        label={t('drawer.tabsLabel')}
        size="sm"
        className={css.segmented}
      />
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(ui.tab)} className={css.panelBody}>
        {notice !== null && (
          <div ref={noticeRef} tabIndex={-1} className={css.banner} role="status" data-drill-notice="">
            <span className={css.bannerText}>{notice}</span>
            <button type="button" className={css.iconButton} aria-label={t('drawer.dismiss')} onClick={() => setDrillNotice(null)}>
              <IconCloseOutlineRegular size={14} aria-hidden="true" />
            </button>
          </div>
        )}
        {content}
      </div>
    </div>
  )
}
