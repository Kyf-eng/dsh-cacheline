import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  KeepaliveCircuitStatus,
  KeepaliveConfig,
  LedgerSummary,
  LedgerUsageTotals,
  ProviderProfileOverride,
  TtlKind,
} from '@dsh-cacheline/core'
import {
  Button,
  Checkbox,
  DisclosureRow,
  Input,
  Modal,
  SegmentedControl,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook, Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { CachelinePolicyView, SessionCachelineView } from '../../../shared/protocol.js'
import type { Formatter } from '../../format.js'
import type { CachelineSessionActions, LedgerResetTarget } from '../../inject.js'
import { actionKeyOf } from '../../optimistic.js'
import {
  emptyOverrideDraft,
  hasUnverifiedCustomPricing,
  isSessionLocked,
  KEEPALIVE_CONFIG_KEYS,
  keepaliveDraftFrom,
  overrideToDraft,
  validateKeepaliveDraft,
  validateProviderOverrides,
  type KeepaliveConfigKey,
  type KeepaliveDraft,
  type PricingDraft,
  type ProviderOverrideDraft,
  type ProviderOverrideField,
  type TriState,
} from '../../selectors.js'
import type { DispatchResult } from '../../store.js'
import type { KeepaliveSettingsDraft, LedgerScope, OverridesDraft } from '../../ui-store.js'
import { Countdown } from '../Countdown.js'
import css from '../XRayDrawer.module.css'
import { busyIcon } from './XRayTab.js'

export type LockPreset = '15m' | '30m' | '1h' | 'inf'

export const LOCK_PRESETS: Readonly<Record<LockPreset, number | null>> = {
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  inf: null,
}

const PRESET_LABEL_KEYS: Readonly<Record<LockPreset, string>> = {
  '15m': 'keepalive.preset15m',
  '30m': 'keepalive.preset30m',
  '1h': 'keepalive.preset1h',
  inf: 'keepalive.presetInf',
}

const CIRCUIT_TONE: Readonly<Record<KeepaliveCircuitStatus, 'success' | 'danger' | 'warning'>> = {
  closed: 'success',
  open: 'danger',
  'half-open': 'warning',
}

const TTL_KINDS: readonly TtlKind[] = ['sliding', 'long-opaque', 'unknown']
const TRI_STATES: readonly TriState[] = ['inherit', 'clear', 'set']
const PRICING_FIELDS = ['inputRate', 'outputRate', 'cacheReadRate', 'cacheWriteRate'] as const satisfies readonly (keyof PricingDraft)[]
const PRICING_LABEL_KEYS: Readonly<Record<keyof PricingDraft, string>> = {
  inputRate: 'ledger.input',
  outputRate: 'ledger.output',
  cacheReadRate: 'ledger.cacheRead',
  cacheWriteRate: 'ledger.cacheWrite',
}

/** The host rejects a stale `expectedPolicyRevision` with this message. */
const CONFLICT_RE = /changed concurrently|refresh settings/i

export interface KeepaliveLedgerTabProps {
  readonly session: SessionCachelineView
  readonly policy: CachelinePolicyView
  readonly policyRevision: number
  readonly globalLedger: LedgerSummary
  readonly ledgerScope: LedgerScope
  readonly pendingKeys: ReadonlySet<string>
  readonly settingsOpen: boolean
  readonly keepaliveDraft: KeepaliveSettingsDraft | null
  readonly overridesDraft: OverridesDraft | null
  readonly useClock: SnapshotSelectorHook<number>
  readonly actions: CachelineSessionActions
  readonly t: Translate
  readonly fmt: Formatter
}

function TtlSection({ session, useClock, t, fmt }: Pick<KeepaliveLedgerTabProps, 'session' | 'useClock' | 't' | 'fmt'>) {
  const ids = useId()
  const { evaluation } = session
  let body
  if (session.isGenerating) {
    body = <p className={css.muted}>{t('keepalive.generatingNote')}</p>
  } else if (session.profile?.ttlKind === 'long-opaque') {
    body = <p className={css.muted}>{t('keepalive.opaqueNote')}</p>
  } else if (evaluation.expiresAtMs === null) {
    body = <p className={css.muted}>{t('keepalive.unknownNote')}</p>
  } else {
    body = (
      <div className={css.row}>
        <span className={css.hint}>{t('keepalive.expiresIn')}</span>
        <Countdown
          useClock={useClock}
          targetMs={evaluation.expiresAtMs}
          expiredLabel={t('pill.expired')}
          className={css.countdown}
        />
        {evaluation.dueAtMs !== null && (
          <Countdown useClock={useClock} targetMs={evaluation.dueAtMs}>
            {(remainingMs) => remainingMs !== null && remainingMs > 0
              ? <span className={css.hint} role="timer">{t('keepalive.dueIn', { time: fmt.countdown(remainingMs) })}</span>
              : null}
          </Countdown>
        )}
      </div>
    )
  }

  return (
    <section className={css.section} aria-labelledby={`${ids}-title`}>
      <h3 id={`${ids}-title`} className={css.sectionTitle}>{t('keepalive.ttlTitle')}</h3>
      {body}
      <div className={css.row}>
        {evaluation.eligible
          ? <Tag tone="success">{t('keepalive.armed')}</Tag>
          : evaluation.reason !== null && (
            <span className={css.muted}>{t('keepalive.blocked', { reason: t(`reason.${evaluation.reason}`) })}</span>
          )}
      </div>
    </section>
  )
}

/**
 * Presets only choose a duration; the Switch engages/stops the lock and "Renew" re-applies the chosen
 * duration while locked (rc.5 `SegmentedControl` ignores clicks on the selected option, so a preset
 * click can never be the renewal path). Lock state is evaluated against the shared server clock.
 */
function LockSection({ session, pendingKeys, useClock, actions, t, fmt }: Pick<KeepaliveLedgerTabProps,
  'session' | 'pendingKeys' | 'useClock' | 'actions' | 't' | 'fmt'>) {
  const ids = useId()
  const lock = session.overtimeLock
  const selectLocked = useCallback((nowMs: number) => isSessionLocked(session, nowMs), [session])
  const locked = useClock(selectLocked)
  const expired = !locked && lock !== null && lock.enabled && lock.expiresAtMs !== undefined
  const [preset, setPreset] = useState<LockPreset>(() => (locked && lock?.expiresAtMs === undefined ? 'inf' : '30m'))
  const busy = pendingKeys.has(actionKeyOf({ type: 'set-overtime-lock', sessionId: session.sessionId, enabled: true }))

  let status: ReactNode
  if (locked && lock?.expiresAtMs !== undefined) {
    status = (
      <Countdown useClock={useClock} targetMs={lock.expiresAtMs}>
        {(remainingMs) => (
          <span className={css.muted} role="timer">{t('keepalive.lockRemaining', { time: fmt.countdown(remainingMs ?? 0) })}</span>
        )}
      </Countdown>
    )
  } else if (locked) {
    status = <span className={css.muted}>{t('keepalive.lockForever')}</span>
  } else {
    status = <span className={css.muted} data-lock-state={expired ? 'expired' : 'off'}>{t(expired ? 'keepalive.lockExpired' : 'keepalive.lockOff')}</span>
  }

  return (
    <section className={css.section} aria-labelledby={`${ids}-title`}>
      <div className={css.sectionHeader}>
        <h3 id={`${ids}-title`} className={css.sectionTitle}>{t('keepalive.overtimeLock')}</h3>
        <Switch
          checked={locked}
          label={t('keepalive.overtimeLock')}
          onChange={(on) => void actions.setOvertimeLock(on, on ? LOCK_PRESETS[preset] : null)}
        />
      </div>
      <p className={css.hint}>{t('keepalive.overtimeLockHint')}</p>
      <SegmentedControl
        id={`${ids}-preset`}
        label={t('keepalive.lockDuration')}
        value={preset}
        options={(Object.keys(LOCK_PRESETS) as LockPreset[]).map((value) => ({ value, label: t(PRESET_LABEL_KEYS[value]) }))}
        onChange={setPreset}
        className={css.segmented}
      />
      <div className={css.row}>
        {status}
        {locked && (
          <Button
            variant="outline"
            size="sm"
            icon={busyIcon(busy)}
            aria-busy={busy || undefined}
            disabled={busy}
            onClick={() => void actions.setOvertimeLock(true, LOCK_PRESETS[preset])}
          >
            {t('keepalive.lockRenew', { duration: t(PRESET_LABEL_KEYS[preset]) })}
          </Button>
        )}
      </div>
    </section>
  )
}

function ProbeSection({ session, policy, pendingKeys, actions, t, fmt }: Pick<KeepaliveLedgerTabProps,
  'session' | 'policy' | 'pendingKeys' | 'actions' | 't' | 'fmt'>) {
  const ids = useId()
  const probe = session.manualProbe
  const cost = probe.eligible ? (probe.economics?.nextProbeCostUsd ?? null) : null
  const probing = pendingKeys.has(actionKeyOf({ type: 'trigger-keepalive', sessionId: session.sessionId }))
  const resetting = pendingKeys.has(actionKeyOf({ type: 'reset-circuit', sessionId: session.sessionId }))
  const status = session.evaluation.circuitStatus
  const blockedId = `${ids}-blocked`
  const blockedReason = probe.reason === 'allowed' ? t('keepalive.probeUnavailable') : t(`reason.${probe.reason}`)
  return (
    <section className={css.section} aria-labelledby={`${ids}-title`} data-probe-section="">
      <h3 id={`${ids}-title`} className={css.sectionTitle}>{t('keepalive.probeTitle')}</h3>
      <div className={css.row}>
        <Button
          variant="outline"
          size="sm"
          icon={busyIcon(probing)}
          aria-busy={probing || undefined}
          aria-describedby={probe.eligible ? undefined : blockedId}
          disabled={probing || !probe.eligible}
          onClick={() => void actions.triggerKeepalive()}
        >
          {cost === null ? t('keepalive.triggerNow') : t('keepalive.triggerCost', { amount: fmt.usd(cost) })}
        </Button>
        <span className={css.hint}>
          {t('keepalive.consecutive', {
            count: fmt.integer(session.evaluation.consecutiveCount),
            max: fmt.integer(policy.keepaliveConfig.maxConsecutiveKeepalives),
          })}
        </span>
      </div>
      {!probe.eligible && (
        <p id={blockedId} className={css.muted} data-probe-blocked={probe.reason}>
          {t('keepalive.probeBlocked', { reason: blockedReason })}
        </p>
      )}
      <div className={css.row}>
        <span className={css.muted}>{t('keepalive.circuit')}</span>
        <Tag tone={CIRCUIT_TONE[status]}>{t(`keepalive.circuit.${status}`)}</Tag>
        {status !== 'closed' && (
          <Button
            variant="ghost"
            size="sm"
            icon={busyIcon(resetting)}
            aria-busy={resetting || undefined}
            disabled={resetting}
            onClick={() => void actions.resetCircuit()}
          >
            {t('keepalive.resetCircuit')}
          </Button>
        )}
      </div>
      <p className={css.hint}>
        {session.lastProbeAtMs === null
          ? t('keepalive.noProbeYet')
          : t('keepalive.lastProbe', { time: fmt.clockTime(session.lastProbeAtMs) })}
      </p>
      {session.lastProbeError !== null && (
        <p className={css.fieldError}>{t('keepalive.lastProbeError', { error: session.lastProbeError })}</p>
      )}
    </section>
  )
}

/** Label, control and error wired with `htmlFor`/`aria-describedby` so errors never leak into the label. */
function Field(props: {
  readonly label: string
  readonly error: string | null
  readonly children: (id: string, describedBy: string | undefined) => ReactNode
}) {
  const id = useId()
  const errorId = `${id}-error`
  return (
    <div className={css.field}>
      <label htmlFor={id}>{props.label}</label>
      {props.children(id, props.error === null ? undefined : errorId)}
      {props.error !== null && <span id={errorId} className={css.fieldError}>{props.error}</span>}
    </div>
  )
}

function usageCell(value: number | null, t: Translate, fmt: Formatter) {
  return value === null
    ? <td data-unreported="true">{t('ledger.notReported')}</td>
    : <td>{fmt.tokens(value)}</td>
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

function sessionName(session: SessionCachelineView): string {
  const route = session.model ?? session.provider
  const id = session.sessionId.length > 10 ? `${session.sessionId.slice(0, 8)}…` : session.sessionId
  return route ? `${route} · ${id}` : id
}

function LedgerSection({ session, globalLedger, ledgerScope, pendingKeys, actions, t, fmt }: Pick<KeepaliveLedgerTabProps,
  'session' | 'globalLedger' | 'ledgerScope' | 'pendingKeys' | 'actions' | 't' | 'fmt'>) {
  const ids = useId()
  // The target is captured when the confirmation opens, never re-read at confirm time.
  const [confirm, setConfirm] = useState<{ readonly target: LedgerResetTarget; readonly name: string | null } | null>(null)
  const ledger = ledgerScope === 'global' ? globalLedger : session.ledger
  const resetKey = actionKeyOf(ledgerScope === 'global' ? { type: 'reset-ledger' } : { type: 'reset-ledger', sessionId: session.sessionId })
  const net = ledger.netSavingsUsd

  const open = (): void => setConfirm(ledgerScope === 'global'
    ? { target: { scope: 'all', sessionId: null }, name: null }
    : { target: { scope: 'session', sessionId: session.sessionId }, name: sessionName(session) })

  return (
    <section className={css.section} aria-labelledby={`${ids}-title`}>
      <div className={css.sectionHeader}>
        <h3 id={`${ids}-title`} className={css.sectionTitle}>{t('ledger.title')}</h3>
        <SegmentedControl
          id={`${ids}-scope`}
          label={t('ledger.scopeLabel')}
          value={ledgerScope}
          options={[
            { value: 'session', label: t('ledger.scopeSession') },
            { value: 'global', label: t('ledger.scopeGlobal') },
          ]}
          onChange={(scope) => actions.setLedgerScope(scope)}
          className={css.segmented}
        />
      </div>
      <dl className={css.money}>
        <dt>{t('ledger.readDiscount')}</dt>
        <dd>{fmt.usd(ledger.readDiscountUsd)}</dd>
        <dt>{t('ledger.writePremium')}</dt>
        <dd>{fmt.usd(ledger.writePremiumUsd)}</dd>
        <dt>{t('ledger.keepaliveSpend')}</dt>
        <dd>{fmt.usd(ledger.keepaliveSpendUsd)}</dd>
        <dt className={css.moneyTotal}>{t('ledger.netSavings')}</dt>
        <dd className={css.moneyTotal} data-ledger-net={net === null ? 'undetermined' : 'known'}>
          {net === null ? t('ledger.undetermined') : fmt.usd(net)}
        </dd>
      </dl>
      {net === null && (
        <div className={css.partial} role="note">
          <p>{t('ledger.partialSubtotal', { amount: fmt.usd(ledger.accountedNetSavingsUsd) })}</p>
          {ledger.unreportedTurns > 0 && <p>{fmt.plural('ledger.unreportedNote', ledger.unreportedTurns, { count: fmt.integer(ledger.unreportedTurns) })}</p>}
          {ledger.unpricedTurns > 0 && <p>{fmt.plural('ledger.unpricedNote', ledger.unpricedTurns, { count: fmt.integer(ledger.unpricedTurns) })}</p>}
          {ledger.unpricedProbes > 0 && <p>{fmt.plural('ledger.unpricedProbesNote', ledger.unpricedProbes, { count: fmt.integer(ledger.unpricedProbes) })}</p>}
        </div>
      )}
      <div className={css.tableScroll} role="region" aria-labelledby={`${ids}-caption`} tabIndex={0}>
        <table className={css.table}>
          <caption id={`${ids}-caption`}>{t('ledger.tableCaption')}</caption>
          <thead>
            <tr>
              <td />
              <th scope="col">{t('ledger.input')}</th>
              <th scope="col">{t('ledger.output')}</th>
              <th scope="col">{t('ledger.cacheRead')}</th>
              <th scope="col">{t('ledger.cacheWrite')}</th>
            </tr>
          </thead>
          <tbody>
            <UsageRow label={t('ledger.turns', { count: fmt.integer(ledger.turns) })} usage={ledger.turnUsage} t={t} fmt={fmt} />
            <UsageRow label={t('ledger.probes', { count: fmt.integer(ledger.probes) })} usage={ledger.probeUsage} t={t} fmt={fmt} />
          </tbody>
        </table>
      </div>
      <div className={css.row}>
        <Button variant="ghost" size="sm" disabled={pendingKeys.has(resetKey)} onClick={open}>
          {t('ledger.reset')}
        </Button>
      </div>
      <Modal
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={t('ledger.resetConfirmTitle')}
        closeLabel={t('ledger.cancel')}
        tone="warning"
        description={confirm === null || confirm.target.scope === 'all'
          ? t('ledger.resetConfirmGlobal')
          : t('ledger.resetConfirmSession', { session: confirm.name ?? confirm.target.sessionId })}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>{t('ledger.cancel')}</Button>
            <Button
              variant="primary"
              onClick={() => {
                if (confirm === null) return
                setConfirm(null)
                void actions.resetLedger(confirm.target)
              }}
            >
              {t('ledger.confirm')}
            </Button>
          </>
        )}
      />
    </section>
  )
}

