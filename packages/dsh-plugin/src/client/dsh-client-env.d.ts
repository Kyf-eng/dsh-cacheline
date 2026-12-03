// Ambient declarations for the DSH 0.2.2-rc.5 client runtime modules the host provides via
// `staticModules`. Keep this file a script (no top-level import/export) so every
// `declare module` below stays ambient instead of becoming a module augmentation.

declare module '*.module.css' {
  const classes: { readonly [className: string]: string }
  export default classes
}

declare module '@deepseek-ai/dsh-client-store' {
  /** Read-only external store compatible with React `useSyncExternalStore`. */
  export interface ObservableSnapshot<T> {
    getSnapshot(): T
    subscribe(listener: () => void): () => void
  }

  export interface SnapshotStore<T> extends ObservableSnapshot<T> {
    setSnapshot(next: T): void
    update(updater: (prev: T) => T): void
  }

  export function createSnapshotStore<T>(
    initial: T,
    isEqual?: (prev: T, next: T) => boolean,
  ): SnapshotStore<T>

  export function shallowEqual(a: unknown, b: unknown): boolean
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

  export type HostObservable<T> = ObservableSnapshot<T>

  export interface SnapshotSelectorHook<T> {
    (): T
    <S>(selector: (snapshot: T) => S, isEqual?: (prev: S, next: S) => boolean): S
  }

  export type Translate = (key: string, params?: Readonly<Record<string, string | number>>) => string

  /** Shape returned by a slot registration's `inject(sessionId)` factory. */
  export interface InjectFace<
    Hooks extends object = Record<string, unknown>,
    Actions extends object = Record<string, unknown>,
  > {
    readonly hooks: Hooks
    readonly actions: Actions
  }

  /** DSH 0.2.2-rc.5 `scoped-slots.tsx` injects only `t`; there is no `locale` prop. */
  export interface PropsLocale {
    readonly t: Translate
  }

  export interface PropsRuntime<Face extends InjectFace = InjectFace> {
    readonly sessionId?: string
    readonly runtime: Face
  }
}

declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type {
    ButtonHTMLAttributes,
    ComponentType,
    CSSProperties,
    InputHTMLAttributes,
    MouseEventHandler,
    ReactElement,
    ReactNode,
    SVGProps,
  } from 'react'

  type Size = 'sm' | 'md' | 'lg'
  type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

  interface BaseProps {
    className?: string
    style?: CSSProperties
    children?: ReactNode
  }

  /** rc.5 spreads standard `<button>` props; there is no `loading` prop (use `icon` + `aria-busy`). */
  export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: 'ghost' | 'primary' | 'outline' | 'toolbar'
    size?: Size
    icon?: ReactNode
  }
  export const Button: ComponentType<ButtonProps>

  /** rc.5 Tag has no `size` prop. */
  export interface TagProps extends BaseProps {
    tone?: 'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger'
    icon?: ReactNode
    title?: string
  }
  export const Tag: ComponentType<TagProps>

  export interface SwitchProps {
    checked: boolean
    onChange: (checked: boolean) => void
    label?: string
    disabled?: boolean
    title?: string
    className?: string
  }
  export const Switch: ComponentType<SwitchProps>

  /** rc.5 renders `role="tablist"`/`role="tab"` and ignores clicks on the already-selected option. */
  export interface SegmentedControlProps<V extends string = string> {
    id: string
    value: V
    options: readonly { value: V; label: ReactNode; disabled?: boolean; title?: string }[]
    onChange: (value: V) => void
    label: string
    disabled?: boolean
    className?: string
  }
  export function SegmentedControl<V extends string = string>(props: SegmentedControlProps<V>): ReactElement | null

  export interface SegmentedTabsProps<V extends string = string> {
    items: readonly { id: string; value: V; label: ReactNode; panelId?: string }[]
    value: V
    onChange: (value: V) => void
    label: string
    size?: 'sm' | 'md'
    className?: string
  }
  export function SegmentedTabs<V extends string = string>(props: SegmentedTabsProps<V>): ReactElement | null

  export interface StateDotProps {
    state: 'ongoing' | 'done' | 'error' | 'warning' | 'idle'
    size?: number
    appearance?: 'dot' | 'step'
    className?: string
  }
  export const StateDot: ComponentType<StateDotProps>

  export interface TooltipProps {
    label: ReactNode | (() => ReactNode)
    side?: 'top' | 'right' | 'bottom' | 'left'
    align?: 'start' | 'center' | 'end'
    delayMs?: number
    /** Caps the bubble's width in px (it is `width: max-content` up to 50vw otherwise). */
    maxWidth?: number
    portal?: boolean
    openOnClick?: boolean
    onlyWhenClipped?: boolean
    disabled?: boolean
    children: ReactElement
  }
  export const Tooltip: ComponentType<TooltipProps>

  export interface ModalProps {
    open: boolean
    onClose: () => void
    title: string
    closeLabel?: string
    description?: ReactNode
    children?: ReactNode
    footer?: ReactNode
    tone?: 'warning'
    className?: string
  }
  export const Modal: ComponentType<ModalProps>

  export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
    icon?: ReactNode
  }
  export const Input: ComponentType<InputProps>

  export interface CheckboxProps {
    checked: boolean
    onChange: (checked: boolean) => void
    indeterminate?: boolean
    disabled?: boolean
    label?: ReactNode
    className?: string
  }
  export const Checkbox: ComponentType<CheckboxProps>

  /**
   * Strictly controlled in rc.5: without `open`/`expandable`/`onToggle` it renders a bare heading with
   * no expandable control, and collapsed rows do not render `children`.
   */
  export interface DisclosureRowProps {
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
    children?: ReactNode
    className?: string
  }
  export const DisclosureRow: ComponentType<DisclosureRowProps>

  export interface PillProps extends BaseProps {
    tone?: Tone
    icon?: ReactNode
    active?: boolean
    title?: string
    'aria-label'?: string
    onClick?: MouseEventHandler<HTMLButtonElement>
  }
  export const Pill: ComponentType<PillProps>

  export interface ToastProps extends BaseProps {
    open: boolean
    tone?: Tone
    message: ReactNode
    duration?: number
    onClose?: () => void
  }
  export const Toast: ComponentType<ToastProps>

  export interface IconProps extends SVGProps<SVGSVGElement> {
    size?: number | string
  }
  export const IconClockOutlineRegular: ComponentType<IconProps>
  export const IconShieldOutlineRegular: ComponentType<IconProps>
  export const IconDatabaseOutlineRegular: ComponentType<IconProps>
  export const IconLayersOutlineRegular: ComponentType<IconProps>
  export const IconRefreshOutlineRegular: ComponentType<IconProps>
  export const IconWarningTriangleOutlineRegular: ComponentType<IconProps>
  export const IconCheckCircleOutlineRegular: ComponentType<IconProps>
  export const IconCheckOutlineRegular: ComponentType<IconProps>
  export const IconCloseOutlineRegular: ComponentType<IconProps>
  export const IconEyeOutlineRegular: ComponentType<IconProps>
  export const IconChevronDownOutlineRegular: ComponentType<IconProps>
  export const IconChevronRightOutlineRegular: ComponentType<IconProps>
  export const IconAppsAddOutlineRegular: ComponentType<IconProps>
  export const IconSlidersTwoOutlineRegular: ComponentType<IconProps>
  export const IconInfoOutlineRegular: ComponentType<IconProps>
}

