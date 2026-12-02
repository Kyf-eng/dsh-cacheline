import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type {
  BlameReport,
  PromptMode,
  PromptZone,
  SectionRiskLevel,
  ToolSchemaDrift,
  XRaySegment,
} from '@dsh-cacheline/core'
import {
  Button,
  IconCloseOutlineRegular,
  IconWarningTriangleOutlineRegular,
  SegmentedControl,
  StateDot,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { CachelinePolicyView, SessionCachelineView, SessionSectionView } from '../../../shared/protocol.js'
import type { Formatter } from '../../format.js'
import type { CachelineSessionActions } from '../../inject.js'
import { actionKeyOf } from '../../optimistic.js'
import {
  canApproveSection,
  describeApprovedRules,
  findCulpritSegmentIndex,
  findLiveSection,
  sameContributor,
} from '../../selectors.js'
import type { LastApprovalInfo, SectionSelection } from '../../ui-store.js'
import { XRayBar } from '../XRayBar.js'
import css from '../XRayDrawer.module.css'

const MODES: readonly PromptMode[] = ['observe-only', 'safe-context-only', 'with-approved-overrides']
const ZONES: readonly PromptZone[] = ['static-prefix', 'dynamic', 'protected-suffix']

export type XRayFocusTarget = 'pinned' | 'culprit' | 'notice' | 'approval' | 'approved'

/** One-shot request to move keyboard focus after a view change (drill-in, locate, approve). */
export interface XRayFocusRequest {
  readonly nonce: number
  readonly target: XRayFocusTarget
}

export function riskTone(level: SectionRiskLevel | undefined): 'success' | 'warning' | 'danger' | 'neutral' {
  if (level === 'high') return 'danger'
  if (level === 'medium') return 'warning'
  if (level === 'low') return 'success'
  return 'neutral'
}

/** Busy affordance for rc.5 `Button`, which has no `loading` prop. */
export function busyIcon(busy: boolean) {
  return busy ? <StateDot state="ongoing" size={12} /> : undefined
}

/** Focuses the returned ref's element when `request` targets it, then reports the request done. */
export function useFocusTarget<T extends HTMLElement>(
  target: XRayFocusTarget,
  request: XRayFocusRequest | null,
  onDone: () => void,
) {
  const ref = useRef<T>(null)
  useEffect(() => {
    if (request?.target !== target || ref.current === null) return
    ref.current.focus()
    onDone()
  }, [request, target, onDone])
  return ref
}

export interface XRayTabProps {
  readonly session: SessionCachelineView
  readonly policy: CachelinePolicyView
  readonly selection: SectionSelection | undefined
  /** Last approval of THIS session on the current host instance, if any. */
  readonly lastApproval: LastApprovalInfo | null
  readonly approvalNotice: string | null
  readonly pendingKeys: ReadonlySet<string>
  readonly focusRequest: XRayFocusRequest | null
  readonly requestFocus: (target: XRayFocusTarget) => void
  readonly onFocusDone: () => void
  readonly announce: (text: string) => void
  readonly actions: CachelineSessionActions
  readonly t: Translate
  readonly fmt: Formatter
}

function MetricTile(props: {
  readonly metric: 'provider' | 'local'
  readonly title: string
  readonly value: string
  readonly unreported: boolean
  readonly caption: string
}) {
  return (
    <div className={css.tile} data-metric={props.metric} role="group" aria-label={props.title}>
      <span className={css.tileTitle}>{props.title}</span>
      <span className={css.tileValue} data-unreported={props.unreported ? 'true' : undefined}>{props.value}</span>
      <span className={css.tileCaption}>{props.caption}</span>
    </div>
  )
}

function ToolDriftAlert({ drift, t, fmt }: { readonly drift: ToolSchemaDrift; readonly t: Translate; readonly fmt: Formatter }) {
  return (
    <div className={css.banner} data-tone="warning" role="status">
      <IconWarningTriangleOutlineRegular size={14} aria-hidden="true" />
      <div className={css.bannerText}>
        <strong>{t('xray.toolDriftTitle')}</strong>
        {drift.added.length > 0 && <div>+ {t('xray.driftAdded', { names: fmt.list(drift.added) })}</div>}
        {drift.removed.length > 0 && <div>− {t('xray.driftRemoved', { names: fmt.list(drift.removed) })}</div>}
        {drift.changed.length > 0 && <div>~ {t('xray.driftChanged', { names: fmt.list(drift.changed) })}</div>}
      </div>
    </div>
  )
}

type ApproveStep = 'idle' | 'risk' | 'mode' | 'submitting'

/** Remount the approval flow per contributor, so a half-finished step never carries over. */
const contributorKey = (section: SessionSectionView): string => JSON.stringify([section.name, section.sourcePlugin ?? null])

interface ApproveControlsProps {
  readonly section: SessionSectionView
  readonly policy: CachelinePolicyView
  readonly pendingKeys: ReadonlySet<string>
  readonly actions: CachelineSessionActions
  readonly onApproved: () => void
  readonly t: Translate
}

/**
 * Approve → (high risk: explicit second confirmation) → (wrong mode: inline mode choice) → one atomic
 * request. Each step moves focus to its primary button; Cancel and failure return it to the trigger.
 */
function ApproveControls({ section, policy, pendingKeys, actions, onApproved, t }: ApproveControlsProps) {
  const [step, setStep] = useState<ApproveStep>('idle')
  const rootRef = useRef<HTMLDivElement>(null)
  const previousStep = useRef<ApproveStep>(step)
  const mounted = useRef(true)
  const promptId = useId()
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    const previous = previousStep.current
    previousStep.current = step
    const root = rootRef.current
    if (previous === step || root === null) return
    const selector = step === 'idle' ? '[data-approve-trigger]' : step === 'submitting' ? '[data-approve-status]' : '[data-approve-primary]'
    root.querySelector<HTMLElement>(selector)?.focus()
  }, [step])

  const eligibility = canApproveSection(section, policy)
  const name = section.name
  const busy = pendingKeys.has(actionKeyOf({ type: 'approve-dynamic-section', sectionName: name, sourcePlugin: section.sourcePlugin ?? null }))

  const submit = async (switchMode: boolean): Promise<void> => {
    setStep('submitting')
    const result = await actions.approveSection(section, { switchMode })
    if (!mounted.current) return
    setStep('idle')
    if (result.ok) onApproved()
  }
  const afterRisk = (): void => {
    if (policy.mode === 'with-approved-overrides') void submit(false)
    else setStep('mode')
  }

  let body
  if (step === 'submitting') {
    body = <p className={css.muted} role="status" tabIndex={-1} data-approve-status="">{t('xray.approving', { name })}</p>
  } else if (step === 'risk') {
    body = (
      <div className={css.danger} role="group" aria-labelledby={promptId}>
        <strong id={promptId}>{t('xray.highRiskWarning')}</strong>
        <div className={css.row}>
          <Button variant="primary" size="sm" data-approve-primary="" onClick={afterRisk}>{t('xray.highRiskConfirm')}</Button>
          <Button variant="ghost" size="sm" onClick={() => setStep('idle')}>{t('xray.cancel')}</Button>
        </div>
      </div>
    )
  } else if (step === 'mode') {
    body = (
      <div className={css.confirm} role="group" aria-labelledby={promptId}>
        <span id={promptId}>{t('xray.switchModePrompt', { name, mode: t(`xray.mode.${policy.mode}`) })}</span>
        <div className={css.row}>
          <Button variant="primary" size="sm" data-approve-primary="" onClick={() => void submit(true)}>{t('xray.approveAndSwitch')}</Button>
          <Button variant="outline" size="sm" onClick={() => void submit(false)}>{t('xray.approveOnly')}</Button>
          <Button variant="ghost" size="sm" onClick={() => setStep('idle')}>{t('xray.cancel')}</Button>
        </div>
      </div>
    )
  } else if (!eligibility.eligible) {
    body = eligibility.reason === null || eligibility.reason === 'not-live'
      ? null
      : <p className={css.hint}>{t(`xray.blocked.${eligibility.reason}`)}</p>
  } else {
    body = (
      <div className={css.row}>
        {eligibility.needsReview && <Tag tone="warning">{t('xray.ruleNeedsReview')}</Tag>}
        <Button
          variant="outline"
          size="sm"
          data-approve-trigger=""
          icon={busyIcon(busy)}
          aria-busy={busy || undefined}
          disabled={busy}
          onClick={() => (eligibility.highRisk ? setStep('risk') : afterRisk())}
        >
          {t(eligibility.needsReview ? 'xray.reapproveMove' : 'xray.approveMove', { name })}
        </Button>
      </div>
    )
  }
  return <div ref={rootRef} className={css.approve}>{body}</div>
}

