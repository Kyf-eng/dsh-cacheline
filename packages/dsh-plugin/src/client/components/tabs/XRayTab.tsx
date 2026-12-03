/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from '../jsx.js'
import { useEffect, useId, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import type { DynamicSectionApproval, PromptMode } from '@dsh-cacheline/core'
import {
  Button,
  IconCheckOutlineRegular,
  IconCloseOutlineRegular,
  IconWarningTriangleOutlineRegular,
  Modal,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { CachelinePolicyView, SessionCachelineView, SessionSectionView } from '../../../shared/protocol.js'
import type { Formatter } from '../../format.js'
import type { CachelineSessionActions } from '../../inject.js'
import { actionKeyOf, sectionActionKey } from '../../optimistic.js'
import {
  approveTier,
  buildSegmentRows,
  canApproveSection,
  deriveCompareNotice,
  deriveLocalMatch,
  deriveProviderHit,
  findApprovalRule,
  findLiveSection,
  isCompileOn,
  isSectionImmovable,
  type ApproveTier,
  type CompareNotice,
  type RowApproval,
  type SegmentRow,
  type StripCell,
} from '../../selectors.js'
import type { ActiveMode, LastApprovalInfo, SectionSelection } from '../../ui-store.js'
import { busyIcon, Empty, infoTip, LabeledSwitch, riskTone, Seg, useFocusTarget, type FocusRequest, type FocusTarget } from '../ui.js'
import { XRayBar } from '../XRayBar.js'
import css from '../XRayDrawer.module.css'

const MODES: readonly PromptMode[] = ['observe-only', 'safe-context-only', 'with-approved-overrides']

const CHIP_TONE: Readonly<Record<Exclude<RowApproval, 'none'>, 'info' | 'warning' | 'quiet'>> = {
  moved: 'info',
  last: 'info',
  next: 'info',
  stuck: 'warning',
  review: 'warning',
  inactive: 'quiet',
}

// Shared (immutable) notice icons, and the status swatch.
const CHECK = <IconCheckOutlineRegular size={14} aria-hidden="true" />
const WARN = <IconWarningTriangleOutlineRegular size={14} aria-hidden="true" />
const swatch = (status: string) => <i className={css.sw} data-s={status} aria-hidden="true" />

/** The host's English undo message when other approvals keep override mode on. */
const UNDO_KEPT_RE = /override mode remains active/i

export interface XRayTabProps {
  /** Host instance of the snapshot `session` came from; reviews and pins never outlive it. */
  readonly hostInstanceId: string | null
  readonly session: SessionCachelineView
  readonly policy: CachelinePolicyView
  readonly selection: SectionSelection | undefined
  /** Last approval of THIS session on the current host instance, if any. */
  readonly lastApproval: LastApprovalInfo | null
  readonly approvalNotice: string | null
  readonly lastActiveMode: ActiveMode
  readonly pendingKeys: ReadonlySet<string>
  readonly focusRequest: FocusRequest | null
  readonly requestFocus: (target: FocusTarget) => void
  readonly onFocusDone: () => void
  readonly announce: (text: string) => void
  readonly actions: CachelineSessionActions
  readonly t: Translate
  readonly fmt: Formatter
}

/** An open risk review, bound to exactly what was reviewed: host, session, turn, section and risk. */
interface Confirm {
  readonly hostInstanceId: string | null
  readonly sessionId: string
  readonly generation: number | null
  readonly section: SessionSectionView
  readonly needsReview: boolean
  /** The rule being re-reviewed (its earlier level and reasons), if any. */
  readonly previous: DynamicSectionApproval | null
  readonly from: FocusTarget
}

function HitStat(props: {
  readonly title: string
  /** Where the number comes from; always visible, so a local estimate never reads as billing. */
  readonly tag: string
  readonly tip?: ReactNode
  readonly ratio: number | null
  readonly note: string
  readonly side?: string | false
  readonly tone?: 'mute'
  readonly fmt: Formatter
}) {
  const { ratio } = props
  return (
    <div className={css.stat}>
      <div className={css.lab}>
        {props.title}
        {props.tip}
        <Tag tone="quiet">{props.tag}</Tag>
      </div>
      <span className={`${css.val} ${css.num}`} data-empty={ratio === null || undefined}>
        {ratio === null ? '—' : <>{props.fmt.percent(ratio, 1)}<small>%</small></>}
      </span>
      <div className={css.bar} data-tone={props.tone}>
        <i style={{ width: `${(ratio ?? 0) * 100}%` }} />
      </div>
      <p className={css.note}>
        {props.note}
        {props.side && <span className={css.meta}>{props.side}</span>}
      </p>
    </div>
  )
}

/** Provider-reported hit rate and the local byte comparison, side by side and never conflated. */
function HitCards({ session, t, fmt }: Pick<XRayTabProps, 'session' | 't' | 'fmt'>) {
  const provider = deriveProviderHit(session)
  const local = deriveLocalMatch(session.latestBlame)
  const overall = session.ledger.observedHitRate
  const providerNote = provider.basis === 'this-turn'
    ? t('xr.provNote', { read: fmt.integer(provider.readTokens!), total: fmt.integer(provider.totalTokens!) })
    : provider.basis === 'earlier'
      ? fmt.clauses([t('xr.provEarlier'), session.isGenerating && t('xr.provGen')])
      : t(`xr.provWhy.${provider.why}`)
  return (
    <section className={`${css.card} ${css.stats2}`} aria-label={t('xr.hits')}>
      <HitStat
        title={t('xr.prov')}
        tag={t('xr.provTag')}
        ratio={provider.rate}
        note={providerNote}
        // The pill shows the overall rate; naming it here keeps the two numbers apart.
        side={overall !== null && t('xr.overall', { rate: fmt.percent(overall) })}
        fmt={fmt}
      />
      <HitStat
        title={t('xr.local')}
        tag={t('xr.localTag')}
        tip={infoTip(t, t('xr.local'), t('xr.localFoot'))}
        ratio={local.ratio}
        note={local.ratio === null
          ? t('xr.localNone')
          : t('xr.localNote', { matched: fmt.integer(local.matchedBytes!), total: fmt.integer(local.totalBytes!) })}
        tone="mute"
        fmt={fmt}
      />
    </section>
  )
}

export function XRayTab(props: XRayTabProps) {
  const { hostInstanceId, session, policy, selection, lastApproval, approvalNotice, pendingKeys, focusRequest, requestFocus, onFocusDone, announce, actions, t, fmt } = props
  const ids = useId()
  const blame = session.latestBlame
  const table = useMemo(() => buildSegmentRows(session, policy, lastApproval), [session, policy, lastApproval])
  const notice = useMemo(() => deriveCompareNotice(session, policy, table, lastApproval), [session, policy, table, lastApproval])
  const { rows, mode } = table
  const current = selection !== undefined && selection.generation === table.generation && selection.hostInstanceId === hostInstanceId
    ? selection
    : null
  const rowOf = (index: number | null | undefined): number | null => (index == null ? null : (table.rowOfSelect.get(index) ?? null))
  const pinnedRow = rowOf(current?.pinnedIndex)
  const hoveredRow = rowOf(current?.hoveredIndex)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const noticeRef = useFocusTarget<HTMLDivElement>('banner', focusRequest, onFocusDone)
  const rowRef = useFocusTarget<HTMLButtonElement>('row', focusRequest, onFocusDone)
  const compileOn = isCompileOn(policy.mode)

  const select = (setter: (generation: number, index: number | null) => void) => (row: number | null): void => {
    if (table.generation !== null) setter(table.generation, row === null ? null : rows[row]!.selectIndex)
  }
  const pin = select(actions.setPinned)
  const hover = select(actions.setHovered)
  const rowName = (row: SegmentRow): string => row.label ?? t(`seg.group.${row.kind}`)
  const busy = (name: string, plugin: string | null | undefined): boolean => pendingKeys.has(sectionActionKey(name, plugin))
  const undoBusy = lastApproval !== null && pendingKeys.has(actionKeyOf({ type: 'undo-approval', undoToken: lastApproval.undoToken }))

  /**
   * The open review still describes the live section it was opened for: same host instance, session
   * (also the one `actions` target), turn, risk and earlier rule, and the section is still approvable.
   */
  const reviewIsLive = (review: Confirm | null): review is Confirm => {
    if (review === null || review.hostInstanceId !== hostInstanceId || review.sessionId !== session.sessionId
      || review.sessionId !== actions.sessionId || review.generation !== session.latestGeneration) return false
    const { name, sourcePlugin } = review.section
    const live = findLiveSection(session, name, sourcePlugin)
    const eligibility = canApproveSection(live, policy)
    return eligibility.eligible && eligibility.needsReview === review.needsReview
      && JSON.stringify([live!.risk, findApprovalRule(policy, name, sourcePlugin)]) === JSON.stringify([review.section.risk, review.previous])
  }
  const confirmOpen = reviewIsLive(confirm)
  // Switching session, host or turn, or the section changing under the dialog, dismisses it.
  useEffect(() => {
    if (confirm !== null && !confirmOpen) setConfirm(null)
  }, [confirm, confirmOpen])

  const approve = (section: SessionSectionView, from: FocusTarget): void => {
    // The trigger unmounts once the approval lands optimistically; focus its stable container.
    requestFocus(from)
    void actions.approveSection(section, { switchMode: true }).then((result) => {
      if (result.ok) announce(t('xr.n.approved', { name: section.name }))
    })
  }
  /** `null` undoes the last approval by its token; a rule is revoked directly. */
  const undo = (rule: DynamicSectionApproval | null): void => {
    void (rule === null ? actions.undoApproval() : actions.revokeRule(rule)).then((result) => {
      if (result.ok) announce(t('xr.undone'))
    })
  }
  const closeConfirm = (approved: boolean): void => {
    if (confirm === null) return
    setConfirm(null)
    // Re-checked at commit: never approve into a session, turn or risk other than the reviewed one.
    if (approved && reviewIsLive(confirm)) approve(confirm.section, confirm.from)
    else requestFocus(confirm.from)
  }

  /** Low risk approves in one click; anything else opens the risk confirmation first. */
  const approveButton = (section: SessionSectionView, tier: ApproveTier, needsReview: boolean, from: FocusTarget, quiet?: boolean) => {
    const pending = busy(section.name, section.sourcePlugin)
    return (
      <Button
        variant={tier === 'low' && !quiet ? 'primary' : 'outline'}
        size="sm"
        icon={busyIcon(pending)}
        aria-busy={pending || undefined}
        disabled={pending}
        title={compileOn ? undefined : t('xr.turnsOn')}
        onClick={() => (tier === 'low' ? approve(section, from) : setConfirm({
          hostInstanceId,
          sessionId: session.sessionId,
          generation: session.latestGeneration,
          section,
          needsReview,
          previous: findApprovalRule(policy, section.name, section.sourcePlugin),
          from,
        }))}
      >
        {/* "…": a confirmation follows. */}
        {`${t('xr.approve')}${tier === 'low' ? '' : '…'}`}
      </Button>
    )
  }
  const revokeButton = (rule: DynamicSectionApproval, undoable: boolean) => {
    const label = t('seg.revoke', { name: rule.sectionName })
    return (
      <button
        type="button"
        className={css.ibtn}
        aria-label={label}
        title={label}
        disabled={busy(rule.sectionName, rule.sourcePlugin) || (undoable && undoBusy)}
        onClick={() => undo(undoable ? null : rule)}
      >
        <IconCloseOutlineRegular size={12} aria-hidden="true" />
      </button>
    )
  }
  /** Honest reason with no approve button, plus the immovable reason codes of a live section. */
  const blockedText = (reason: string, section: SessionSectionView | null) => {
    // `protected` already names the reason, so its code list would only repeat it.
    const codes = reason === 'protected' ? []
      : section?.risk.reasons.filter((entry) => isSectionImmovable({ level: 'low', reasons: [entry] })) ?? []
    return (
      <span>
        {t(`xr.b.${reason}`)}
        {codes.length > 0 && <span className={css.meta}> {fmt.list(codes.map(({ code }) => t(`risk.why.${code}`)))}</span>}
      </span>
    )
  }

  const renderNotice = (n: CompareNotice) => {
    let icon: ReactNode = swatch('diff')
    let tone: 'warn' | undefined
    let lead: string
    let cost = false
    let extra: ReactNode = null
    let action: ReactNode = null
    switch (n.kind) {
      case 'identical':
      case 'appended':
        icon = CHECK
        lead = t(`xr.n.${n.kind}`)
        break
      case 'tail':
        icon = swatch('tail')
        lead = t('xr.n.tail', { name: n.label })
        break
      case 'mid':
        lead = t('xr.n.mid', { name: n.label })
        cost = true
        if (n.fix) action = <Button variant="outline" size="sm" onClick={() => void actions.setCompileEnabled(true)}>{t('xr.enableCompile')}</Button>
        break
      case 'removed':
        icon = swatch('shift')
        lead = t(n.tail ? 'xr.n.tailRemoved' : 'xr.n.removed', { name: n.label })
        break
      case 'part':
        lead = t(`xr.n.${n.partKind}`, { name: n.label })
        cost = true
        break
      case 'unknown':
        lead = t('xr.n.unknown')
        break
      case 'approvable':
        lead = t('xr.n.section', { name: n.section.name })
        cost = true
        action = approveButton(n.section, n.tier, n.needsReview, 'banner')
        break
      case 'blocked':
        lead = t('xr.n.section', { name: n.section?.name ?? n.label })
        cost = true
        extra = blockedText(n.reason, n.section)
        break
      case 'approved': {
        const pending = busy(n.rule.sectionName, n.rule.sourcePlugin) || (n.undoable && undoBusy)
        icon = n.active ? CHECK : WARN
        if (!n.active) tone = 'warn'
        lead = pending ? t('xr.n.pending') : t(n.active ? 'xr.n.approved' : 'xr.n.inactive', { name: n.section.name })
        action = (
          <>
            {!n.active && (
              <Button variant="outline" size="sm" onClick={() => void actions.setMode('with-approved-overrides')}>{t('xr.useApproved')}</Button>
            )}
            <Button variant="outline" size="sm" disabled={pending} aria-busy={pending || undefined} onClick={() => undo(n.undoable ? null : n.rule)}>
              {t('xr.undo')}
            </Button>
          </>
        )
      }
    }
    const sentence = fmt.clauses([
      lead,
      cost && table.collateralBytes > 0
        && t('xr.n.cost', { bytes: fmt.bytes(table.collateralBytes), tokens: fmt.tokens(table.collateralTokens) }),
      cost && blame?.estimatedWastedUsd != null && t('xr.n.usd', { amount: fmt.usd(blame.estimatedWastedUsd) }),
    ])
    return (
      <div ref={noticeRef} tabIndex={-1} role="status" className={css.notice} data-tone={tone} data-notice={n.kind}>
        {icon}
        <p>
          {sentence}
          {extra !== null && <>{t('meta.end')}{extra}</>}
        </p>
        {action !== null && <div className={css.btns}>{action}</div>}
      </div>
    )
  }

  const drift = session.latestToolDrift
  const driftText = drift?.hasDrift
    ? [
        drift.added.length > 0 && `+${fmt.list(drift.added)}`,
        drift.removed.length > 0 && `−${fmt.list(drift.removed)}`,
        drift.changed.length > 0 && `~${fmt.list(drift.changed)}`,
      ].filter(Boolean).join(' · ')
    : ''
  const culprit = blame?.culprit?.attribution.label
  const cellLabel = (cell: StripCell): string => fmt.clauses([
    t('xr.cell', { status: t(`seg.st.${cell.status}`), label: rowName(rows[cell.rowIndex]!), bytes: fmt.bytes(cell.bytes) }),
    cell.rowIndices.length > 1 && fmt.plural('seg.count', cell.rowIndices.length, { count: cell.rowIndices.length }),
  ])
  const showLastApproval = lastApproval !== null && !(notice?.kind === 'approved' && notice.undoable)
  const overrides = policy.mode === 'with-approved-overrides'
  const idleRules = overrides ? 0 : policy.approvedSectionRules.length

  const renderInspector = (row: SegmentRow) => {
    const { attribution: source, section } = row
    const level = section?.risk.level ?? source?.risk
    // The culprit's approval lives in the banner; a shifted row only moved because the culprit was
    // removed, so approving it would be bogus.
    const eligibility = section !== null && !row.isCulprit && row.status !== 'shift' ? canApproveSection(section, policy) : null
    // A row joined to its own live section reports that section's span (wire spans also hold the
    // separator before it); a row whose span does not contain the section keeps its own.
    const span = section !== null && row.startByte <= section.startByte && section.endByte <= row.endByte ? section : row
    // Two full sentences: joined as sentences, not clauses.
    const approveHint = [row.status === 'hit' && t('xr.hitHint'), !compileOn && t('xr.turnsOn')].filter(Boolean).join(' ')
    const fact = (label: string, value: ReactNode) => (
      <>
        <dt>{label}</dt>
        <dd>{value}</dd>
      </>
    )
    return (
      <div role="row" className={css.irow}>
        <div role="cell">
          <section id={`${ids}-insp`} className={css.insp} aria-label={t('seg.insp')}>
            <dl className={css.facts}>
              {fact(t('seg.f.src'), fmt.clauses([t(`kind.${row.kind}`), source?.sourcePlugin ?? section?.sourcePlugin ?? source?.sourceKind]))}
              {source && fact(t('seg.f.conf'), t(`conf.${source.confidence}`))}
              {level !== undefined && fact(t('seg.f.risk'), (
                <>
                  <Tag tone={riskTone(level)}>{t(`risk.${level}`)}</Tag>
                  {section && section.risk.reasons.length > 0 && ` ${fmt.list(section.risk.reasons.map(({ code }) => t(`risk.why.${code}`)))}`}
                </>
              ))}
              {fact(t('seg.f.pos'), <span className={css.num}>{t('seg.pos', { start: fmt.integer(span.startByte), end: fmt.integer(span.endByte) })}</span>)}
              {fact(t('seg.f.len'), fmt.clauses([
                fmt.bytes(span.endByte - span.startByte),
                row.estimatedTokens !== null && t('seg.est', { tokens: fmt.tokens(row.estimatedTokens) }),
                row.cachedBytes > 0 && t('seg.cached', { bytes: fmt.bytes(row.cachedBytes) }),
              ]))}
              {table.totalBytes > 0 && fact(t('seg.f.share'), `${fmt.percent(row.bytes / table.totalBytes)}%`)}
              {section && fact(t('seg.f.zone'), t(`zone.${section.zone}`))}
              {row.memberCount > 1 && fact(t('seg.f.members'), fmt.clauses([
                fmt.list(row.memberLabels),
                row.memberCount > row.memberLabels.length && `+${row.memberCount - row.memberLabels.length}`,
              ]))}
            </dl>
            {eligibility !== null && (eligibility.eligible ? (
              <>
                <div className={css.btns}>{approveButton(section!, approveTier(section!, eligibility.needsReview), eligibility.needsReview, 'row', true)}</div>
                {approveHint && <p className={css.hint}>{approveHint}</p>}
              </>
            ) : eligibility.reason !== 'already-approved' && (
              <p className={css.hint}>{blockedText(eligibility.reason!, section)}</p>
            ))}
          </section>
        </div>
      </div>
    )
  }

  const confirmRule = confirmOpen && confirm.needsReview ? confirm.previous : null

  return (
    <>
      <HitCards session={session} t={t} fmt={fmt} />

      <section className={css.sec} aria-labelledby={`${ids}-cmp`}>
        <div className={css.head}>
          <h3 id={`${ids}-cmp`}>{t('xr.cmp')}</h3>
          {infoTip(t, t('xr.cmp'), t('xr.cmpHint'))}
          {blame !== null && (
            <span className={`${css.meta} ${css.num}`}>{t('xr.cmpTurns', { n: blame.generation, p: blame.previousGeneration })}</span>
          )}
        </div>
        {blame === null ? (
          <Empty title={t('xr.cmpEmpty')} sub={t('xr.cmpEmptySub')} />
        ) : (
          <>
            {!blame.sameRoute && <p className={css.slim}>{t('xr.route')}</p>}
            {driftText && <p className={css.slim} title={driftText}>{t('xr.drift', { changes: driftText })}</p>}
            <XRayBar
              cells={table.cells}
              mark={table.mark}
              pinnedRow={pinnedRow}
              hoveredRow={hoveredRow}
              onHover={hover}
              onPin={pin}
              label={t('xr.strip')}
              summary={fmt.clauses([
                t('xr.sumHit', { bytes: fmt.bytes(table.hitBytes) }),
                culprit !== undefined && t('xr.sumDiff', { name: culprit }),
                table.collateralBytes > 0 && t('xr.sumLost', { bytes: fmt.bytes(table.collateralBytes) }),
              ])}
              cellLabel={cellLabel}
              showBreakpoints={session.latestBreakpoints.length > 0}
              t={t}
            />
            {notice !== null && renderNotice(notice)}
          </>
        )}
        {showLastApproval && (
          <div role="status" className={css.notice} data-tone={overrides ? undefined : 'warn'}>
            {overrides ? CHECK : WARN}
            <p>{t(overrides ? 'xr.n.approved' : 'xr.n.inactive', { name: lastApproval!.sectionName })}</p>
            <div className={css.btns}>
              <Button
                variant="outline"
                size="sm"
                aria-label={t('seg.revoke', { name: lastApproval!.sectionName })}
                aria-busy={undoBusy || undefined}
                disabled={undoBusy}
                onClick={() => undo(null)}
              >
                {t('xr.undo')}
              </Button>
            </div>
          </div>
        )}
        {approvalNotice !== null && (
          <div role="status" className={css.ban}>
            <span>{UNDO_KEPT_RE.test(approvalNotice) ? t('xr.undoKept') : approvalNotice}</span>
            <button type="button" className={css.ibtn} aria-label={t('dr.dismiss')} onClick={actions.dismissApprovalNotice}>
              <IconCloseOutlineRegular size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </section>

      <section className={css.sec} aria-labelledby={`${ids}-cmpl`}>
        <div className={css.head}>
          <h3 id={`${ids}-cmpl`}>{t('xr.compile')}</h3>
          {infoTip(t, t('xr.compile'), compileOn
            ? t(`xr.modeDesc.${policy.mode}`)
            : t('xr.compileOff', { mode: t(`xr.mode.${props.lastActiveMode}`) }))}
          <LabeledSwitch label={t('xr.compileSwitch')} checked={compileOn} onChange={(on) => void actions.setCompileEnabled(on)} />
        </div>
        <Seg
          label={t('xr.modeLabel')}
          layout="stack"
          off={!compileOn}
          value={policy.mode}
          options={MODES.map((value) => ({ value, label: t(`xr.mode.${value}`) }))}
          onSelect={(value) => {
            if (value === policy.mode) return
            void (value === 'observe-only' ? actions.setCompileEnabled(false) : actions.setMode(value))
          }}
        />
        {idleRules > 0 && (
          <p className={css.hint}>
            {fmt.plural('xr.rulesIdle', idleRules, { count: idleRules })}{' '}
            <button type="button" className={css.link} onClick={() => void actions.setMode('with-approved-overrides')}>{t('xr.useApproved')}</button>
          </p>
        )}
      </section>

      <section className={css.sec} aria-labelledby={`${ids}-seg`}>
        <div className={css.head}>
          <h3 id={`${ids}-seg`}>{t('seg.title')}</h3>
          {mode === 'single' && infoTip(t, t('seg.title'), t('seg.onlySystem'))}
          {rows.length > 0 && (
            <span className={css.meta}>
              {fmt.clauses([
                fmt.plural('seg.total', rows.length, { count: rows.length, bytes: fmt.bytes(table.totalBytes) }),
                table.totalTokens !== null && t('seg.est', { tokens: fmt.tokens(table.totalTokens) }),
              ])}
            </span>
          )}
        </div>
        {rows.length === 0 ? (
          <Empty title={t('seg.empty')} sub={t('seg.emptySub')} />
        ) : (
          <div role="table" aria-label={t('seg.title')} className={css.tbl}>
            <div role="row" className={`${css.srow} ${css.th}`}>
              {(['idx', 'name', 'turn', 'bytes'] as const).map((column) => (
                <span key={column} role="columnheader" className={column === 'bytes' ? css.r : undefined}>{t(`seg.col.${column}`)}</span>
              ))}
            </div>
            {rows.map((row) => {
              const pinned = row.index === pinnedRow
              const plugin = row.attribution?.sourcePlugin ?? row.section?.sourcePlugin
              const sub = plugin
                ?? (row.variables.length > 0
                  ? t('seg.vars', { names: fmt.clauses([fmt.list(row.variables.slice(0, 2)), row.variables.length > 2 && `+${row.variables.length - 2}`]) })
                  : row.memberCount > 1 ? fmt.plural('seg.count', row.memberCount, { count: row.memberCount }) : null)
              const toggle = (): void => pin(pinned ? null : row.index)
              return (
                <Fragment key={row.index}>
                  <div
                    role="row"
                    className={css.srow}
                    data-sel={pinned ? '' : undefined}
                    data-hover={row.index === hoveredRow ? '' : undefined}
                    onMouseEnter={() => hover(row.index)}
                    onMouseLeave={() => hover(null)}
                    onClick={(event: MouseEvent) => {
                      if (!(event.target as Element).closest('button')) toggle()
                    }}
                  >
                    <span role="cell" className={`${css.num} ${css.meta}`}>{row.index + 1}</span>
                    <div role="cell" className={css.nm}>
                      <button
                        type="button"
                        ref={pinned ? rowRef : undefined}
                        className={css.name}
                        aria-pressed={pinned}
                        aria-controls={pinned ? `${ids}-insp` : undefined}
                        onClick={toggle}
                      >
                        {rowName(row)}
                      </button>
                      {sub !== null && <span className={css.meta}>{sub}</span>}
                      {row.breakpoints.map((n) => <Tag key={n} tone="quiet">{t('seg.chip.bp', { n })}</Tag>)}
                      {row.approval !== 'none' && <Tag tone={CHIP_TONE[row.approval]}>{t(`seg.chip.${row.approval}`)}</Tag>}
                      {row.rule !== null && revokeButton(row.rule, row.undoable)}
                    </div>
                    <span role="cell" className={css.st} data-s={row.status}>
                      {swatch(row.status)}
                      {row.status === 'none' ? t(`zone.${row.section!.zone}`) : t(`seg.st.${row.status}`)}
                    </span>
                    <span role="cell" className={`${css.num} ${css.bytes}`}>
                      {fmt.bytes(row.bytes)}
                      {row.estimatedTokens !== null && <span className={css.meta}>{t('seg.estRow', { tokens: fmt.tokens(row.estimatedTokens) })}</span>}
                    </span>
                  </div>
                  {pinned && renderInspector(row)}
                </Fragment>
              )
            })}
          </div>
        )}
        {table.detachedBreakpoints.map(({ number, name }) => (
          <p key={number} className={css.meta}>{t('seg.bpLoose', { n: number, name })}</p>
        ))}
        {table.orphanRules.length > 0 && (
          <div role="group" aria-label={t('seg.orphans')}>
            <p className={css.meta} aria-hidden="true">{t('seg.orphans')}</p>
            <ul className={css.chips}>
              {table.orphanRules.map(({ rule, inactive, undoable }) => (
                <li key={JSON.stringify([rule.sectionName, rule.sourcePlugin ?? null])}>
                  <span>{rule.sectionName}</span>
                  {inactive && <Tag tone="quiet">{t('seg.chip.inactive')}</Tag>}
                  {revokeButton(rule, undoable)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <Modal
        open={confirmOpen}
        onClose={() => closeConfirm(false)}
        title={confirmOpen ? t('xr.rc.title', { name: confirm.section.name }) : ''}
        closeLabel={t('dr.cancel')}
        tone="warning"
        footer={(
          <>
            <Button variant="outline" onClick={() => closeConfirm(false)}>{t('dr.cancel')}</Button>
            <Button variant="primary" onClick={() => closeConfirm(true)}>{t('xr.rc.ok')}</Button>
          </>
        )}
      >
        {confirmOpen && (
          <div className={`${css.vars} ${css.modal}`}>
            <p className={css.hint}>{t(confirm.needsReview ? 'xr.rc.review' : 'xr.rc.lead')}</p>
            <p className={css.chips}>
              <span>{t('seg.f.risk')}</span>
              <Tag tone={riskTone(confirm.section.risk.level)}>{t(`risk.${confirm.section.risk.level}`)}</Tag>
              {confirmRule !== null && <span className={css.meta}>{t('xr.rc.was', { level: t(`risk.${confirmRule.approvedRiskLevel}`) })}</span>}
            </p>
            <ul className={css.list}>
              {confirm.section.risk.reasons.map(({ code }) => (
                <li key={code}>
                  {t(`risk.why.${code}`)}
                  {confirmRule !== null && !confirmRule.approvedRiskReasons.includes(code) && <Tag tone="warning">{t('xr.rc.new')}</Tag>}
                </li>
              ))}
            </ul>
            <p className={css.hint}>{t('xr.rc.effect')}</p>
          </div>
        )}
      </Modal>
    </>
  )
}