declare module '@deepseek-ai/cordis' {
  import type { ComponentType } from 'react'
  import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
  import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives'
  import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'

  export type Disposable = () => void

  /** Plain disposer, or a generator yielding disposers that run in reverse order on unload. */
  export type EffectExecutor = () => Disposable | void | Generator<Disposable | (() => unknown), void, unknown>

  export interface SlotRegistration {
    /** Slot name, e.g. `conversation.composer.dock` or `sidebar.right.pane.tab`. */
    name: string
    id?: string
    key?: string
    order?: number
    locale?: string
    inject?: (sessionId: string) => Record<string, unknown>
  }

  export interface ClientSlots {
    register<Props>(registration: SlotRegistration, component: ComponentType<Props>): Disposable
    inject(slotName: string, factory: () => Disposable): Disposable
  }

  export interface ClientLocale {
    register(namespace: string, dicts: Readonly<Record<string, Readonly<Record<string, string>>>>): () => void
    bind(namespace: string): Translate
  }

  export interface SessionListEntry {
    id: string
    displayTitle?: string
    retainedBy?: { mainView?: number }
  }

  export interface SessionListSnapshot {
    ids: string[]
    byId: Record<string, SessionListEntry>
  }

  /** DSH 0.2.2-rc.5 client sessions service. Note: there is no `onScreen` observable. */
  export interface ClientSessions {
    readonly list: ObservableSnapshot<SessionListSnapshot>
  }

  export interface ClientSidebarRight {
    /** Session id the right sidebar is currently mounted for, if any. */
    readonly mounted: ObservableSnapshot<string | undefined>
    openTab(kind: string): void
  }

  export interface SidebarRightTabRegistration {
    id: string
    kind: string
    priority?: 'extension' | 'builtin' | 'fallback'
    title: (address: string) => string
    guide?: readonly {
      id: string
      order: number
      title: () => string
      description?: () => string
      icon?: ComponentType<IconProps>
    }[]
  }

  export interface SidebarRightTabInfo {
    sidebar: { expanded: boolean; fullscreen: boolean }
    panel: { id: string; isFloating: boolean }
    tab: { id: string; kind: string; title: string; visible: boolean; actions: { close(): void } }
  }

  export interface ClientSidebarRightTabs {
    register(tab: SidebarRightTabRegistration): Disposable
  }

  export interface ClientConnection {
    readonly status: ObservableSnapshot<'connecting' | 'connected' | 'disconnected'>
  }

  export interface Context {
    effect(execute: EffectExecutor, label?: string): () => Promise<void>
    on(name: string, listener: (...args: any[]) => unknown, options?: { prepend?: boolean }): Disposable
    readonly locale: ClientLocale
    readonly slots: ClientSlots
    readonly sessions: ClientSessions
    readonly sidebarRight: ClientSidebarRight
    readonly sidebarRightTabs: ClientSidebarRightTabs
    readonly connection: ClientConnection
  }
}