function ConflictBanner({ onReload, t }: { readonly onReload: () => void; readonly t: Translate }) {
  return (
    <div className={css.banner} data-tone="warning" role="alert" data-settings-conflict="">
      <span className={css.bannerText}>{t('config.conflict')}</span>
      <Button variant="outline" size="sm" onClick={onReload}>{t('config.reloadLatest')}</Button>
    </div>
  )
}

const isConflict = (outcome: DispatchResult, submittedBase: number, latestBase: number): boolean =>
  !outcome.ok && (CONFLICT_RE.test(outcome.error ?? '') || submittedBase !== latestBase)

interface KeepaliveConfigFormProps {
  readonly config: KeepaliveConfig
  readonly policyRevision: number
  readonly draft: KeepaliveSettingsDraft | null
  readonly busy: boolean
  readonly onDraftChange: (draft: KeepaliveSettingsDraft | null) => void
  readonly onSave: (patch: Partial<KeepaliveConfig>, expectedPolicyRevision: number) => Promise<DispatchResult>
  readonly t: Translate
}

/**
 * Dirty-protected: untouched fields follow live snapshots, edited ones are owned by the draft (kept in
 * the UI store, so collapsing or switching tabs keeps them). A concurrent change to an edited field is
 * a conflict; unrelated policy changes only rebase `expectedPolicyRevision`.
 */