interface CulpritCardProps {
  readonly blame: BlameReport
  readonly culpritIndex: number | null
  readonly session: SessionCachelineView
  readonly policy: CachelinePolicyView
  readonly pendingKeys: ReadonlySet<string>
  readonly focusRequest: XRayFocusRequest | null
  readonly onFocusDone: () => void
  readonly onApproved: () => void
  readonly actions: CachelineSessionActions
  readonly t: Translate
  readonly fmt: Formatter
}

/**
 * Evidence for what broke the cache, rendered from `blame.culprit` itself. It stays correct when the
 * culprit was removed (its unchanged successor now starts at the first differing byte and must not
 * be blamed), and only offers an approval for a live, movable section with the same contributor.
 */
function CulpritCard({ blame, culpritIndex, session, policy, pendingKeys, focusRequest, onFocusDone, onApproved, actions, t, fmt }: CulpritCardProps) {
  const ref = useFocusTarget<HTMLElement>('culprit', focusRequest, onFocusDone)
  const headingId = useId()
  const culprit = blame.culprit!
  const { attribution, previousAttribution } = culprit
  const sectionName = attribution.kind === 'section' ? (attribution.sectionName ?? attribution.label) : null
  const live = sectionName === null || culpritIndex === null ? null : findLiveSection(session, sectionName, attribution.sourcePlugin)
  const byte = blame.firstDifferenceByte
  const tailRemoved = byte !== null && byte >= blame.nextBytes
  const presence = culpritIndex !== null
    ? t('xray.culpritPresent')
    : tailRemoved ? t('xray.culpritTailRemoved') : t('xray.culpritRemoved')

  return (
    <section ref={ref} tabIndex={-1} className={css.panel} data-culprit-card="" aria-labelledby={headingId}>
      <h4 id={headingId} className={css.panelTitle}>
        <Tag tone="danger">{t('xray.culpritBadge')}</Tag>
        <span className={css.code}>{attribution.label}</span>
      </h4>
      <p className={css.muted} data-culprit-presence={culpritIndex === null ? 'absent' : 'present'}>{presence}</p>
      <dl className={css.facts}>
        <dt>{t('xray.contributor')}</dt>
        <dd>{t(`kind.${attribution.kind}`)} · <span className={css.code}>{attribution.sourcePlugin ?? attribution.sourceKind ?? attribution.label}</span></dd>
        <dt>{t('xray.confidence')}</dt>
        <dd>{t(`confidence.${attribution.confidence}`)}</dd>
        <dt>{t('xray.risk')}</dt>
        <dd>{attribution.risk ? <Tag tone={riskTone(attribution.risk)}>{t(`risk.${attribution.risk}`)}</Tag> : t('xray.unknownRisk')}</dd>
        {byte !== null && (
          <>
            <dt>{t('xray.boundary')}</dt>
            <dd>{t('xray.byteAt', { byte: fmt.integer(byte) })}</dd>
          </>
        )}
        {previousAttribution !== undefined && (
          <>
            <dt>{t('xray.previously')}</dt>
            <dd className={css.code}>{previousAttribution.label}</dd>
          </>
        )}
      </dl>
      {culprit.volatileVariables.length > 0 && (
        <p className={css.muted}>{t('xray.volatileVars', { vars: fmt.list(culprit.volatileVariables) })}</p>
      )}
      <p className={css.muted}>
        {fmt.labeled(t('xray.recommendation'), t(`xray.recommendation.${culprit.recommendation}`))}
      </p>
      {live !== null ? (
        <ApproveControls key={contributorKey(live)} section={live} policy={policy} pendingKeys={pendingKeys} actions={actions} onApproved={onApproved} t={t} />
      ) : sectionName !== null ? (
        <p className={css.hint}>{t(culpritIndex === null ? 'xray.culpritNotApprovableRemoved' : 'xray.culpritNotApprovableNotLive')}</p>
      ) : null}
    </section>
  )
}

