// Lightweight, accessible stand-ins for `@deepseek-ai/dsh-client-ui-primitives` (vitest only).
// They enforce the real DSH 0.2.2-rc.5 props contract strictly, so components are exercised the way
// DSH renders them: props rc.5 does not have throw instead of being silently ignored.
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactElement, ReactNode, SVGProps } from 'react'

type Children = { readonly children?: ReactNode }

function reject(component: string, props: object, names: readonly string[]): void {
  for (const name of names) {
    if (name in props) throw new Error(`${component} does not accept \`${name}\` in DSH 0.2.2-rc.5`)
  }
}

/** rc.5 Button spreads standard `<button>` props; there is no `loading` prop. */
export function Button(props: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: string
  size?: string
  icon?: ReactNode
}) {
  reject('Button', props, ['loading'])
  const { variant, size, icon, type, children, ...rest } = props
  return (
    <button type={type ?? 'button'} data-variant={variant} data-size={size} {...rest}>
      {icon}
      {children}
    </button>
  )
}

/** rc.5 Tag has no `size` prop. */
export function Tag(props: { tone?: string; icon?: ReactNode; title?: string; className?: string } & Children) {
  reject('Tag', props, ['size'])
  return <span data-tag={props.tone ?? 'neutral'} title={props.title}>{props.icon}{props.children}</span>
}

export function Switch(props: { checked: boolean; onChange: (checked: boolean) => void; label?: string; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
    />
  )
}

/** rc.5: `role="tablist"`/`role="tab"`, and clicking the already-selected option never calls `onChange`. */
export function SegmentedControl<V extends string>(props: {
  id: string
  value: V
  options: readonly { value: V; label: ReactNode; disabled?: boolean; title?: string }[]
  onChange: (value: V) => void
  label: string
  disabled?: boolean
  className?: string
}) {
  return (
    <div role="tablist" aria-label={props.label} id={props.id} data-segmented-control="">
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="tab"
          aria-selected={option.value === props.value}
          disabled={props.disabled || option.disabled}
          title={option.title}
          onClick={() => {
            if (option.value !== props.value) props.onChange(option.value)
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

export function SegmentedTabs<V extends string>(props: {
  items: readonly { id: string; value: V; label: ReactNode; panelId?: string }[]
  value: V
  onChange: (value: V) => void
  label: string
  size?: string
  className?: string
}) {
  return (
    <div role="tablist" aria-label={props.label} data-segmented-tabs="">
      {props.items.map((item) => (
        <button
          key={item.value}
          id={item.id}
          type="button"
          role="tab"
          aria-selected={item.value === props.value}
          aria-controls={item.panelId}
          onClick={() => {
            if (item.value !== props.value) props.onChange(item.value)
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}

export function StateDot(props: { state: string; size?: number }) {
  return <span data-state-dot={props.state} aria-hidden="true" />
}

/** Renders its label next to the trigger (hidden) and records the overlay props for assertions. */
export function Tooltip(props: {
  label: ReactNode | (() => ReactNode)
  side?: string
  delayMs?: number
  maxWidth?: number
  portal?: boolean
  openOnClick?: boolean
  disabled?: boolean
  children: ReactElement
}) {
  const label = typeof props.label === 'function' ? props.label() : props.label
  return (
    <>
      {props.children}
      <span
        hidden
        data-mock-tooltip=""
        data-portal={String(props.portal === true)}
        data-side={props.side}
        data-delay={props.delayMs}
        data-click={props.openOnClick ? '' : undefined}
        data-max={props.maxWidth}
      >
        {label}
      </span>
    </>
  )
}

export function Modal(props: {
  open: boolean
  onClose: () => void
  title: string
  closeLabel?: string
  description?: ReactNode
  footer?: ReactNode
  tone?: string
} & Children) {
  if (!props.open) return null
  return (
    <div role="dialog" aria-modal="true" aria-label={props.title} data-tone={props.tone}>
      <h2>{props.title}</h2>
      {props.description !== undefined && <p>{props.description}</p>}
      {props.children}
      <div>{props.footer}</div>
    </div>
  )
}

export function Input({ icon: _icon, ...props }: InputHTMLAttributes<HTMLInputElement> & { icon?: ReactNode }) {
  return <input {...props} />
}

export function Checkbox(props: { checked: boolean; onChange: (checked: boolean) => void; label?: ReactNode; disabled?: boolean }) {
  return (
    <label>
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
      />
      {props.label}
    </label>
  )
}

/**
 * rc.5 DisclosureRow is strictly controlled: `open`, `expandable` and `onToggle` are required, there is
 * no internal state, and a collapsed row does not render its children. Without `expandable` it is a
 * bare heading with no control at all.
 */
export function DisclosureRow(props: {
  icon?: ReactNode
  title: ReactNode
  open: boolean
  expandable: boolean
  onToggle: () => void
  running?: boolean
  expandOnRowClick?: boolean
  previewChevron?: boolean
  keepContentWhenOpen?: boolean
  collapsedContent?: ReactNode
  headerAccessory?: ReactNode
  className?: string
} & Children) {
  reject('DisclosureRow', props, ['defaultOpen', 'onOpenChange', 'meta'])
  if (typeof props.open !== 'boolean' || typeof props.expandable !== 'boolean' || typeof props.onToggle !== 'function') {
    throw new Error('DisclosureRow is controlled in DSH 0.2.2-rc.5: pass open, expandable and onToggle')
  }
  if (!props.expandable) return <div role="heading" aria-level={3}>{props.title}</div>
  return (
    <div data-disclosure="" data-expand-on-row-click={props.expandOnRowClick ? 'true' : undefined}>
      <div>
        <button type="button" aria-expanded={props.open} onClick={() => props.onToggle()}>
          {props.icon}
          {props.title}
        </button>
        {props.headerAccessory}
      </div>
      {props.open ? <div>{props.children}</div> : props.collapsedContent}
    </div>
  )
}

export function Pill(props: { tone?: string; icon?: ReactNode; active?: boolean; 'aria-label'?: string; onClick?: () => void } & Children) {
  return <button type="button" aria-pressed={props.active} aria-label={props['aria-label']} onClick={props.onClick}>{props.icon}{props.children}</button>
}

export function Toast(props: { open: boolean; message: ReactNode }) {
  return props.open ? <div role="status">{props.message}</div> : null
}

function icon(name: string) {
  return function MockIcon({ size: _size, ...props }: SVGProps<SVGSVGElement> & { size?: number | string }) {
    return <svg data-icon={name} aria-hidden="true" {...props} />
  }
}

export const IconClockOutlineRegular = icon('clock')
export const IconShieldOutlineRegular = icon('shield')
export const IconDatabaseOutlineRegular = icon('database')
export const IconLayersOutlineRegular = icon('layers')
export const IconRefreshOutlineRegular = icon('refresh')
export const IconWarningTriangleOutlineRegular = icon('warning')
export const IconCheckCircleOutlineRegular = icon('check-circle')
export const IconCheckOutlineRegular = icon('check')
export const IconCloseOutlineRegular = icon('close')
export const IconEyeOutlineRegular = icon('eye')
export const IconChevronDownOutlineRegular = icon('chevron-down')
export const IconChevronRightOutlineRegular = icon('chevron-right')
export const IconAppsAddOutlineRegular = icon('apps-add')
export const IconSlidersTwoOutlineRegular = icon('sliders')
export const IconInfoOutlineRegular = icon('info')
