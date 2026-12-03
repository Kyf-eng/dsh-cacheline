/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from './jsx.js'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { KeepaliveConfig, ProviderProfileOverride, TtlKind } from '@dsh-cacheline/core'
import { Button, Checkbox, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { CachelinePolicyView } from '../../shared/protocol.js'
import type { CachelineSessionActions } from '../inject.js'
import {
  canonicalJson,
  draftVerification,
  emptyOverrideDraft,
  hasUnverifiedCustomPricing,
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
} from '../selectors.js'
import type { DispatchResult } from '../store.js'
import type { KeepaliveSettingsDraft, OverridesDraft } from '../ui-store.js'
import { busyIcon, infoTip, LabeledSwitch } from './ui.js'
import css from './XRayDrawer.module.css'

const TTL_KINDS: readonly TtlKind[] = ['sliding', 'long-opaque', 'unknown']
const TRI_STATES: readonly TriState[] = ['inherit', 'clear', 'set']
const PRICING_LABEL_KEYS: Readonly<Record<keyof PricingDraft, string>> = {
  inputRate: 'led.in',
  outputRate: 'led.out',
  cacheReadRate: 'led.cr',
  cacheWriteRate: 'led.cw',
}

/** The host rejects a stale `expectedPolicyRevision` with this message. */
const CONFLICT_RE = /changed concurrently|refresh settings/i

export interface SettingsModalProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly policy: CachelinePolicyView | null
  readonly policyRevision: number
  readonly keepaliveDraft: KeepaliveSettingsDraft | null
  readonly overridesDraft: OverridesDraft | null
  readonly pendingKeys: ReadonlySet<string>
  readonly actions: CachelineSessionActions
  readonly t: Translate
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
      {props.error !== null && <span id={errorId} className={css.err}>{props.error}</span>}
    </div>
  )
}

function ConflictBanner({ onReload, t }: { readonly onReload: () => void; readonly t: Translate }) {
  return (
    <div className={css.ban} data-tone="warn" role="alert">
      <span>{t('set.conflict')}</span>
      <Button variant="outline" size="sm" onClick={onReload}>{t('set.reload')}</Button>
    </div>
  )
}

const isConflict = (outcome: DispatchResult, submittedBase: number, latestBase: number): boolean =>
  !outcome.ok && (CONFLICT_RE.test(outcome.error ?? '') || submittedBase !== latestBase)

/**
 * Shared draft protection: a draft whose base changed under it (`stale`) or whose save was rejected
 * is a conflict; otherwise an unrelated policy revision only rebases `expectedPolicyRevision`.
 * `latest` lets an awaited save reconcile against the draft as it is now, not as it was submitted.
 */
function useDraftGuard<D extends { readonly basePolicyRevision: number }>(
  draft: D | null,
  policyRevision: number,
  stale: boolean,
  onDraftChange: (draft: D | null) => void,
) {
  const [saveConflict, setSaveConflict] = useState(false)
  const latest = useRef({ draft, policyRevision })
  latest.current = { draft, policyRevision }
  const conflict = saveConflict || stale
  useEffect(() => {
    if (draft !== null && !conflict && draft.basePolicyRevision !== policyRevision) {
      onDraftChange({ ...draft, basePolicyRevision: policyRevision })
    }
  }, [draft, conflict, policyRevision, onDraftChange])
  return { conflict, setSaveConflict, latest }
}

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
 * the UI store, so closing the dialog or switching tabs keeps them). A concurrent change to an edited
 * field is a conflict; unrelated policy changes only rebase `expectedPolicyRevision`.
 */