interface InspectorProps {
  readonly segment: XRaySegment
  readonly isCulprit: boolean
  readonly blame: BlameReport
  readonly session: SessionCachelineView
  readonly policy: CachelinePolicyView
  readonly pendingKeys: ReadonlySet<string>
  readonly onApproved: () => void
  readonly actions: CachelineSessionActions
  readonly t: Translate
  readonly fmt: Formatter
}

function SegmentInspector({ segment, isCulprit, blame, session, policy, pendingKeys, onApproved, actions, t, fmt }: InspectorProps) {
  const { attribution } = segment
  const bytes = Math.max(0, segment.endByte - segment.startByte)
  const share = blame.nextBytes > 0 ? bytes / blame.nextBytes : 0
  const sectionName = attribution.kind === 'section' ? (attribution.sectionName ?? attribution.label) : null
  const live = sectionName === null ? null : findLiveSection(session, sectionName, attribution.sourcePlugin)
  const contributor = attribution.sourcePlugin ?? attribution.sourceKind ?? attribution.label

  return (
    <section className={css.panel} aria-label={t('xray.inspectorTitle')} data-inspector="">
      <h4 className={css.panelTitle}>
        <span className={css.code} data-inspected-label="">{attribution.label}</span>
        <Tag tone="quiet">{t(`segment.${segment.status}`)}</Tag>
        {isCulprit && <Tag tone="danger">{t('xray.culpritBadge')}</Tag>}
      </h4>
      <p className={css.muted}>
        {fmt.clauses([
          t('xray.byteRange', { start: fmt.integer(segment.startByte), end: fmt.integer(segment.endByte) }),
          fmt.plural('xray.bytes', bytes, { count: fmt.integer(bytes) }),
          t('xray.share', { percent: fmt.percent(share) }),
          fmt.plural('xray.tokens', segment.estimatedTokens, { count: fmt.tokens(segment.estimatedTokens) }),
        ])}
      </p>
      <dl className={css.facts}>
        <dt>{t('xray.contributor')}</dt>
        <dd>{t(`kind.${attribution.kind}`)} · <span className={css.code}>{contributor}</span></dd>
        <dt>{t('xray.confidence')}</dt>
        <dd>{t(`confidence.${attribution.confidence}`)}</dd>
        <dt>{t('xray.risk')}</dt>
        <dd>{attribution.risk ? <Tag tone={riskTone(attribution.risk)}>{t(`risk.${attribution.risk}`)}</Tag> : t('xray.unknownRisk')}</dd>
      </dl>
      {/* The culprit card already carries the culprit's approval; never offer it twice. */}
      {live !== null && !isCulprit && (
        <ApproveControls key={contributorKey(live)} section={live} policy={policy} pendingKeys={pendingKeys} actions={actions} onApproved={onApproved} t={t} />
      )}
    </section>
  )
}

