import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type RefObject } from 'react'
import type { XRaySegment, XRaySegmentStatus } from '@dsh-cacheline/core'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { Formatter } from '../format.js'
import { layoutXRay } from '../selectors.js'
import css from './XRayBar.module.css'

export const XRAY_STATUSES: readonly XRaySegmentStatus[] = [
  'cached',
  'mutated',
  'invalidated-downstream',
  'dynamic-tail',
  'new-tail',
]

/** Used until the bar has been measured (and in environments without layout). */
const FALLBACK_WIDTH_PX = 320

export interface XRayBarProps {
  readonly segments: readonly XRaySegment[]
  readonly totalBytes: number
  readonly firstDifferenceByte: number | null
  /** Segment that belongs to the culprit itself (not merely the one at the first differing byte). */
  readonly culpritSegmentIndex: number | null
  /** Source segment indices (stable across re-layouts), not block indices. */
  readonly pinnedIndex: number | null
  readonly hoveredIndex: number | null
  readonly onHover: (segmentIndex: number | null) => void
  readonly onPin: (segmentIndex: number | null) => void
  /** A new value moves keyboard focus onto the pinned block (drill-in, locate culprit). */
  readonly focusPinnedRequest?: number
  readonly onFocusRequestDone?: () => void
  readonly t: Translate
  readonly fmt: Formatter
}

/** Measured before paint, so the first frame never flashes the fallback layout. */
function useMeasuredWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(FALLBACK_WIDTH_PX)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const initial = element.getBoundingClientRect().width
    if (initial > 0) setWidth(initial)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const next = entries[entries.length - 1]?.contentRect.width ?? 0
      if (next > 0) setWidth(next)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return width
}

export function XRayBar({
  segments,
  totalBytes,
  firstDifferenceByte,
  culpritSegmentIndex,
  pinnedIndex,
  hoveredIndex,
  onHover,
  onPin,
  focusPinnedRequest,
  onFocusRequestDone,
  t,
  fmt,
}: XRayBarProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef<(HTMLDivElement | null)[]>([])
  const width = useMeasuredWidth(rootRef)
  const layout = useMemo(
    () => layoutXRay(segments, totalBytes, width, firstDifferenceByte, culpritSegmentIndex),
    [segments, totalBytes, width, firstDifferenceByte, culpritSegmentIndex],
  )
  const { blocks } = layout
  const blockOf = (segmentIndex: number | null): number | null =>
    segmentIndex === null ? null : (layout.blockOfSegment[segmentIndex] ?? null)
  const pinnedBlock = blockOf(pinnedIndex)
  const hoveredBlock = blockOf(hoveredIndex)
  const last = blocks.length - 1
  const clampBlock = (index: number): number => Math.min(Math.max(index, 0), Math.max(last, 0))
  // Roving tab stop follows the block the user last focused; an external pin moves it there too.
  const [focusBlock, setFocusBlock] = useState(() => pinnedBlock ?? 0)
  useEffect(() => {
    if (pinnedBlock !== null) setFocusBlock(pinnedBlock)
  }, [pinnedBlock])
  const tabStop = clampBlock(focusBlock)

  const handledRequest = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (focusPinnedRequest === undefined || handledRequest.current === focusPinnedRequest || pinnedBlock === null) return
    handledRequest.current = focusPinnedRequest
    setFocusBlock(pinnedBlock)
    optionRefs.current[pinnedBlock]?.focus()
    onFocusRequestDone?.()
  })

  const moveFocus = (index: number): void => {
    const next = clampBlock(index)
    const block = blocks[next]
    if (!block) return
    setFocusBlock(next)
    optionRefs.current[next]?.focus()
    onHover(block.primaryIndex)
  }

  const togglePin = (index: number): void => {
    const block = blocks[index]
    if (!block) return
    setFocusBlock(index)
    onPin(pinnedBlock === index ? null : block.primaryIndex)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number): void => {
    switch (event.key) {
      case 'ArrowRight':
        moveFocus(index + 1)
        break
      case 'ArrowLeft':
        moveFocus(index - 1)
        break
      case 'Home':
        moveFocus(0)
        break
      case 'End':
        moveFocus(last)
        break
      case 'Enter':
      case ' ':
        togglePin(index)
        break
      case 'Escape':
        // Only consume Escape when there is something to clear; otherwise let DSH close the pane.
        if (pinnedIndex === null && hoveredIndex === null) return
        onPin(null)
        onHover(null)
        break
      default:
        return
    }
    event.preventDefault()
  }

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onHover(null)
  }

  const caption = firstDifferenceByte === null
    ? t('xray.noDifference')
    : firstDifferenceByte >= totalBytes
      ? t('xray.culpritCaretEnd', { byte: fmt.integer(firstDifferenceByte) })
      : t('xray.culpritCaret', { byte: fmt.integer(firstDifferenceByte) })

  return (
    <div className={css.root} ref={rootRef}>
      {blocks.length === 0 ? (
        <p className={css.empty}>{t('xray.emptyBar')}</p>
      ) : (
        <>
          <div className={css.caretTrack} aria-hidden="true">
            {layout.culpritLeftPercent !== null && (
              <span className={css.caret} data-xray-caret="" style={{ left: `${layout.culpritLeftPercent}%` }} />
            )}
          </div>
          <div
            role="listbox"
            aria-orientation="horizontal"
            aria-label={t('xray.barLabel')}
            className={css.bar}
            onMouseLeave={() => onHover(null)}
            onBlur={onBlur}
          >
            {blocks.map((block, index) => {
              const primary = segments[block.primaryIndex]
              const merged = block.segmentIndices.length - 1
              const label = t('xray.segmentAria', {
                status: t(`segment.${block.status}`),
                label: primary?.attribution.label ?? '',
                bytes: fmt.bytes(block.bytes),
              })
              return (
                <div
                  key={block.primaryIndex}
                  ref={(element) => {
                    optionRefs.current[index] = element
                  }}
                  role="option"
                  aria-selected={pinnedBlock === index}
                  aria-label={merged > 0 ? fmt.clauses([label, fmt.plural('xray.mergedCount', merged)]) : label}
                  tabIndex={index === tabStop ? 0 : -1}
                  className={css.block}
                  data-status={block.status}
                  data-hovered={hoveredBlock === index ? 'true' : undefined}
                  data-culprit={layout.culpritBlockIndex === index ? 'true' : undefined}
                  style={{ width: `${block.widthPercent}%` }}
                  onMouseEnter={() => onHover(block.primaryIndex)}
                  onClick={() => togglePin(index)}
                  onFocus={() => setFocusBlock(index)}
                  onKeyDown={(event) => onKeyDown(event, index)}
                />
              )
            })}
          </div>
        </>
      )}
      <p className={css.caption}>{caption}</p>
      <ul className={css.legend} aria-label={t('xray.legend')}>
        {XRAY_STATUSES.map((status) => (
          <li key={status} className={css.legendItem}>
            <span className={`${css.block} ${css.swatch}`} data-status={status} aria-hidden="true" />
            {t(`segment.${status}`)}
          </li>
        ))}
      </ul>
    </div>
  )
}
