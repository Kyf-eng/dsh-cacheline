import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import { useFormatter, type Formatter } from '../format.js'
import type { CachelineSessionActions, StatusPillProps } from '../inject.js'
import { derivePillSummary, findSession, type PillSummary } from '../selectors.js'
import css from './StatusPill.module.css'

export type PillDensity = 'full' | 'compact' | 'minimal'

/** One-click Overtime Lock from the dock is bounded; longer or indefinite locks live in the drawer. */
export const PILL_LOCK_DURATION_MS = 30 * 60_000

/** Density from the width actually available to the pill (dock width minus sibling pills). */
export function densityForWidth(widthPx: number): PillDensity {
  if (widthPx >= 260) return 'full'
  if (widthPx >= 140) return 'compact'
  return 'minimal'
}

/** The child of `container` that holds `element` (the element itself when it is a direct child). */
function ownItem(container: Element, element: Element): Element {
  let node: Element = element
  while (node.parentElement !== null && node.parentElement !== container) node = node.parentElement
  return node
}

function useDockDensity(ref: RefObject<HTMLElement | null>): PillDensity {
  const [density, setDensity] = useState<PillDensity>('full')
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    // DSH marks the composer dock row `data-composer-dock`. Its width is shared with sibling stat
    // pills, so measure what is left for us; never our own width, which depends on the density.
    const container = element.closest<HTMLElement>('[data-composer-dock]') ?? element.parentElement ?? element
    const own = container === element ? element : ownItem(container, element)
    let containerWidth = 0
    const measure = (): void => {
      if (containerWidth <= 0) return
      let used = 0
      let siblings = 0
      for (const child of Array.from(container.children)) {
        if (child === own) continue
        used += child.getBoundingClientRect().width
        siblings++
      }
      const gap = Number.parseFloat(getComputedStyle(container).columnGap) || 0
      setDensity(densityForWidth(containerWidth - used - gap * siblings))
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === container) containerWidth = entry.contentRect.width
      }
      measure()
    })
    observer.observe(container)
    for (const child of Array.from(container.children)) {
      if (child !== own && child !== container) observer.observe(child)
    }
    return () => observer.disconnect()
  }, [ref])
  return density
}

const RING_RADIUS = 6
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function TtlRing({ progress }: { readonly progress: number }) {
  return (
    <svg className={css.ring} viewBox="0 0 16 16" aria-hidden="true" data-progress={progress.toFixed(3)}>
      <circle className={css.ringTrack} cx="8" cy="8" r={RING_RADIUS} />
      <circle
        className={css.ringValue}
        cx="8"
        cy="8"
        r={RING_RADIUS}
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={RING_CIRCUMFERENCE * (1 - progress)}
        transform="rotate(-90 8 8)"
      />
    </svg>
  )
}

function LockIcon({ locked }: { readonly locked: boolean }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d={locked ? 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2' : 'M5.5 7V5a2.5 2.5 0 0 1 4.9-.7'} />
    </svg>
  )
}

function hitText(rate: number | null, t: Translate, fmt: Formatter): string {
  return rate === null ? t('pill.unreported') : t('pill.hitRate', { rate: fmt.percent(rate) })
}

function primaryText(summary: PillSummary, t: Translate, fmt: Formatter): string {
  switch (summary.state) {
    case 'generating':
      return t('pill.generating')
    case 'error':
      return t(`pill.error.${summary.errorReason ?? 'connection'}`)
    case 'empty':
      return t('pill.empty')
    default:
      return hitText(summary.observedHitRate, t, fmt)
  }
}

/** Visible TTL text in full density. `expiring` is spelled out, never signalled by color alone. */
function ttlText(summary: PillSummary, t: Translate, fmt: Formatter): string | null {
  switch (summary.state) {
    case 'warm':
      return summary.remainingMs === null ? null : fmt.countdown(summary.remainingMs)
    case 'expiring':
      return summary.remainingMs === null ? null : t('pill.expiringIn', { time: fmt.countdown(summary.remainingMs) })
    case 'expired':
      return t('pill.expired')
    case 'opaque':
      return t('pill.opaque')
    case 'unknown':
      return t('pill.unknownTtl')
    default:
      return null
  }
}

/** Never shows a made-up total: unknown net savings is either a labelled partial subtotal or nothing. */
function savingsText(summary: PillSummary, t: Translate, fmt: Formatter): string | null {
  if (summary.netSavingsUsd !== null) return t('pill.netSavings', { amount: fmt.usd(summary.netSavingsUsd) })
  if (summary.turns === 0) return null
  return t('pill.partialSavings', { amount: fmt.usd(summary.accountedNetSavingsUsd) })
}

function stateText(summary: PillSummary, t: Translate, fmt: Formatter): string {
  switch (summary.state) {
    case 'warm':
    case 'expiring':
      return fmt.clauses([
        t(summary.state === 'warm' ? 'pill.warm' : 'pill.expiring'),
        t('pill.ttlRemaining', { time: fmt.countdown(summary.remainingMs ?? 0) }),
      ])
    case 'expired':
      return t('pill.expired')
    case 'opaque':
      return t('pill.opaque')
    case 'unknown':
      return t('pill.unknownTtl')
    case 'generating':
      return t('pill.generating')
    case 'error':
      return t(`pill.error.${summary.errorReason ?? 'connection'}`)
    case 'empty':
      return t('pill.empty')
  }
}