export function KeepaliveConfigForm({ config, policyRevision, draft, busy, onDraftChange, onSave, t }: KeepaliveConfigFormProps) {
  const ids = useId()
  const [saveConflict, setSaveConflict] = useState(false)
  const latest = useRef({ draft, policyRevision })
  latest.current = { draft, policyRevision }

  const values = useMemo<KeepaliveDraft>(() => {
    const fresh = keepaliveDraftFrom(config)
    if (draft === null) return fresh
    const merged = { ...fresh } as Record<KeepaliveConfigKey, string>
    for (const key of draft.dirty) merged[key] = draft.values[key]
    return merged
  }, [config, draft])
  const conflict = saveConflict || (draft !== null && draft.dirty.some((key) => draft.baseValues[key] !== config[key]))

  useEffect(() => {
    if (draft !== null && !conflict && draft.basePolicyRevision !== policyRevision) {
      onDraftChange({ ...draft, basePolicyRevision: policyRevision })
    }
  }, [draft, conflict, policyRevision, onDraftChange])

  const result = useMemo(() => validateKeepaliveDraft(values, config), [values, config])
  const changedKeys = result.ok ? Object.keys(result.patch).length : 0

  const edit = (key: KeepaliveConfigKey, value: string): void => {
    const base: KeepaliveSettingsDraft = draft
      ?? { values: keepaliveDraftFrom(config), dirty: [], basePolicyRevision: policyRevision, baseValues: {}, version: 0 }
    onDraftChange({
      ...base,
      values: { ...base.values, [key]: value },
      dirty: base.dirty.includes(key) ? base.dirty : [...base.dirty, key],
      baseValues: key in base.baseValues ? base.baseValues : { ...base.baseValues, [key]: config[key] },
      version: base.version + 1,
    })
  }
  const reload = (): void => {
    setSaveConflict(false)
    onDraftChange(null)
  }
  const save = async (): Promise<void> => {
    if (!result.ok || changedKeys === 0 || draft === null) return
    const submitted = { version: draft.version, base: draft.basePolicyRevision, values, patch: result.patch }
    const outcome = await onSave(result.patch, submitted.base)
    if (outcome.superseded) return
    const current = latest.current.draft
    if (outcome.ok) {
      if (current === null || current.version === submitted.version) {
        onDraftChange(null)
        return
      }
      // Only reconcile what was submitted: later edits stay dirty against the newly saved values.
      const dirty = current.dirty.filter((key) => current.values[key] !== submitted.values[key])
      const baseValues: Partial<Record<KeepaliveConfigKey, number>> = {}
      for (const key of dirty) baseValues[key] = submitted.patch[key] ?? current.baseValues[key]
      onDraftChange(dirty.length === 0 ? null : { ...current, dirty, baseValues, basePolicyRevision: latest.current.policyRevision })
    } else if (isConflict(outcome, submitted.base, latest.current.policyRevision)) {
      setSaveConflict(true)
    }
  }

  return (
    <form
      className={css.form}
      aria-labelledby={`${ids}-title`}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <h3 id={`${ids}-title`} className={css.sectionTitle}>{t('config.keepaliveTitle')}</h3>
      {conflict && <ConflictBanner onReload={reload} t={t} />}
      <div className={css.fields}>
        {KEEPALIVE_CONFIG_KEYS.map((key) => {
          const error = result.ok ? undefined : result.errors[key]
          return (
            <Field key={key} label={t(`config.field.${key}`)} error={error === undefined ? null : t(`config.error.${error}`)}>
              {(id, describedBy) => (
                <Input
                  id={id}
                  name={key}
                  inputMode="decimal"
                  value={values[key]}
                  readOnly={busy}
                  aria-invalid={error !== undefined}
                  aria-describedby={describedBy}
                  onChange={(event) => edit(key, event.currentTarget.value)}
                />
              )}
            </Field>
          )
        })}
      </div>
      <div className={css.row}>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          icon={busyIcon(busy)}
          aria-busy={busy || undefined}
          disabled={busy || conflict || !result.ok || changedKeys === 0}
        >
          {t('config.save')}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || draft === null} onClick={reload}>{t('config.revert')}</Button>
      </div>
    </form>
  )
}

