/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { Fragment, h } from '../jsx.js'
import { useMemo, type CSSProperties } from 'react'
import type { ContributorHealth } from '@dsh-cacheline/core'
import { Checkbox, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { CachelinePolicyView } from '../../../shared/protocol.js'
import type { Formatter } from '../../format.js'
import type { CachelineSessionActions } from '../../inject.js'
import { HEALTH_GRADES, selectHealthRows, summarizeHealth, type HealthReason } from '../../selectors.js'
import type { HealthKindFilter, HealthSortField } from '../../ui-store.js'
import { Empty, infoTip, Seg } from '../ui.js'
import css from '../XRayDrawer.module.css'

const KINDS: readonly HealthKindFilter[] = ['all', 'section', 'tool', 'message']
const COLUMNS = ['score', 'item', 'invalidations', 'invalidationRate', 'wastedTokens'] as const

export interface HealthBoardTabProps {
  /** Global board across every session (`snapshot.healthBoard`). */
  readonly board: readonly ContributorHealth[]
  readonly policy: CachelinePolicyView | null
  readonly sort: HealthSortField
  readonly desc: boolean
  readonly kind: HealthKindFilter
  readonly hideA: boolean
  readonly actions: CachelineSessionActions
  /** Jump to the X-Ray tab for this contributor (or explain why it is not in the comparison). */
  readonly onDrillIn: (entry: ContributorHealth) => void
  readonly t: Translate
  readonly fmt: Formatter
}

function reasonText(reason: HealthReason, t: Translate, fmt: Formatter): string {
  const { turns, count } = reason
  return fmt.clauses([
    t(`hb.r.${reason.code}`, { turns: fmt.integer(turns), count: fmt.integer(count) }),
    reason.moved && t('hb.r.moved'),
    reason.lowConfidence && t('hb.r.low'),
  ])
}

export function HealthBoardTab({ board, policy, sort, desc, kind, hideA, actions, onDrillIn, t, fmt }: HealthBoardTabProps) {
  const rows = useMemo(() => selectHealthRows(board, { sort, desc, kind, hideA }, policy), [board, sort, desc, kind, hideA, policy])
  const overview = useMemo(() => summarizeHealth(board), [board])
  const { counts } = overview
  const stat = (label: string, value: string, unit: string, warn?: boolean) => (
    <div className={css.s3}>
      <span>{label}</span>
      <span><b className={css.num} data-warn={warn ? '' : undefined}>{value}</b> {unit}</span>
    </div>
  )

  return (
    <>
      <div className={css.head}>
        <h3>{t('hb.title')}</h3>
        {infoTip(t, t('hb.title'), t('hb.note'))}
        {/* The board is global whatever session the picker shows; that scope stays visible. */}
        <Tag tone="quiet">{t('led.scope.global')}</Tag>
      </div>
      {board.length === 0 ? (
        <Empty title={t('hb.empty')} sub={t('hb.emptySub')} />
      ) : (
        <>
          <section className={`${css.card} ${css.ov}`}>
            <div className={css.stats3}>
              {stat(t('hb.tracked'), fmt.integer(overview.tracked), t('hb.items'))}
              {stat(t('hb.waste'), `≈${fmt.tokens(overview.wastedTokens)}`, t('hb.wasteU'))}
              {stat(t('hb.attn'), fmt.integer(overview.attention), t('hb.attnSub'), overview.attention > 0)}
            </div>
            <div
              className={css.dist}
              role="img"
              aria-label={t('hb.dist', { list: fmt.list(HEALTH_GRADES.map((grade) => `${t('hb.lg', { grade })} ${counts[grade]}`)) })}
            >
              {HEALTH_GRADES.filter((grade) => counts[grade] > 0).map((grade) => (
                <i key={grade} data-g={grade} style={{ '--w': counts[grade] } as CSSProperties} />
              ))}
            </div>
            <ul className={css.legend}>
              {HEALTH_GRADES.map((grade) => (
                <li key={grade}>
                  <i className={css.sw} data-g={grade} aria-hidden="true" />
                  {t('hb.lg', { grade })}
                  <b className={css.num}>{counts[grade]}</b>
                </li>
              ))}
            </ul>
          </section>
          <div className={css.tool}>
            <Seg
              size="sm"
              label={t('hb.kindLabel')}
              value={kind}
              options={KINDS.map((value) => ({ value, label: value === 'all' ? t('hb.all') : t(`kind.${value}`) }))}
              onSelect={actions.setHealthKindFilter}
            />
            <Checkbox checked={hideA} label={t('hb.hideA')} onChange={(checked) => actions.setHealthHideA(checked)} />
          </div>
          <div role="table" aria-label={t('hb.title')}>
            <div role="row" className={`${css.hrow} ${css.hh}`}>
              {COLUMNS.map((column) => column === 'item' ? (
                // Screen-reader only in the narrow layout; visible once the table is wide.
                <span key={column} role="columnheader" className={css.th}>{t('hb.col.item')}</span>
              ) : (
                <span
                  key={column}
                  role="columnheader"
                  className={column === 'score' ? undefined : css.r}
                  aria-sort={sort === column ? (desc ? 'descending' : 'ascending') : undefined}
                >
                  {/* The header's `aria-sort` carries the state (and the style); no extra pressed state. */}
                  <button
                    type="button"
                    className={css.sort}
                    data-asc={sort === column && !desc ? '' : undefined}
                    onClick={() => actions.setHealthSort(column)}
                  >
                    {t(`hb.col.${column}`)}
                  </button>
                </span>
              ))}
            </div>
            {rows.length === 0 ? (
              <div role="row">
                <span role="cell" className={css.noRows}>{t('hb.noRows')}</span>
              </div>
            ) : rows.map(({ entry, key, score, rate, reason }) => {
              const { attribution, grade } = entry
              const why = reasonText(reason, t, fmt)
              const usd = entry.estimatedWastedUsd === null ? undefined : t('hb.usd', { amount: fmt.usd(entry.estimatedWastedUsd) })
              return (
                // Same identity as `contributorKey` in core/src/ledger.ts, so rows never collide.
                <div key={key} role="row" className={css.hrow}>
                  <span role="cell" className={css.score}>
                    <span className={css.badge} data-g={grade} role="img" aria-label={t('hb.lg', { grade })}>{grade}</span>
                    <span className={`${css.num} ${css.meta}`}>{score}</span>
                  </span>
                  <span role="cell" className={css.item}>
                    <span className={css.nm}>
                      <button
                        type="button"
                        className={css.name}
                        aria-label={t('hb.drill', { label: attribution.label })}
                        onClick={() => onDrillIn(entry)}
                      >
                        {attribution.label}
                      </button>
                      <Tag tone="quiet">{t(`kind.${attribution.kind}`)}</Tag>
                      {reason.lowConfidence && <Tag tone="outline">{t('hb.lowConf')}</Tag>}
                    </span>
                    <span className={css.reason} title={why}>{why}</span>
                  </span>
                  <span role="cell" className={`${css.num} ${css.r}`}>{t('hb.count', { count: fmt.integer(entry.invalidations) })}</span>
                  <span role="cell" className={css.rate}>
                    <span className={css.mini} aria-hidden="true">
                      <i data-g={grade} style={{ width: `${rate * 100}%` }} />
                    </span>
                    <span className={css.num}>{fmt.percent(rate)}%</span>
                  </span>
                  <span role="cell" className={`${css.num} ${css.bytes}`} title={usd}>
                    {`≈${fmt.tokens(entry.estimatedWastedTokens)}`}
                    {usd !== undefined && <span className={css.meta}>{usd}</span>}
                  </span>
                </div>
              )
            })}
          </div>
        </>
      )}
    </>
  )
}