function lockText(summary: PillSummary, t: Translate, fmt: Formatter): string {
  return summary.lockRemainingMs === null
    ? t('pill.lockUntilStopped')
    : t('pill.lockRemaining', { time: fmt.countdown(summary.lockRemainingMs) })
}

function PillTooltip({ summary, t, fmt }: { readonly summary: PillSummary; readonly t: Translate; readonly fmt: Formatter }) {
  const rate = (value: number | null) => (value === null ? t('pill.unreported') : t('pill.percent', { rate: fmt.percent(value) }))
  const disclosure = fmt.clauses([
    summary.unreportedTurns > 0 && fmt.plural('pill.unreportedTurns', summary.unreportedTurns),
    summary.unpricedTurns > 0 && fmt.plural('pill.unpricedTurns', summary.unpricedTurns),
  ])
  return (
    <div className={css.tip}>
      <span className={css.tipStrong}>{stateText(summary, t, fmt)}</span>
      <span>{fmt.labeled(t('pill.providerHit'), rate(summary.observedHitRate))}</span>
      <span className={css.tipMuted}>{fmt.labeled(t('pill.latestHit'), rate(summary.latestTurnHitRate))}</span>
      {summary.netSavingsUsd !== null ? (
        <span>{t('pill.netSavings', { amount: fmt.usd(summary.netSavingsUsd) })}</span>
      ) : summary.turns > 0 ? (
        <>
          <span>{t('pill.savingsUndetermined')}</span>
          <span className={css.tipMuted}>
            {fmt.clauses([t('pill.partialSavings', { amount: fmt.usd(summary.accountedNetSavingsUsd) }), disclosure])}
          </span>
        </>
      ) : null}
      {summary.overtimeLocked && <span>{lockText(summary, t, fmt)}</span>}
      {summary.stale && <span className={css.tipMuted}>{t('pill.staleNotice')}</span>}
    </div>
  )
}

interface PillBodyProps {
  readonly summary: PillSummary
  readonly density: PillDensity
  readonly hasSession: boolean
  readonly actions: CachelineSessionActions
  readonly t: Translate
  readonly fmt: Formatter
}

function PillBody({ summary, density, hasSession, actions, t, fmt }: PillBodyProps) {
  const primary = primaryText(summary, t, fmt)
  const ttl = density === 'full' ? ttlText(summary, t, fmt) : null
  const savings = savingsText(summary, t, fmt)
  const visibleSavings = density === 'full' ? savings : null
  const locked = summary.overtimeLocked
  const lockLabel = locked
    ? t('pill.lockDisable')
    : t('pill.lockEnable', { duration: t('keepalive.preset30m') })
  const lockTip = locked ? lockText(summary, t, fmt) : t('pill.lockHint')

  return (
    <span
      role="group"
      aria-label={t('pill.groupLabel')}
      className={css.group}
      data-state={summary.state}
      data-stale={summary.stale ? 'true' : undefined}
    >
      <Tooltip label={<PillTooltip summary={summary} t={t} fmt={fmt} />} side="top" portal delayMs={200}>
        <button
          type="button"
          className={css.pill}
          aria-label={fmt.labeled(t('pill.ariaOpen'), fmt.clauses([primary, stateText(summary, t, fmt), savings]))}
          onClick={() => actions.openWorkbench()}
        >
          <TtlRing progress={summary.ringProgress} />
          {density !== 'minimal' && <span className={css.label}>{primary}</span>}
          {ttl !== null && (
            <>
              <span className={css.sep} aria-hidden="true">·</span>
              <span className={css.ttl}>{ttl}</span>
            </>
          )}
          {visibleSavings !== null && (
            <>
              <span className={css.sep} aria-hidden="true">·</span>
              <span className={css.label}>{visibleSavings}</span>
            </>
          )}
        </button>
      </Tooltip>
      <Tooltip label={lockTip} side="top" portal delayMs={200}>
        <button
          type="button"
          className={css.lock}
          aria-pressed={locked}
          aria-label={lockLabel}
          disabled={!hasSession}
          onClick={() => void actions.setOvertimeLock(!locked, locked ? null : PILL_LOCK_DURATION_MS)}
        >
          <LockIcon locked={locked} />
        </button>
      </Tooltip>
    </span>
  )
}

const selectNow = (nowMs: number): number => nowMs
const selectZero = (): number => 0

export function StatusPill({ useCacheline, useClock, actions, t, sessionId }: StatusPillProps) {
  const view = useCacheline((state) => state.view)
  const link = useCacheline((state) => state.link)
  const fmt = useFormatter(t)
  const targetSessionId = sessionId ?? actions.sessionId
  const session = useMemo(() => findSession(view, targetSessionId), [view, targetSessionId])
  const policy = view?.policy ?? null
  const rootRef = useRef<HTMLSpanElement>(null)
  const density = useDockDensity(rootRef)
  // Only a session with a deadline needs the 1 s tick. The subscription switches selectors instead of
  // swapping component trees, so flipping `timed` (e.g. engaging a lock) never remounts the buttons.
  const timed = session !== null
    && (session.evaluation.expiresAtMs !== null || session.overtimeLock?.expiresAtMs !== undefined)
  const tick = useClock(timed ? selectNow : selectZero)
  const nowMs = timed ? tick : (view?.generatedAtMs ?? 0)

  return (
    <span ref={rootRef} className={css.anchor} data-composer-stat="cacheline" data-density={density}>
      <PillBody
        summary={derivePillSummary(session, policy, link, nowMs)}
        density={density}
        hasSession={session !== null}
        actions={actions}
        t={t}
        fmt={fmt}
      />
    </span>
  )
}