interface ApprovalBannerProps {
  readonly last: LastApprovalInfo
  readonly policy: CachelinePolicyView
  readonly pendingKeys: ReadonlySet<string>
  readonly focusRequest: XRayFocusRequest | null
  readonly onFocusDone: () => void
  readonly onUndone: () => void
  readonly actions: CachelineSessionActions
  readonly t: Translate
  readonly fmt: Formatter
}

/** Honest about whether the approval applies: overrides only take effect in override mode. */
function ApprovalBanner({ last, policy, pendingKeys, focusRequest, onFocusDone, onUndone, actions, t, fmt }: ApprovalBannerProps) {
  const ref = useFocusTarget<HTMLDivElement>('approval', focusRequest, onFocusDone)
  const active = policy.mode === 'with-approved-overrides'
  const undoing = pendingKeys.has(actionKeyOf({ type: 'undo-approval', undoToken: last.undoToken }))
  const switching = pendingKeys.has(actionKeyOf({ type: 'set-mode', mode: 'with-approved-overrides' }))
  const undo = async (): Promise<void> => {
    const result = await actions.undoApproval()
    if (result.ok) onUndone()
  }
  return (
    <div ref={ref} tabIndex={-1} className={css.banner} data-tone={active ? 'success' : 'warning'} role="status" data-approval-banner="">
      <span className={css.bannerText}>
        {fmt.clauses([
          t('xray.approvedBar', { name: last.sectionName }),
          t(active ? 'xray.approvedNextTurn' : 'xray.approvedInactive'),
        ])}
      </span>
      {!active && (
        <Button
          variant="outline"
          size="sm"
          icon={busyIcon(switching)}
          aria-busy={switching || undefined}
          disabled={switching}
          onClick={() => void actions.setMode('with-approved-overrides')}
        >
          {t('xray.switchMode')}
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        icon={busyIcon(undoing)}
        aria-busy={undoing || undefined}
        disabled={undoing}
        onClick={() => void undo()}
      >
        {t('xray.undo')}
      </Button>
      <button type="button" className={css.iconButton} aria-label={t('drawer.dismiss')} onClick={actions.dismissApproval}>
        <IconCloseOutlineRegular size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

function ApprovedRules({ session, policy, pendingKeys, focusRequest, onFocusDone, actions, t }: Pick<XRayTabProps,
  'session' | 'policy' | 'pendingKeys' | 'focusRequest' | 'onFocusDone' | 'actions' | 't'>) {
  const headingRef = useFocusTarget<HTMLHeadingElement>('approved', focusRequest, onFocusDone)
  const headingId = useId()
  const rules = useMemo(() => describeApprovedRules(policy, session), [policy, session])
  const inactive = policy.mode !== 'with-approved-overrides'
  return (
    <section className={css.section} aria-labelledby={headingId}>
      <h3 id={headingId} ref={headingRef} tabIndex={-1} className={css.sectionTitle}>{t('xray.approvedTitle')}</h3>
      {rules.length === 0 ? (
        <p className={css.hint}>{t('xray.approvedEmpty')}</p>
      ) : (
        <>
          {inactive && <p className={css.hint}>{t('xray.rulesInactiveHint')}</p>}
          <ul className={css.chips}>
            {rules.map(({ rule, inactive: ruleInactive, needsReview }) => {
              const pending = pendingKeys.has(actionKeyOf({ type: 'revoke-dynamic-section', sectionName: rule.sectionName, sourcePlugin: rule.sourcePlugin ?? null }))
              return (
                <li key={JSON.stringify([rule.sectionName, rule.sourcePlugin ?? null])} className={css.chip} data-rule={rule.sectionName}>
                  <span className={css.code}>{rule.sectionName}</span>
                  {rule.sourcePlugin != null && <span className={css.chipMeta}>{rule.sourcePlugin}</span>}
                  <Tag tone={riskTone(rule.approvedRiskLevel)}>{t(`risk.${rule.approvedRiskLevel}`)}</Tag>
                  {ruleInactive && <Tag tone="quiet">{t('xray.ruleInactive')}</Tag>}
                  {needsReview && <Tag tone="warning">{t('xray.ruleNeedsReview')}</Tag>}
                  <button
                    type="button"
                    className={css.iconButton}
                    aria-label={t('xray.revokeAria', { name: rule.sectionName })}
                    disabled={pending}
                    onClick={() => void actions.revokeRule(rule)}
                  >
                    <IconCloseOutlineRegular size={12} aria-hidden="true" />
                  </button>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </section>
  )
}

function CompilerSection({ session, policy, actions, t, fmt }: Pick<XRayTabProps, 'session' | 'policy' | 'actions' | 't' | 'fmt'>) {
  const ids = useId()
  const sections = session.latestSections
  const breakpoints = session.latestBreakpoints
  return (
    <section className={css.section} aria-labelledby={`${ids}-compiler`}>
      <h3 id={`${ids}-compiler`} className={css.sectionTitle}>{t('xray.compilerTitle')}</h3>
      <SegmentedControl
        id={`${ids}-mode`}
        label={t('xray.modeLabel')}
        value={policy.mode}
        options={MODES.map((mode) => ({ value: mode, label: t(`xray.mode.${mode}`) }))}
        onChange={(mode) => void actions.setMode(mode)}
        className={css.segmented}
      />
      <Switch
        checked={policy.preserveSuffixPrecedence}
        onChange={(value) => void actions.setPreserveSuffix(value)}
        label={t('xray.preserveSuffix')}
      />
      <h4 className={css.zoneTitle}>{t('xray.sectionsTitle')}</h4>
      {sections.length === 0 ? (
        <p className={css.hint}>{t('xray.noSections')}</p>
      ) : (
        ZONES.map((zone) => {
          const inZone = sections.filter((section) => section.zone === zone)
          if (inZone.length === 0) return null
          return (
            <div key={zone} data-zone={zone}>
              <h5 className={css.zoneTitle}>{t('xray.zoneCount', { zone: t(`zone.${zone}`), count: fmt.integer(inZone.length) })}</h5>
              <ul className={css.list}>
                {inZone.map((section) => (
                  <li key={`${section.originalIndex}:${section.name}`} className={css.listItem}>
                    <span className={css.listItemName} title={section.name}>{section.name}</span>
                    {section.sourcePlugin !== undefined && <span className={css.hint}>{section.sourcePlugin}</span>}
                    <span className={css.hint}>{fmt.bytes(section.endByte - section.startByte)}</span>
                    <Tag tone={riskTone(section.risk.level)}>{t(`risk.${section.risk.level}`)}</Tag>
                  </li>
                ))}
              </ul>
            </div>
          )
        })
      )}
      <h4 className={css.zoneTitle}>{t('xray.breakpointsTitle')}</h4>
      {breakpoints.length > 0 ? (
        <ul className={css.list}>
          {breakpoints.map((breakpoint) => (
            <li key={`${breakpoint.target}:${breakpoint.index}`} className={css.listItem}>
              <span className={css.listItemName}>
                {breakpoint.target === 'tool'
                  ? t('xray.breakpointTool', { name: breakpoint.name })
                  : t('xray.breakpointSection', { name: breakpoint.name, byte: fmt.integer(breakpoint.endByte) })}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className={css.hint}>
          {session.profile?.breakpointStyle === 'implicit-prefix' ? t('xray.implicitBreakpoints') : t('xray.noBreakpoints')}
        </p>
      )}
    </section>
  )
}

export function XRayTab(props: XRayTabProps) {
  const { session, policy, selection, lastApproval, approvalNotice, pendingKeys, focusRequest, requestFocus, onFocusDone, announce, actions, t, fmt } = props
  const barTitleId = useId()
  const blame = session.latestBlame
  const drift = session.latestToolDrift
  const culpritIndex = useMemo(() => findCulpritSegmentIndex(blame), [blame])
  const current = blame !== null && selection?.generation === blame.generation ? selection : null
  const pinned = current?.pinnedIndex ?? null
  const hovered = current?.hoveredIndex ?? null
  // A pinned segment stays inspected; hovering previews only while nothing is pinned.
  const inspectedIndex = pinned ?? hovered
  const inspected = inspectedIndex === null ? null : (blame?.segments[inspectedIndex] ?? null)
  const providerHit = blame !== null ? blame.providerHitRate : session.ledger.latestTurnHitRate
  const onApproved = (): void => requestFocus('approval')
  const onUndone = (): void => requestFocus('approved')

  const locateCulprit = (): void => {
    if (blame?.culprit == null) return
    const label = blame.culprit.attribution.label
    if (culpritIndex !== null) {
      actions.setPinned(blame.generation, culpritIndex)
      requestFocus('pinned')
      announce(t('xray.locatedCulprit', { label }))
    } else {
      requestFocus('culprit')
      announce(t('xray.locatedRemovedCulprit', { label }))
    }
  }

  return (
    <div className={css.tab}>
      <section className={css.section} aria-label={t('tab.xray')}>
        <div className={css.tiles}>
          <MetricTile
            metric="provider"
            title={t('xray.providerHit')}
            value={providerHit === null ? t('pill.unreported') : t('pill.percent', { rate: fmt.percent(providerHit) })}
            unreported={providerHit === null}
            caption={t('xray.providerHitCaption')}
          />
          <MetricTile
            metric="local"
            title={t('xray.localMatch')}
            value={blame === null ? '—' : t('pill.percent', { rate: fmt.percent(blame.localPrefixMatchRatio) })}
            unreported={blame === null}
            caption={t('xray.localMatchCaption')}
          />
        </div>
        {blame !== null && (
          <p className={css.muted}>
            {fmt.clauses([
              fmt.plural('xray.wastedTokens', blame.estimatedWastedTokens, { tokens: fmt.tokens(blame.estimatedWastedTokens) }),
              blame.estimatedWastedUsd === null
                ? t('xray.unpricedUnverified')
                : t('xray.wastedUsd', { amount: fmt.usd(blame.estimatedWastedUsd) }),
            ])}
          </p>
        )}
        {blame !== null && !blame.sameRoute && (
          <div className={css.banner} data-tone="warning" role="status">
            <span className={css.bannerText}>{t('xray.routeChanged')}</span>
          </div>
        )}
        {drift?.hasDrift === true && <ToolDriftAlert drift={drift} t={t} fmt={fmt} />}
      </section>

      {blame === null ? (
        <p className={css.empty}>{t('xray.needTwoTurns')}</p>
      ) : (
        <section className={css.section} aria-labelledby={barTitleId}>
          <div className={css.sectionHeader}>
            <h3 id={barTitleId} className={css.sectionTitle}>{t('xray.barTitle')}</h3>
            <Button variant="outline" size="sm" disabled={blame.culprit === null} onClick={locateCulprit}>
              {t('xray.locateCulprit')}
            </Button>
          </div>
          <XRayBar
            segments={blame.segments}
            totalBytes={blame.nextBytes}
            firstDifferenceByte={blame.firstDifferenceByte}
            culpritSegmentIndex={culpritIndex}
            pinnedIndex={pinned}
            hoveredIndex={hovered}
            onHover={(index) => actions.setHovered(blame.generation, index)}
            onPin={(index) => actions.setPinned(blame.generation, index)}
            focusPinnedRequest={focusRequest?.target === 'pinned' ? focusRequest.nonce : undefined}
            onFocusRequestDone={onFocusDone}
            t={t}
            fmt={fmt}
          />
          {inspected === null || inspectedIndex === null ? (
            <p className={css.hint}>{t('xray.selectHint')}</p>
          ) : (
            <SegmentInspector
              segment={inspected}
              isCulprit={blame.culprit !== null && sameContributor(inspected.attribution, blame.culprit.attribution)}
              blame={blame}
              session={session}
              policy={policy}
              pendingKeys={pendingKeys}
              onApproved={onApproved}
              actions={actions}
              t={t}
              fmt={fmt}
            />
          )}
          {blame.culprit !== null && (
            <CulpritCard
              blame={blame}
              culpritIndex={culpritIndex}
              session={session}
              policy={policy}
              pendingKeys={pendingKeys}
              focusRequest={focusRequest}
              onFocusDone={onFocusDone}
              onApproved={onApproved}
              actions={actions}
              t={t}
              fmt={fmt}
            />
          )}
        </section>
      )}

      {lastApproval !== null && (
        <ApprovalBanner
          last={lastApproval}
          policy={policy}
          pendingKeys={pendingKeys}
          focusRequest={focusRequest}
          onFocusDone={onFocusDone}
          onUndone={onUndone}
          actions={actions}
          t={t}
          fmt={fmt}
        />
      )}
      {approvalNotice !== null && (
        <div className={css.banner} role="status" data-approval-notice="">
          <span className={css.bannerText}>{approvalNotice}</span>
          <button type="button" className={css.iconButton} aria-label={t('drawer.dismiss')} onClick={actions.dismissApprovalNotice}>
            <IconCloseOutlineRegular size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      <ApprovedRules
        session={session}
        policy={policy}
        pendingKeys={pendingKeys}
        focusRequest={focusRequest}
        onFocusDone={onFocusDone}
        actions={actions}
        t={t}
      />

      <CompilerSection session={session} policy={policy} actions={actions} t={t} fmt={fmt} />
    </div>
  )
}
