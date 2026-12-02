/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from './jsx.js'
import { useEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent } from 'react'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { StripCell, StripMark } from '../selectors.js'
import { rovingIndex } from './ui.js'
import css from './XRayBar.module.css'
import dcss from './XRayDrawer.module.css'

// Status swatch and its label; `new` also covers dynamic content placed last.
const LEGEND = [['hit', 'seg.st.hit'], ['diff', 'xr.mark'], ['collateral', 'seg.st.collateral'], ['new', 'xr.lg.new']] as const

export interface XRayBarProps {
  readonly cells: readonly StripCell[]
  readonly mark: StripMark | null
  /** Rows of the segment table, not cell indices. */
  readonly pinnedRow: number | null
  readonly hoveredRow: number | null
  readonly onHover: (row: number | null) => void
  readonly onPin: (row: number | null) => void
  readonly label: string
  /** Screen-reader summary of the comparison, rendered after the listbox. */
  readonly summary: string
  readonly cellLabel: (cell: StripCell) => string
  readonly showBreakpoints: boolean
  readonly t: Translate
}

const weight = (cell: StripCell): CSSProperties => ({ '--w': cell.bytes } as CSSProperties)

/** The pinned row's one selected option: its changed cell when the row is split, else its first. */
function selectedCellOf(cells: readonly StripCell[], row: number | null): number {
  const own = (cell: StripCell) => row !== null && cell.rowIndices.includes(row)
  const changed = cells.findIndex((cell) => own(cell) && (cell.status === 'diff' || cell.status === 'shift'))
  return changed >= 0 ? changed : cells.findIndex(own)
}

/**
 * Three sibling flex rows with identical children, each weighted by bytes: flags above, the cells,
 * and the first-difference mark below. Layout is pure CSS, so nothing is measured in JS.
 */
export function XRayBar({ cells, mark, pinnedRow, hoveredRow, onHover, onPin, label, summary, cellLabel, showBreakpoints, t }: XRayBarProps) {
  const refs = useRef<(HTMLDivElement | null)[]>([])
  // Single-select listbox: one option is `aria-selected`; the row's other cells only get a highlight.
  const pinnedCell = selectedCellOf(cells, pinnedRow)
  // The roving tab stop follows the cell the user last focused; an external pin moves it there too.
  const [focusCell, setFocusCell] = useState(Math.max(pinnedCell, 0))
  useEffect(() => {
    if (pinnedCell >= 0) setFocusCell(pinnedCell)
  }, [pinnedCell])
  const tabStop = Math.min(focusCell, cells.length - 1)
  const end = mark?.cell === 'end'

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number): void => {
    const cell = cells[index]!
    const next = rovingIndex(event.key, index, cells.length)
    if (next !== null) {
      setFocusCell(next)
      refs.current[next]?.focus()
      onHover(cells[next]!.rowIndex)
    } else if (event.key === 'Enter' || event.key === ' ') {
      onPin(cell.rowIndices.includes(pinnedRow ?? -1) ? null : cell.rowIndex)
    } else if (event.key === 'Escape' && (pinnedRow !== null || hoveredRow !== null)) {
      // Only consume Escape when there is something to clear; otherwise DSH may close the pane.
      onPin(null)
      onHover(null)
    } else {
      return
    }
    event.preventDefault()
  }

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onHover(null)
  }

  return (
    <div className={css.strip}>
      <div className={`${css.row} ${css.ticks}`} aria-hidden="true">
        {cells.map((cell, index) => (
          <div key={index} style={weight(cell)} data-bp={cell.breakpoint ?? undefined}>
            {cell.breakpoint !== null && <span className={`${css.bp} ${dcss.num}`}>{cell.breakpoint}</span>}
          </div>
        ))}
        {end && <div className={css.end} />}
      </div>
      <div
        role="listbox"
        aria-orientation="horizontal"
        aria-label={label}
        className={`${css.row} ${css.bars}`}
        onMouseLeave={() => onHover(null)}
        onBlur={onBlur}
      >
        {cells.map((cell, index) => (
          <div
            key={index}
            ref={(element) => {
              refs.current[index] = element
            }}
            role="option"
            aria-selected={index === pinnedCell}
            data-row-sel={index !== pinnedCell && pinnedRow !== null && cell.rowIndices.includes(pinnedRow) ? '' : undefined}
            aria-label={cellLabel(cell)}
            tabIndex={index === tabStop ? 0 : -1}
            className={css.cell}
            data-s={cell.status}
            data-hover={hoveredRow !== null && cell.rowIndices.includes(hoveredRow) ? '' : undefined}
            style={weight(cell)}
            onMouseEnter={() => onHover(cell.rowIndex)}
            onClick={() => onPin(cell.rowIndices.includes(pinnedRow ?? -1) ? null : cell.rowIndex)}
            onFocus={() => setFocusCell(index)}
            onKeyDown={(event) => onKeyDown(event, index)}
          />
        ))}
        {end && <div className={css.end} aria-hidden="true" />}
      </div>
      <p className={dcss.sr}>{summary}</p>
      <div className={`${css.row} ${css.marks}`} aria-hidden="true">
        {cells.map((cell, index) => (
          // The triangle sits on the first different byte (`--at` inside its cell); only the label shifts.
          <div
            key={index}
            style={mark?.cell === index ? { ...weight(cell), '--at': `${mark.at * 100}%` } as CSSProperties : weight(cell)}
            data-align={mark?.cell === index ? mark.align : undefined}
          >
            {mark?.cell === index && <span className={css.mk}>{t('xr.mark')}</span>}
          </div>
        ))}
        {end && <div className={css.end} data-align="end"><span className={css.mk}>{t('xr.markEnd')}</span></div>}
      </div>
      <ul className={`${dcss.legend} ${css.legend}`}>
        {LEGEND.map(([status, key]) => (
          <li key={status}>
            <i className={dcss.sw} data-s={status} aria-hidden="true" />
            {t(key)}
          </li>
        ))}
        {showBreakpoints && (
          <li>
            <i className={`${css.bp} ${dcss.num}`} aria-hidden="true">1</i>
            {t('xr.lg.bp')}
          </li>
        )}
      </ul>
    </div>
  )
}