interface ProviderOverridesEditorProps {
  readonly overrides: readonly ProviderProfileOverride[]
  readonly policyRevision: number
  readonly draft: OverridesDraft | null
  readonly busy: boolean
  readonly onDraftChange: (draft: OverridesDraft | null) => void
  readonly onSave: (overrides: readonly ProviderProfileOverride[], expectedPolicyRevision: number) => Promise<DispatchResult>
  readonly t: Translate
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

export function ProviderOverridesEditor({ overrides, policyRevision, draft, busy, onDraftChange, onSave, t }: ProviderOverridesEditorProps) {
  const ids = useId()
  const [saveConflict, setSaveConflict] = useState(false)
  // Only a row the user just marked verified announces its spending warning; existing ones stay quiet.
  const [alertKey, setAlertKey] = useState<string | null>(null)
  const latest = useRef({ draft, policyRevision })
  latest.current = { draft, policyRevision }

  // Rows derived from the host list keep index-based keys, so re-renders never remount inputs.
  const synced = useMemo(() => overrides.map((override, index) => overrideToDraft(override, `host-${index}`)), [overrides])
  const rows = draft?.rows ?? synced
  const conflict = saveConflict || (draft !== null && !sameJson(draft.baseOverrides, overrides))

  useEffect(() => {
    if (draft !== null && !conflict && draft.basePolicyRevision !== policyRevision) {
      onDraftChange({ ...draft, basePolicyRevision: policyRevision })
    }
  }, [draft, conflict, policyRevision, onDraftChange])

  const result = useMemo(() => validateProviderOverrides(rows), [rows])

  const change = (mutate: (rows: readonly ProviderOverrideDraft[], nextKey: () => string) => readonly ProviderOverrideDraft[]): void => {
    const base: OverridesDraft = draft
      ?? { rows: synced, basePolicyRevision: policyRevision, baseOverrides: overrides, nextKey: 0, version: 0 }
    let nextKey = base.nextKey
    const next = mutate(base.rows, () => `new-${nextKey++}`)
    onDraftChange({ ...base, rows: next, nextKey, version: base.version + 1 })
  }
  const update = (key: string, patch: Partial<ProviderOverrideDraft>): void =>
    change((list) => list.map((row) => (row.key === key ? { ...row, ...patch } : row)))
  const move = (index: number, delta: -1 | 1): void => change((list) => {
    const target = index + delta
    if (target < 0 || target >= list.length) return list
    const next = [...list]
    const [row] = next.splice(index, 1)
    next.splice(target, 0, row!)
    return next
  })
  const reload = (): void => {
    setSaveConflict(false)
    setAlertKey(null)
    onDraftChange(null)
  }
  const save = async (): Promise<void> => {
    if (!result.ok || draft === null) return
    const submitted = { version: draft.version, base: draft.basePolicyRevision, overrides: result.overrides }
    const outcome = await onSave(result.overrides, submitted.base)
    if (outcome.superseded) return
    const current = latest.current.draft
    if (outcome.ok) {
      setAlertKey(null)
      if (current === null || current.version === submitted.version) onDraftChange(null)
      else onDraftChange({ ...current, baseOverrides: submitted.overrides, basePolicyRevision: latest.current.policyRevision })
    } else if (isConflict(outcome, submitted.base, latest.current.policyRevision)) {
      setSaveConflict(true)
    }
  }

  return (
    <div className={css.form} role="group" aria-labelledby={`${ids}-title`}>
      <h3 id={`${ids}-title`} className={css.sectionTitle}>{t('config.overridesTitle')}</h3>
      {conflict && <ConflictBanner onReload={reload} t={t} />}
      <p className={css.hint}>{t('config.patternHint')}</p>
      {rows.length === 0 && <p className={css.hint}>{t('config.overridesEmpty')}</p>}
      {rows.map((row, index) => {
        const errors = result.ok ? undefined : result.errors[row.key]
        const errorText = (field: ProviderOverrideField): string | null => {
          const code = errors?.[field]
          return code === undefined ? null : t(`config.error.${code}`)
        }
        const label = t('config.overrideRow', { index: index + 1 })
        const unverified = hasUnverifiedCustomPricing(row)
        return (
          <fieldset key={row.key} className={css.override} aria-label={label} disabled={busy}>
            <legend>{label}</legend>
            <div className={css.fields}>
              <Field label={t('config.override.provider')} error={errorText('provider')}>
                {(id) => <Input id={id} value={row.provider} placeholder="*" onChange={(event) => update(row.key, { provider: event.currentTarget.value })} />}
              </Field>
              <Field label={t('config.override.model')} error={errorText('model')}>
                {(id) => <Input id={id} value={row.model} placeholder="*" onChange={(event) => update(row.key, { model: event.currentTarget.value })} />}
              </Field>
              <Field label={t('config.override.ttlKind')} error={errorText('ttlKind')}>
                {(id, describedBy) => (
                  <select
                    id={id}
                    className={css.select}
                    value={row.ttlKind}
                    aria-describedby={describedBy}
                    onChange={(event) => update(row.key, { ttlKind: event.currentTarget.value as ProviderOverrideDraft['ttlKind'] })}
                  >
                    <option value="">{t('config.override.inherit')}</option>
                    {TTL_KINDS.map((kind) => <option key={kind} value={kind}>{t(`config.ttlKind.${kind}`)}</option>)}
                  </select>
                )}
              </Field>
              <Field label={t('config.override.ttlMode')} error={null}>
                {(id) => (
                  <select
                    id={id}
                    className={css.select}
                    value={row.ttlMode}
                    onChange={(event) => update(row.key, { ttlMode: event.currentTarget.value as TriState })}
                  >
                    {TRI_STATES.map((mode) => <option key={mode} value={mode}>{t(`config.ttlMode.${mode}`)}</option>)}
                  </select>
                )}
              </Field>
              <Field label={t('config.override.ttlMs')} error={errorText('ttlMs')}>
                {(id, describedBy) => (
                  <Input
                    id={id}
                    value={row.ttlMode === 'clear' ? '' : row.ttlMs}
                    inputMode="numeric"
                    readOnly={row.ttlMode === 'clear'}
                    aria-invalid={describedBy !== undefined}
                    aria-describedby={describedBy}
                    onChange={(event) => {
                      const text = event.currentTarget.value
                      update(row.key, { ttlMs: text, ttlMode: text.trim() === '' ? 'inherit' : 'set' })
                    }}
                  />
                )}
              </Field>
            </div>
            {row.ttlKind === 'sliding' && <p className={css.hint}>{t('config.slidingTtlRequired')}</p>}
            <Field label={t('config.override.pricing')} error={null}>
              {(id) => (
                <select
                  id={id}
                  className={css.select}
                  value={row.pricingMode}
                  onChange={(event) => update(row.key, { pricingMode: event.currentTarget.value as TriState })}
                >
                  {TRI_STATES.map((mode) => <option key={mode} value={mode}>{t(`config.pricingMode.${mode}`)}</option>)}
                </select>
              )}
            </Field>
            {row.pricingMode === 'set' && (
              <div className={css.fields}>
                {PRICING_FIELDS.map((field) => (
                  <Field key={field} label={t(PRICING_LABEL_KEYS[field])} error={errorText(`pricing.${field}`)}>
                    {(id, describedBy) => (
                      <Input
                        id={id}
                        value={row.pricing[field]}
                        inputMode="decimal"
                        aria-invalid={describedBy !== undefined}
                        aria-describedby={describedBy}
                        onChange={(event) => update(row.key, { pricing: { ...row.pricing, [field]: event.currentTarget.value } })}
                      />
                    )}
                  </Field>
                ))}
              </div>
            )}
            <Checkbox
              checked={row.verified}
              label={t('config.override.verified')}
              onChange={(checked) => {
                setAlertKey(checked ? row.key : null)
                update(row.key, { verified: checked })
              }}
            />
            {unverified && <p className={css.hint} role="note" data-unverified-pricing="">{t('config.unverifiedPricing')}</p>}
            {row.verified && (
              <p className={css.fieldError} role={alertKey === row.key ? 'alert' : 'note'}>{t('config.verifiedWarning')}</p>
            )}
            <div className={css.row}>
              <Button variant="ghost" size="sm" disabled={index === 0} aria-label={t('config.moveUpAria', { row: label })} onClick={() => move(index, -1)}>
                {t('config.moveUp')}
              </Button>
              <Button variant="ghost" size="sm" disabled={index === rows.length - 1} aria-label={t('config.moveDownAria', { row: label })} onClick={() => move(index, 1)}>
                {t('config.moveDown')}
              </Button>
              <Button variant="ghost" size="sm" aria-label={t('config.removeAria', { row: label })} onClick={() => change((list) => list.filter((entry) => entry.key !== row.key))}>
                {t('config.remove')}
              </Button>
            </div>
          </fieldset>
        )
      })}
      <div className={css.row}>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => change((list, nextKey) => [...list, emptyOverrideDraft(nextKey())])}>
          {t('config.addOverride')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          icon={busyIcon(busy)}
          aria-busy={busy || undefined}
          disabled={busy || conflict || draft === null || !result.ok}
          onClick={() => void save()}
        >
          {t('config.save')}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || draft === null} onClick={reload}>{t('config.revert')}</Button>
      </div>
    </div>
  )
}

