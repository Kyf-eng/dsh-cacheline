/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from '../jsx.js'
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { LedgerSummary, LedgerUsageTotals } from '@dsh-cacheline/core'
import { Button, IconSlidersTwoOutlineRegular, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook, Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { CachelinePolicyView, SessionCachelineView } from '../../../shared/protocol.js'
import type { Formatter } from '../../format.js'
import type { CachelineSessionActions, LedgerResetTarget } from '../../inject.js'
import {
  clamp01,
  deriveLockView,
  deriveTtlView,
  expiringThresholdMs,
  isSessionLocked,
  LOCK_PRESET_KEYS,
  LOCK_PRESETS,
  type LockPreset,
} from '../../selectors.js'
import type { LedgerScope, LockMemo } from '../../ui-store.js'
import { Countdown } from '../Countdown.js'
import { busyIcon, infoTip, Seg, sessionLabel } from '../ui.js'
import css from '../XRayDrawer.module.css'

export interface KeepaliveLedgerTabProps {
  readonly session: SessionCachelineView
  readonly policy: CachelinePolicyView
  readonly globalLedger: LedgerSummary
  readonly ledgerScope: LedgerScope
  readonly pendingKeys: ReadonlySet<string>
  readonly lockMemo: LockMemo | undefined
  readonly lastLockPreset: LockPreset
  /** Settings drafts exist (shown on the footer's Settings button). */
  readonly unsaved: boolean
  /** Pane id that opens (and owns) the settings dialog. */
  readonly ownerId: string
  readonly useClock: SnapshotSelectorHook<number>
  readonly announce: (text: string) => void
  readonly actions: CachelineSessionActions
  readonly t: Translate
  readonly fmt: Formatter
}

type Props = KeepaliveLedgerTabProps

/**
 * Only the value, the bar and the expiry note subscribe to the 1 s tick. Expiry visibility (`state`)
 * and renewal (`keeping`) are independent: a provider-managed cache can still be kept warm by the lock.
 */
function TtlCard({ session, policy, useClock, t, fmt }: Pick<Props, 'session' | 'policy' | 'useClock' | 't' | 'fmt'>) {
  const view = deriveTtlView(session, policy)
  const { state, ttlMs, keeping, blocked } = view
  const threshold = expiringThresholdMs(ttlMs, policy.keepaliveConfig.keepaliveLeadMs)
  // "No request yet" is the drawer's live status; the card does not repeat it.
  const why = blocked === null || blocked === 'no-snapshot' ? '' : t(`why.${blocked}`)
  const note = (expired: boolean) => {
    // Only a kept-warm cache that still won't renew is a warning; an unknown TTL first needs one.
    const warn = !expired && state !== 'unknown' && keeping && blocked !== null
    // Not kept warm: the tag says so and this line is only the reason (an opaque cache has its info tip).
    const text = expired ? t('ka.h.expired')
      : state === 'unknown' ? t('ka.h.unknown')
        : warn ? t('ka.h.blocked', { reason: why })
          : keeping ? t(state === 'opaque' ? 'ka.h.opaqueOn' : 'ka.h.auto')
            : state === 'opaque' && blocked === 'auto-disabled' ? '' : why
    return text ? <span className={warn ? css.warn : undefined}>{text}</span> : null
  }
  const facts = [
    session.lastTurnAtMs !== null && t('ka.last', { time: fmt.clockTime(session.lastTurnAtMs) }),
    ttlMs !== null && view.source !== null && t('ka.src', { ttl: fmt.duration(ttlMs), source: t(`ka.src.${view.source}`) }),
  ].filter(Boolean).join(' · ')
  const timed = (render: (remainingMs: number) => ReactNode) =>
    <Countdown useClock={useClock} targetMs={view.expiresAtMs}>{(remainingMs) => render(remainingMs ?? 0)}</Countdown>
  return (
    <section className={`${css.card} ${css.ttl}`} aria-label={t('ka.ttl')}>
      <div className={css.lab}>
        {t('ka.ttl')}
        {state === 'opaque' && !keeping && infoTip(t, t('pill.opaque'), t('ka.h.opaque'))}
        <Tag tone={keeping ? 'info' : 'quiet'}>{t(keeping ? 'ka.on' : 'ka.off')}</Tag>
      </div>
      {state === 'timed' ? timed((remainingMs) => (remainingMs > 0
        ? <span className={`${css.val} ${css.num}`} role="timer">{fmt.countdown(remainingMs)}</span>
        : <span className={css.val} data-text="">{t('ka.expired')}</span>))
        : state === 'none'
          ? <span className={`${css.val} ${css.num}`} data-empty="">—</span>
          : <span className={css.val} data-text="">{t(state === 'opaque' ? 'pill.opaque' : 'pill.unknownTtl')}</span>}
      {state === 'timed' && ttlMs !== null && ttlMs > 0 ? timed((remainingMs) => (
        <div className={css.bar} data-tone={remainingMs <= threshold ? 'warn' : undefined}>
          <i style={{ width: `${clamp01(remainingMs / ttlMs) * 100}%` }} />
        </div>
      )) : <div className={css.bar} />}
      <p className={css.note}>
        {state === 'timed' ? timed((remainingMs) => note(remainingMs <= 0)) : note(false)}
        {facts && <span className={css.meta}>{facts}</span>}
      </p>
    </section>
  )
}

/**
 * One click on a duration turns the lock on, or re-arms it from now; the switch turns it off (or back
 * on with the last preset). Host gates (spend cap, expiry, concurrency, circuit) stay authoritative.
 */
function LockSection({ session, lockMemo, lastLockPreset, pendingKeys, useClock, announce, actions, t, fmt }: Pick<Props,
  'session' | 'lockMemo' | 'lastLockPreset' | 'pendingKeys' | 'useClock' | 'announce' | 'actions' | 't' | 'fmt'>) {
  const ids = useId()
  const selectLocked = useCallback((nowMs: number) => isSessionLocked(session, nowMs), [session])
  const locked = useClock(selectLocked)
  const view = deriveLockView(session, lockMemo, locked)
  const label = (preset: LockPreset): string => (preset === 'inf' ? t('ka.inf') : fmt.duration(LOCK_PRESETS[preset]!))
  const title = t('ka.lock')
  let status
  if (!locked) status = t('ka.ls.expired')
  else if (view.expiresAtMs === null) status = t('ka.ls.inf')
  else {
    status = (
      <Countdown useClock={useClock} targetMs={view.expiresAtMs}>
        {(remainingMs) => <span role="timer">{t('ka.ls.on', { time: fmt.countdown(remainingMs ?? 0) })}</span>}
      </Countdown>
    )
  }
  return (
    <section className={css.sec} aria-labelledby={`${ids}-lock`}>
      <div className={css.head}>
        {/* The visible heading is the switch's label; DSH `Switch` renders `label` as its name only. */}
        <h3 id={`${ids}-lock`}>{title}</h3>
        {infoTip(t, title, t('ka.lockHint'))}
        <Switch
          label={title}
          checked={locked}
          onChange={(on) => void (on ? actions.setLockPreset(lastLockPreset) : actions.setOvertimeLock(false))}
        />
      </div>
      <Seg
        label={t('ka.dur')}
        layout="grid2"
        value={view.preset}
        busy={pendingKeys.has(`set-overtime-lock:${session.sessionId}`)}
        options={LOCK_PRESET_KEYS.map((value) => ({ value, label: label(value) }))}
        // Announced only once the host has (re)armed the lock.
        onSelect={(preset) => void actions.setLockPreset(preset).then((result) => {
          if (result.ok) announce(t('ka.renewed', { duration: label(preset) }))
        })}
      />
      {/* Off is the switch's own state; the line only appears with something to add. */}
      {(locked || view.expired) && (
        <p className={css.status}>
          <i className={css.dot} data-s={!locked ? 'off' : view.blockedReason === null ? 'acc' : 'warn'} aria-hidden="true" />
          {status}
          {view.blockedReason !== null && (
            <span className={css.warn}>{t('ka.ls.blocked', { reason: t(`why.${view.blockedReason}`) })}</span>
          )}
        </p>
      )}
    </section>
  )
}

function ProbeSection({ session, policy, pendingKeys, actions, t, fmt }: Pick<Props, 'session' | 'policy' | 'pendingKeys' | 'actions' | 't' | 'fmt'>) {
  const ids = useId()
  const { manualProbe: probe, evaluation, sessionId } = session
  const max = policy.keepaliveConfig.maxConsecutiveKeepalives
  const probing = pendingKeys.has(`trigger-keepalive:${sessionId}`)
  const resetting = pendingKeys.has(`reset-circuit:${sessionId}`)
  const status = evaluation.circuitStatus
  const cost = probe.economics?.nextProbeCostUsd ?? null
  const reasonId = `${ids}-why`
  return (
    <section className={css.sec} aria-labelledby={`${ids}-probe`}>
      <h3 id={`${ids}-probe`}>{t('ka.probe')}</h3>
      <div className={css.tbl}>
        <div className={css.line}>
          <div>
            <span className={css.pips} aria-hidden="true">
              {Array.from({ length: Math.min(max, 12) }, (_, i) => <i key={i} data-on={i < evaluation.consecutiveCount ? '' : undefined} />)}
            </span>
            <span>{t('ka.count', { count: fmt.integer(evaluation.consecutiveCount), max: fmt.integer(max) })}</span>
            {!probe.eligible && probe.reason !== 'allowed' ? (
              // "No request yet" is an empty state, not a warning.
              <span id={reasonId} className={probe.reason === 'no-snapshot' ? css.meta : css.warn}>{t(`why.${probe.reason}`)}</span>
            ) : cost !== null && <span className={css.meta}>{t('ka.cost', { amount: fmt.usd(cost) })}</span>}
          </div>
          <Button
            variant="primary"
            size="sm"
            icon={busyIcon(probing)}
            aria-busy={probing || undefined}
            aria-describedby={probe.eligible ? undefined : reasonId}
            disabled={probing || !probe.eligible}
            onClick={() => void actions.triggerKeepalive()}
          >
            {t('ka.now')}
          </Button>
        </div>
        <div className={css.line}>
          <div>
            {t('ka.circuit')}
            {infoTip(t, t('ka.circuit'), t('ka.circuitHint'))}
          </div>
          <div>
            <Tag tone={status === 'closed' ? 'success' : 'warning'}>{t(`ka.circuit.${status}`)}</Tag>
            {status !== 'closed' && (
              <Button
                variant="ghost"
                size="sm"
                icon={busyIcon(resetting)}
                aria-busy={resetting || undefined}
                disabled={resetting}
                onClick={() => void actions.resetCircuit()}
              >
                {t('ka.reset')}
              </Button>
            )}
          </div>
        </div>
      </div>
      {/* One quiet line: the label when there is a log, or the empty state in its place. */}
      <p className={css.meta}>{t(session.recentProbes.length === 0 ? 'ka.noLog' : 'ka.log')}</p>
      {session.recentProbes.length > 0 && (
        <ul aria-label={t('ka.log')}>
          {session.recentProbes.slice(0, 6).map((probe, index) => {
            const text = probe.status === 'success'
              ? (probe.cacheReadTokens === null ? t('ka.readNone') : t('ka.read', { tokens: fmt.tokens(probe.cacheReadTokens) }))
              : probe.status === 'error' ? t('ka.failed', { error: probe.error ?? '' }) : t('ka.aborted')
            return (
              <li key={`${probe.atMs}:${index}`} className={css.lrow}>
                <span className={css.num}>{fmt.clockTime(probe.atMs)}</span>
                <Tag tone="quiet">{t(probe.trigger === 'auto' ? 'ka.auto' : 'ka.manual')}</Tag>
                <span className={probe.status === 'error' ? css.warn : undefined} title={text}>{text}</span>
                <span className={`${css.num} ${css.r}`}>
                  {probe.costUsd !== null ? fmt.usd(probe.costUsd) : probe.status === 'success' ? t('ka.unpriced') : '—'}
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function usageCell(value: number | null, t: Translate, fmt: Formatter) {
  return value === null
    ? <td data-na="">{t('pill.unreported')}</td>
    : <td title={fmt.integer(value)}>{fmt.tokens(value)}</td>
}

function UsageRow({ label, usage, t, fmt }: { readonly label: string; readonly usage: LedgerUsageTotals; readonly t: Translate; readonly fmt: Formatter }) {
  return (
    <tr>
      <th scope="row">{label}</th>
      {usageCell(usage.inputTokens, t, fmt)}
      {usageCell(usage.outputTokens, t, fmt)}
      {usageCell(usage.cacheReadTokens, t, fmt)}
      {usageCell(usage.cacheWriteTokens, t, fmt)}
    </tr>
  )
}

/** Net savings only when every turn and renewal was reported and priced; otherwise a labelled subtotal. */
function LedgerSection({ ledger, ledgerScope, actions, t, fmt }: Pick<Props, 'ledgerScope' | 'actions' | 't' | 'fmt'> & { readonly ledger: LedgerSummary }) {
  const ids = useId()
  const net = ledger.netSavingsUsd
  const head = t(net === null ? 'led.netPartial' : 'led.net')
  // Signed contributions to net savings: a cache write cheaper than input (or a read dearer than it)
  // flips the sign, and sign, tone and bar all follow the value.
  const parts = [
    ['led.cr', ledger.readDiscountUsd],
    ['led.cw', -ledger.writePremiumUsd],
    ['led.keep', -ledger.keepaliveSpendUsd],
  ] as const
  const max = Math.max(...parts.map(([, value]) => Math.abs(value)))
  const gaps = ([
    ['led.unreported', ledger.unreportedTurns],
    ['led.unreportedWrites', ledger.unreportedWriteTurns],
    ['led.unpriced', ledger.unpricedTurns],
    ['led.unpricedProbes', ledger.unpricedProbes],
  ] as const).filter(([, count]) => count > 0).map(([key, count]) => fmt.plural(key, count, { count: fmt.integer(count) }))
  return (
    <section className={css.sec} aria-labelledby={`${ids}-led`}>
      <div className={css.head}>
        <h3 id={`${ids}-led`}>{t('led.title')}</h3>
        <Seg
          size="sm"
          label={t('led.scope')}
          value={ledgerScope}
          options={(['session', 'global'] as const).map((value) => ({ value, label: t(`led.scope.${value}`) }))}
          onSelect={actions.setLedgerScope}
        />
      </div>
      <div className={`${css.card} ${css.ledger}`}>
        <div>
          <div className={css.lab}>
            {head}
            {infoTip(t, head, t('led.netFoot'))}
          </div>
          <span className={`${css.val} ${css.num}`} data-partial={net === null ? '' : undefined}>
            {fmt.usd(net ?? ledger.accountedNetSavingsUsd)}
          </span>
          {net === null && gaps.length > 0 && (
            <div className={css.partial} role="note">
              <p>{t('led.partial')}</p>
              <ul className={css.list}>{gaps.map((text) => <li key={text}>{text}</li>)}</ul>
            </div>
          )}
        </div>
        <div>
          {parts.map(([key, value]) => (
            <div key={key} className={css.ledRow}>
              <span>{t(key)}</span>
              <div className={css.bar} data-tone={value < 0 ? 'warn' : undefined}>
                <i style={{ width: `${max > 0 && value !== 0 ? Math.max(2, (Math.abs(value) / max) * 100) : 0}%` }} />
              </div>
              <span className={`${css.num} ${css.r}${value < 0 ? ` ${css.warn}` : ''}`}>{fmt.signedUsd(value)}</span>
            </div>
          ))}
        </div>
      </div>
      <div className={css.scroll} role="region" aria-labelledby={`${ids}-use`} tabIndex={0}>
        <table className={css.usage}>
          <caption id={`${ids}-use`}>{t('led.usage')}</caption>
          <thead>
            <tr>
              <td />
              <th scope="col">{t('led.in')}</th>
              <th scope="col">{t('led.out')}</th>
              <th scope="col">{t('led.cr')}</th>
              <th scope="col">{t('led.cw')}</th>
            </tr>
          </thead>
          <tbody>
            <UsageRow label={t('led.turns', { count: fmt.integer(ledger.turns) })} usage={ledger.turnUsage} t={t} fmt={fmt} />
            <UsageRow label={t('led.probes', { count: fmt.integer(ledger.probes) })} usage={ledger.probeUsage} t={t} fmt={fmt} />
          </tbody>
        </table>
      </div>
    </section>
  )
}

/**
 * Settings entry and the inline two-step ledger reset. The reset target is captured when the
 * confirmation opens; a scope change cancels it, and the parent keys this per session.
 */
function Footer({ session, ledgerScope, unsaved, ownerId, actions, t }: Pick<Props, 'session' | 'ledgerScope' | 'unsaved' | 'ownerId' | 'actions' | 't'>) {
  const warnId = useId()
  const [target, setTarget] = useState<LedgerResetTarget | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const returnFocus = useRef(false)
  useEffect(() => setTarget(null), [ledgerScope])
  useEffect(() => {
    const focus = (selector: string) => rootRef.current?.querySelector<HTMLElement>(selector)?.focus()
    if (target !== null) focus('[data-clear-cancel]')
    else if (returnFocus.current) focus('[data-clear]')
    returnFocus.current = false
  }, [target])
  const close = (): void => {
    returnFocus.current = true
    setTarget(null)
  }
  return (
    <div ref={rootRef} className={css.bottom}>
      <div>
        <Button
          variant="outline"
          size="sm"
          icon={<IconSlidersTwoOutlineRegular size={14} aria-hidden="true" />}
          onClick={() => actions.openSettings(ownerId)}
        >
          {t('set.title')}
        </Button>
        {unsaved && <Tag tone="warning">{t('set.unsaved')}</Tag>}
      </div>
      {target === null ? (
        <div>
          <Button
            variant="ghost"
            size="sm"
            data-clear=""
            onClick={() => setTarget(ledgerScope === 'global'
              ? { scope: 'all', sessionId: null }
              : { scope: 'session', sessionId: session.sessionId })}
          >
            {t('led.clear')}
          </Button>
        </div>
      ) : (
        // The warning and the locked scope describe the group; Escape cancels here instead of reaching DSH.
        <div
          role="group"
          aria-label={t('led.clear')}
          aria-describedby={warnId}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            close()
          }}
        >
          <span id={warnId}>
            {t('led.clearAsk')} {target.scope === 'all' ? t('led.clearAll') : t('led.clearSession', { session: sessionLabel(session) })}
          </span>
          <Button variant="outline" size="sm" data-clear-cancel="" onClick={close}>{t('dr.cancel')}</Button>
          <Button
            variant="outline"
            size="sm"
            className={css.danger}
            onClick={() => {
              void actions.resetLedger(target)
              close()
            }}
          >
            {t('led.clearYes')}
          </Button>
        </div>
      )}
    </div>
  )
}

export function KeepaliveLedgerTab(props: KeepaliveLedgerTabProps) {
  const { session, policy, ledgerScope, pendingKeys, actions, t, fmt } = props
  return (
    <>
      <TtlCard session={session} policy={policy} useClock={props.useClock} t={t} fmt={fmt} />
      <LockSection
        session={session}
        lockMemo={props.lockMemo}
        lastLockPreset={props.lastLockPreset}
        pendingKeys={pendingKeys}
        useClock={props.useClock}
        announce={props.announce}
        actions={actions}
        t={t}
        fmt={fmt}
      />
      <ProbeSection session={session} policy={policy} pendingKeys={pendingKeys} actions={actions} t={t} fmt={fmt} />
      <LedgerSection
        ledger={ledgerScope === 'global' ? props.globalLedger : session.ledger}
        ledgerScope={ledgerScope}
        actions={actions}
        t={t}
        fmt={fmt}
      />
      <Footer
        key={session.sessionId}
        session={session}
        ledgerScope={ledgerScope}
        unsaved={props.unsaved}
        ownerId={props.ownerId}
        actions={actions}
        t={t}
      />
    </>
  )
}
