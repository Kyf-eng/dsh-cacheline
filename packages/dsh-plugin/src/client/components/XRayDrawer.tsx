/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from './jsx.js'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { ContributorHealth } from '@dsh-cacheline/core'
import { Button, IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { useFormatter } from '../format.js'
import type { XRayDrawerProps } from '../inject.js'
import type { ActionError, ActionKey } from '../optimistic.js'
import { findContributorSegmentIndex, findSession, liveLastApproval, resolveSessionId } from '../selectors.js'
import type { XRayTabId } from '../ui-store.js'
import { SettingsModal } from './SettingsModal.js'
import { HealthBoardTab } from './tabs/HealthBoardTab.js'
import { KeepaliveLedgerTab } from './tabs/KeepaliveLedgerTab.js'
import { XRayTab } from './tabs/XRayTab.js'
import { Empty, rovingIndex, sessionLabel, useFocusTarget, type FocusRequest, type FocusTarget } from './ui.js'
import css from './XRayDrawer.module.css'

const TABS: readonly XRayTabId[] = ['xray', 'keepalive', 'health']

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

  // The settings dialog belongs to one pane, so two mounted panes never open two dialogs.
  useEffect(() => () => slotActions.closeSettings(ids), [slotActions, ids])

  // Focus moves are one-shot requests consumed by whichever element they target; announcements go
  // to a polite live region that is always mounted so screen readers pick up every change.
  const nonce = useRef(0)
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [drillNotice, setDrillNotice] = useState<{ readonly sessionId: string | null; readonly text: string } | null>(null)
  const requestFocus = useCallback((target: FocusTarget) => setFocusRequest({ nonce: ++nonce.current, target }), [])
  const onFocusDone = useCallback(() => setFocusRequest(null), [])
  // A repeated message (e.g. renewing the same preset) differs by an invisible character, so it is read again.
  const announce = useCallback((text: string) => setAnnouncement((prev) => (prev === text ? `${text}\u200b` : text)), [])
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
      requestFocus('row')
      announce(t('hb.drillShown', { label }))
      return
    }
    const text = session === null
      ? t('hb.drillNoSession', { label })
      : blame === null
        ? t('hb.drillNoComparison', { label })
        : t('hb.drillAbsent', { label })
    setDrillNotice({ sessionId: session?.sessionId ?? null, text })
    requestFocus('notice')
    announce(text)
  }

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = rovingIndex(event.key, index, TABS.length)
    if (next === null) return
    event.preventDefault()
    actions.setTab(TABS[next]!)
    tabRefs.current[next]?.focus()
  }

  const hostInstanceId = view?.hostInstanceId ?? null
  // Scoped to this session and host instance, and only while its rule is still the approved one.
  const lastApproval = session !== null && ui.lastApproval?.sessionId === session.sessionId
    && ui.lastApproval.hostInstanceId === hostInstanceId ? liveLastApproval(ui.lastApproval, view?.policy ?? null) : null
  const approvalNotice = session !== null && ui.approvalNotice?.sessionId === session.sessionId ? ui.approvalNotice.message : null
  const notice = ui.tab === 'xray' && drillNotice !== null && drillNotice.sessionId === (session?.sessionId ?? null) ? drillNotice.text : null

  // Live status: first match wins; a real capture time, never a fabricated "just now".
  let dot = 'off'
  let live: string
  if (link.status === 'incompatible') {
    dot = 'bad'
    live = t('dr.link.incompatible')
  } else if (link.status === 'reconnecting') {
    dot = 'warn'
    live = t('dr.link.reconnecting')
  } else if (view === null) {
    live = t('dr.link.connecting')
  } else if (session?.latestGeneration == null) {
    live = t('why.no-snapshot')
  } else if (session.isGenerating) {
    dot = 'acc'
    live = t('dr.live.gen', { n: session.latestGeneration })
  } else {
    dot = 'ok'
    live = session.lastTurnAtMs === null
      ? t('dr.live.turn', { n: session.latestGeneration, time: '—' })
      : t('dr.live.turn', { n: session.latestGeneration, time: fmt.clockTime(session.lastTurnAtMs) })
  }

  let content
  if (ui.tab === 'health') {
    content = view === null ? (
      <Empty title={t('hb.empty')} />
    ) : (
      <HealthBoardTab
        board={view.healthBoard}
        policy={view.policy}
        sort={ui.healthSort}
        desc={ui.healthSortDesc}
        kind={ui.healthKindFilter}
        hideA={ui.healthHideA}
        actions={actions}
        onDrillIn={drillIn}
        t={t}
        fmt={fmt}
      />
    )
  } else if (view === null || session === null) {
    content = <Empty title={t('dr.empty')} sub={t('dr.emptySub')} />
  } else if (ui.tab === 'xray') {
    content = (
      <XRayTab
        // Per host instance and session: nothing reviewed or pinned in one carries over to another.
        key={`${hostInstanceId}\u0000${session.sessionId}`}
        hostInstanceId={hostInstanceId}
        session={session}
        policy={view.policy}
        selection={ui.selectionBySession[session.sessionId]}
        lastApproval={lastApproval}
        approvalNotice={approvalNotice}
        lastActiveMode={ui.lastActiveMode}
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
        globalLedger={view.globalLedger}
        ledgerScope={ui.ledgerScope}
        pendingKeys={pendingKeys}
        lockMemo={ui.lockMemo[session.sessionId]}
        lastLockPreset={ui.lastLockPreset}
        unsaved={ui.keepaliveDraft !== null || ui.overridesDraft !== null}
        ownerId={ids}
        useClock={useClock}
        announce={announce}
        actions={actions}
        t={t}
        fmt={fmt}
      />
    )
  }

  const tabId = (tab: XRayTabId) => `${ids}-tab-${tab}`
  const panelId = `${ids}-panel`
  const dismiss = (onClick: () => void) => (
    <button type="button" className={css.ibtn} aria-label={t('dr.dismiss')} onClick={onClick}>
      <IconCloseOutlineRegular size={14} aria-hidden="true" />
    </button>
  )

  return (
    <div className={`${css.vars} ${css.drawer}`} data-link={link.status}>
      <div className={css.sr} aria-live="polite" aria-atomic="true" data-announcer="">{announcement}</div>
      <div className={css.hdr}>
        <div className={css.top}>
          <label className={css.pick}>
            <span>{t('dr.session')}</span>
            <select
              value={ui.selectedSessionId !== null && effectiveId === ui.selectedSessionId ? ui.selectedSessionId : ''}
              onChange={(event) => actions.selectSession(event.currentTarget.value || null)}
            >
              <option value="">{t('dr.follow')}</option>
              {view?.sessions.map((entry) => (
                <option key={entry.sessionId} value={entry.sessionId}>{sessionLabel(entry)}</option>
              ))}
            </select>
          </label>
          <div className={css.live}>
            <i className={css.dot} data-s={dot} aria-hidden="true" />
            <span>{live}</span>
          </div>
        </div>
        {link.status === 'incompatible' && (
          <div className={css.ban} data-tone="bad" role="alert">
            <span>{t('dr.incompatible')}</span>
          </div>
        )}
        {link.status === 'reconnecting' && (
          <div className={css.ban} data-tone="warn" role="status">
            <span>{t('dr.reconnecting')}</span>
            <Button variant="ghost" size="sm" onClick={() => actions.reconnect()}>{t('dr.reconnectNow')}</Button>
          </div>
        )}
        {error !== null && (
          // Stays until dismissed or until the same action succeeds (no timed auto-clear, WCAG 2.2.1).
          <div className={css.ban} data-tone="bad" role="alert">
            <span>{t('dr.actionError', { message: error[1].message })}</span>
            {dismiss(() => actions.clearActionError(error[0]))}
          </div>
        )}
        <div role="tablist" aria-label={t('dr.tabs')} className={css.tabs}>
          {TABS.map((tab, index) => {
            const selected = tab === ui.tab
            return (
              <button
                key={tab}
                ref={(element) => {
                  tabRefs.current[index] = element
                }}
                type="button"
                role="tab"
                id={tabId(tab)}
                aria-selected={selected}
                // Only the active tab controls the (single) mounted panel: no dangling aria-controls.
                aria-controls={selected ? panelId : undefined}
                tabIndex={selected ? 0 : -1}
                onClick={() => actions.setTab(tab)}
                onKeyDown={(event) => onTabKey(event, index)}
              >
                {t(`tab.${tab}`)}
              </button>
            )
          })}
        </div>
      </div>
      {/* The only scroller. Keyed by tab, so every tab opens at its top. */}
      <div key={ui.tab} role="tabpanel" id={panelId} aria-labelledby={tabId(ui.tab)} className={css.panel}>
        {notice !== null && (
          <div ref={noticeRef} tabIndex={-1} className={css.ban} role="status" data-drill-notice="">
            <span>{notice}</span>
            {dismiss(() => setDrillNotice(null))}
          </div>
        )}
        {content}
      </div>
      <SettingsModal
        open={ui.settingsOwner === ids}
        onClose={() => actions.closeSettings(ids)}
        policy={view?.policy ?? null}
        policyRevision={view?.policyRevision ?? 0}
        keepaliveDraft={ui.keepaliveDraft}
        overridesDraft={ui.overridesDraft}
        pendingKeys={pendingKeys}
        actions={actions}
        t={t}
      />
    </div>
  )
}
