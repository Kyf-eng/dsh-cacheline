/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from './jsx.js'
import { useEffect, useRef } from 'react'
import type { SectionRiskLevel } from '@dsh-cacheline/core'
import { StateDot, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionCachelineView } from '../../shared/protocol.js'
import css from './XRayDrawer.module.css'

export type FocusTarget = 'row' | 'notice' | 'banner'

/** One-shot request to move keyboard focus after a view change (drill-in, approve, confirm). */
export interface FocusRequest {
  readonly nonce: number
  readonly target: FocusTarget
}

export function riskTone(level: SectionRiskLevel | undefined): 'success' | 'warning' | 'danger' | 'neutral' {
  return level === 'high' ? 'danger' : level === 'medium' ? 'warning' : level === 'low' ? 'success' : 'neutral'
}

/** Busy affordance for rc.5 `Button`, which has no `loading` prop. */
export function busyIcon(busy: boolean) {
  return busy ? <StateDot state="ongoing" size={12} /> : undefined
}

/** Focuses the returned ref's element when `request` targets it, then reports the request done. */
export function useFocusTarget<T extends HTMLElement>(
  target: FocusTarget,
  request: FocusRequest | null,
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

/** Arrow / Home / End target of a horizontal roving group, or `null` for any other key. */
export function rovingIndex(key: string, index: number, count: number): number | null {
  if (key === 'ArrowRight') return Math.min(index + 1, count - 1)
  if (key === 'ArrowLeft') return Math.max(index - 1, 0)
  if (key === 'Home') return 0
  return key === 'End' ? count - 1 : null
}

export function sessionLabel(session: SessionCachelineView): string {
  const route = session.model ?? session.provider
  const id = session.sessionId.length > 10 ? `${session.sessionId.slice(0, 8)}…` : session.sessionId
  return route ? `${route} · ${id}` : id
}

export interface SegProps<V extends string> {
  readonly label: string
  readonly value: V | null
  readonly options: readonly { readonly value: V; readonly label: string }[]
  /** Fires for every click, including the pressed option (unlike rc.5 `SegmentedControl`). */
  readonly onSelect: (value: V) => void
  readonly size?: 'sm'
  /** Narrow layout; the drawer's container query widens it. */
  readonly layout?: 'stack' | 'grid2'
  readonly busy?: boolean
}

/** Toggle-button group (`aria-pressed`), every option tabbable. */
export function Seg<V extends string>({ label, value, options, onSelect, size, layout, busy }: SegProps<V>) {
  return (
    <div role="group" aria-label={label} className={css.seg} data-size={size} data-layout={layout} aria-busy={busy || undefined}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => onSelect(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  )
}

/**
 * DSH `Switch.label` is only the accessible name, so the visible text is an `aria-hidden` twin; the
 * wrapping `<label>` makes that text toggle the switch too.
 */
export function LabeledSwitch(props: {
  readonly label: string
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
}) {
  return (
    <label className={css.swRow}>
      <span aria-hidden="true">{props.label}</span>
      <Switch checked={props.checked} onChange={props.onChange} label={props.label} />
    </label>
  )
}

export function Empty({ title, sub }: { readonly title: string; readonly sub?: string }) {
  return (
    <div className={css.empty}>
      <b>{title}</b>
      {sub !== undefined && <span>{sub}</span>}
    </div>
  )
}