function KeepaliveConfigForm({ config, policyRevision, draft, busy, onDraftChange, onSave, t }: KeepaliveConfigFormProps) {
  const ids = useId()
  const values = useMemo<KeepaliveDraft>(() => {
    const fresh = keepaliveDraftFrom(config)
    if (draft === null) return fresh
    const merged = { ...fresh } as Record<KeepaliveConfigKey, string>
    for (const key of draft.dirty) merged[key] = draft.values[key]
    return merged
  }, [config, draft])
  const { conflict, setSaveConflict, latest } = useDraftGuard(
    draft,
    policyRevision,
    draft !== null && draft.dirty.some((key) => draft.baseValues[key] !== config[key]),
    onDraftChange,
  )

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
      className={css.sec}
      aria-labelledby={`${ids}-title`}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <h3 id={`${ids}-title`}>{t('set.ka')}</h3>
      {conflict && <ConflictBanner onReload={reload} t={t} />}
      <div className={css.fields}>
        {KEEPALIVE_CONFIG_KEYS.map((key) => {
          const error = result.ok ? undefined : result.errors[key]
          return (
            <Field key={key} label={t(`set.field.${key}`)} error={error === undefined ? null : t(`set.err.${error}`)}>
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
      <div className={css.btns}>
        <Button
          type="submit"
          variant="primary"
          size="sm"
          icon={busyIcon(busy)}
          aria-busy={busy || undefined}
          disabled={busy || conflict || !result.ok || changedKeys === 0}
        >
          {t('set.save')}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || draft === null} onClick={reload}>{t('set.revert')}</Button>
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

/** Same values in the same override order; object key order never matters. */
const sameJson = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b)

function ProviderOverridesEditor({ overrides, policyRevision, draft, busy, onDraftChange, onSave, t }: ProviderOverridesEditorProps) {
  const ids = useId()
  // Only a row the user just marked verified announces its spending warning; existing ones stay quiet.
  const [alertKey, setAlertKey] = useState<string | null>(null)

  // Rows derived from the host list keep index-based keys, so re-renders never remount inputs.
  const synced = useMemo(() => overrides.map((override, index) => overrideToDraft(override, `host-${index}`)), [overrides])
  const rows = draft?.rows ?? synced
  const { conflict, setSaveConflict, latest } = useDraftGuard(
    draft,
    policyRevision,
    draft !== null && !sameJson(draft.baseOverrides, overrides),
    onDraftChange,
  )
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
  const select = <V extends string>(
    id: string,
    value: string,
    options: readonly V[],
    label: (option: V) => string,
    onChange: (value: string) => void,
    describedBy?: string,
    empty?: string,
  ) => (
    <select id={id} className={css.select} value={value} aria-describedby={describedBy} onChange={(event) => onChange(event.currentTarget.value)}>
      {empty !== undefined && <option value="">{empty}</option>}
      {options.map((option) => <option key={option} value={option}>{label(option)}</option>)}
    </select>
  )

  return (
    <div className={css.sec} role="group" aria-labelledby={`${ids}-title`}>
      <div className={css.head}>
        <h3 id={`${ids}-title`}>{t('set.ovr')}</h3>
        {infoTip(t, t('set.ovr'), t('set.pattern'))}
      </div>
      {conflict && <ConflictBanner onReload={reload} t={t} />}
      {rows.length === 0 && <p className={css.hint}>{t('set.ovrEmpty')}</p>}
      {rows.map((row, index) => {
        const errors = result.ok ? undefined : result.errors[row.key]
        const errorText = (field: ProviderOverrideField): string | null => {
          const code = errors?.[field]
          return code === undefined ? null : t(`set.err.${code}`)
        }
        const label = t('set.ovrRow', { index: index + 1 })
        const verification = draftVerification(row)
        return (
          <fieldset key={row.key} className={css.ovr} aria-label={label} disabled={busy}>
            <legend>{label}</legend>
            <div className={css.fields}>
              <Field label={t('set.o.provider')} error={errorText('provider')}>
                {(id) => <Input id={id} value={row.provider} placeholder="*" onChange={(event) => update(row.key, { provider: event.currentTarget.value })} />}
              </Field>
              <Field label={t('set.o.model')} error={errorText('model')}>
                {(id) => <Input id={id} value={row.model} placeholder="*" onChange={(event) => update(row.key, { model: event.currentTarget.value })} />}
              </Field>
              <Field label={t('set.o.ttlKind')} error={errorText('ttlKind')}>
                {(id, describedBy) => select(id, row.ttlKind, TTL_KINDS, (kind) => t(`set.ttlKind.${kind}`),
                  (value) => update(row.key, { ttlKind: value as ProviderOverrideDraft['ttlKind'] }), describedBy, t('set.o.inherit'))}
              </Field>
              <Field label={t('set.o.ttlMode')} error={null}>
                {(id) => select(id, row.ttlMode, TRI_STATES, (mode) => t(`set.ttlMode.${mode}`), (value) => update(row.key, { ttlMode: value as TriState }))}
              </Field>
              <Field label={t('set.o.ttlMs')} error={errorText('ttlMs')}>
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
              <Field label={t('set.o.pricing')} error={null}>
                {(id) => select(id, row.pricingMode, TRI_STATES, (mode) => t(`set.priceMode.${mode}`), (value) => update(row.key, {
                  pricingMode: value as TriState,
                  // New custom prices start explicitly unverified instead of inheriting verification.
                  ...(value === 'set' && row.verified === 'inherit' ? { verified: 'false' as const } : {}),
                }))}
              </Field>
            </div>
            {row.ttlKind === 'sliding' && <p className={css.meta}>{t('set.slidingReq')}</p>}
            {row.pricingMode === 'set' && (
              <div className={css.fields}>
                {(Object.keys(PRICING_LABEL_KEYS) as (keyof PricingDraft)[]).map((field) => (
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
            {/* Indeterminate while the row inherits the built-in profile's verification. */}
            <Checkbox
              checked={verification === true}
              indeterminate={verification === null}
              label={t('set.o.verified')}
              onChange={(checked) => {
                setAlertKey(checked ? row.key : null)
                update(row.key, { verified: checked ? 'true' : 'false' })
              }}
            />
            {hasUnverifiedCustomPricing(row) && <p className={css.hint} role="note">{t('set.unverified')}</p>}
            {verification === true && (
              <p className={css.warn} role={alertKey === row.key ? 'alert' : 'note'}>{t('set.verifiedWarn')}</p>
            )}
            <div className={css.btns}>
              <Button variant="ghost" size="sm" disabled={index === 0} aria-label={t('set.upAria', { row: label })} onClick={() => move(index, -1)}>
                {t('set.up')}
              </Button>
              <Button variant="ghost" size="sm" disabled={index === rows.length - 1} aria-label={t('set.downAria', { row: label })} onClick={() => move(index, 1)}>
                {t('set.down')}
              </Button>
              <Button variant="ghost" size="sm" aria-label={t('set.removeAria', { row: label })} onClick={() => change((list) => list.filter((entry) => entry.key !== row.key))}>
                {t('set.remove')}
              </Button>
            </div>
          </fieldset>
        )
      })}
      <div className={css.btns}>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => change((list, nextKey) => [...list, emptyOverrideDraft(nextKey())])}>
          {t('set.add')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          icon={busyIcon(busy)}
          aria-busy={busy || undefined}
          disabled={busy || conflict || draft === null || !result.ok}
          onClick={() => void save()}
        >
          {t('set.save')}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || draft === null} onClick={reload}>{t('set.revert')}</Button>
      </div>
    </div>
  )
}

/**
 * Advanced settings in a DSH Modal: suffix precedence, keepalive parameters and per-model overrides,
 * each saved on its own. Closing never discards drafts (they live in the UI store).
 */
export function SettingsModal({ open, onClose, policy, policyRevision, keepaliveDraft, overridesDraft, pendingKeys, actions, t }: SettingsModalProps) {
  const ids = useId()
  const setKeepaliveDraft = useCallback((draft: KeepaliveSettingsDraft | null) => actions.setKeepaliveDraft(draft), [actions])
  const setOverridesDraft = useCallback((draft: OverridesDraft | null) => actions.setOverridesDraft(draft), [actions])
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('set.title')}
      closeLabel={t('set.close')}
      footer={<Button variant="outline" onClick={onClose}>{t('set.close')}</Button>}
    >
      <div className={`${css.vars} ${css.modal}`}>
        {policy === null ? (
          <p className={css.hint}>{t('set.empty')}</p>
        ) : (
          <>
            <section className={css.sec} aria-labelledby={`${ids}-compile`}>
              <h3 id={`${ids}-compile`}>{t('set.compile')}</h3>
              <div className={css.btns}>
                <LabeledSwitch
                  label={t('set.suffix')}
                  checked={policy.preserveSuffixPrecedence}
                  onChange={(value) => void actions.setPreserveSuffix(value)}
                />
                {infoTip(t, t('set.suffix'), t('set.suffixHint'))}
              </div>
            </section>
            <KeepaliveConfigForm
              config={policy.keepaliveConfig}
              policyRevision={policyRevision}
              draft={keepaliveDraft}
              busy={pendingKeys.has('update-keepalive-config')}
              onDraftChange={setKeepaliveDraft}
              onSave={(patch, expected) => actions.updateKeepaliveConfig(patch, expected)}
              t={t}
            />
            <ProviderOverridesEditor
              overrides={policy.providerOverrides}
              policyRevision={policyRevision}
              draft={overridesDraft}
              busy={pendingKeys.has('set-provider-overrides')}
              onDraftChange={setOverridesDraft}
              onSave={(overrides, expected) => actions.setProviderOverrides(overrides, expected)}
              t={t}
            />
          </>
        )}
      </div>
    </Modal>
  )
}