export function KeepaliveLedgerTab(props: KeepaliveLedgerTabProps) {
  const { session, policy, policyRevision, pendingKeys, settingsOpen, keepaliveDraft, overridesDraft, actions, t, fmt } = props
  const unsaved = keepaliveDraft !== null || overridesDraft !== null
  const setKeepaliveDraft = useCallback((draft: KeepaliveSettingsDraft | null) => actions.setKeepaliveDraft(draft), [actions])
  const setOverridesDraft = useCallback((draft: OverridesDraft | null) => actions.setOverridesDraft(draft), [actions])
  return (
    <div className={css.tab}>
      <TtlSection session={session} useClock={props.useClock} t={t} fmt={fmt} />
      <LockSection key={session.sessionId} session={session} pendingKeys={pendingKeys} useClock={props.useClock} actions={actions} t={t} fmt={fmt} />
      <ProbeSection session={session} policy={policy} pendingKeys={pendingKeys} actions={actions} t={t} fmt={fmt} />
      <LedgerSection
        session={session}
        globalLedger={props.globalLedger}
        ledgerScope={props.ledgerScope}
        pendingKeys={pendingKeys}
        actions={actions}
        t={t}
        fmt={fmt}
      />
      <DisclosureRow
        title={t('config.title')}
        open={settingsOpen}
        expandable
        expandOnRowClick
        onToggle={() => actions.setSettingsOpen(!settingsOpen)}
        headerAccessory={unsaved ? <Tag tone="warning">{t('config.unsaved')}</Tag> : undefined}
      >
        <div className={css.tab}>
          <section className={css.section}>
            <KeepaliveConfigForm
              config={policy.keepaliveConfig}
              policyRevision={policyRevision}
              draft={keepaliveDraft}
              busy={pendingKeys.has('update-keepalive-config')}
              onDraftChange={setKeepaliveDraft}
              onSave={(patch, expected) => actions.updateKeepaliveConfig(patch, expected)}
              t={t}
            />
          </section>
          <section className={css.section}>
            <ProviderOverridesEditor
              overrides={policy.providerOverrides}
              policyRevision={policyRevision}
              draft={overridesDraft}
              busy={pendingKeys.has('set-provider-overrides')}
              onDraftChange={setOverridesDraft}
              onSave={(overrides, expected) => actions.setProviderOverrides(overrides, expected)}
              t={t}
            />
          </section>
        </div>
      </DisclosureRow>
    </div>
  )
}
