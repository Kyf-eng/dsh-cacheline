import type { ReactNode } from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { formatCountdown } from '../selectors.js'

export interface CountdownProps {
  readonly useClock: SnapshotSelectorHook<number>
  /** Server-clock deadline; `null` renders nothing unless `children` is supplied. */
  readonly targetMs: number | null
  /** Shown instead of `0:00` once the deadline has passed. */
  readonly expiredLabel?: string
  readonly className?: string
  /** Custom rendering on the shared 1 s tick, e.g. the pill's TTL ring. */
  readonly children?: (remainingMs: number | null, nowMs: number) => ReactNode
}

const selectNow = (nowMs: number): number => nowMs

/**
 * The only component that subscribes to the server clock, so the 1 s tick re-renders just the
 * time-dependent leaves and never the tabs around them.
 */
export function Countdown({ useClock, targetMs, expiredLabel, className, children }: CountdownProps) {
  const nowMs = useClock(selectNow)
  const remainingMs = targetMs === null ? null : targetMs - nowMs
  if (children) return <>{children(remainingMs === null ? null : Math.max(0, remainingMs), nowMs)}</>
  if (remainingMs === null) return null
  const expired = remainingMs <= 0
  return (
    <span className={className} role="timer" data-expired={expired ? 'true' : undefined}>
      {expired && expiredLabel !== undefined ? expiredLabel : formatCountdown(Math.max(0, remainingMs))}
    </span>
  )
}
