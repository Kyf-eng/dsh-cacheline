import { useId, useMemo } from 'react'
import type { ContributorHealth, HealthGrade } from '@dsh-cacheline/core'
import { Button, Checkbox, SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { Formatter } from '../../format.js'
import type { CachelineSessionActions } from '../../inject.js'
import { attributionKey, isLowConfidence, selectFilteredHealthBoard } from '../../selectors.js'
import type { HealthKindFilter, HealthSortField } from '../../ui-store.js'
import css from '../XRayDrawer.module.css'

const GRADE_TONE: Readonly<Record<HealthGrade, 'success' | 'info' | 'warning' | 'danger'>> = {
  A: 'success',
  B: 'info',
  C: 'warning',
  D: 'warning',
  F: 'danger',
}

const SORT_LABEL_KEYS: Readonly<Record<HealthSortField, string>> = {
  grade: 'health.sortGrade',
  wastedTokens: 'health.sortTokens',
  invalidations: 'health.sortInvalidations',
  invalidationRate: 'health.sortRate',
}

const KIND_LABEL_KEYS: Readonly<Record<HealthKindFilter, string>> = {
  all: 'health.filterAll',
  section: 'health.filterSection',
  tool: 'health.filterTool',
  message: 'health.filterMessage',
}

export interface HealthBoardTabProps {
  /** Global board across every session (`snapshot.healthBoard`). */
  readonly board: readonly ContributorHealth[]
  readonly sort: HealthSortField
  readonly kind: HealthKindFilter
  readonly hideA: boolean
  readonly actions: CachelineSessionActions
  /** Jump to the X-Ray tab for this contributor (or explain why it is not in the comparison). */
  readonly onDrillIn: (entry: ContributorHealth) => void
  readonly t: Translate
  readonly fmt: Formatter
}

export function HealthBoardTab({ board, sort, kind, hideA, actions, onDrillIn, t, fmt }: HealthBoardTabProps) {
  const ids = useId()
  const rows = useMemo(() => selectFilteredHealthBoard(board, { sort, kind, hideA }), [board, sort, kind, hideA])

  return (
    <div className={css.tab}>
      <section className={css.section} aria-labelledby={`${ids}-title`}>
        <h3 id={`${ids}-title`} className={css.sectionTitle}>{t('health.title')}</h3>
        <p className={css.hint} role="note">{t('health.globalNote')}</p>
        <SegmentedControl
          id={`${ids}-sort`}
          label={t('health.sortLabel')}
          value={sort}
          options={(Object.keys(SORT_LABEL_KEYS) as HealthSortField[]).map((value) => ({ value, label: t(SORT_LABEL_KEYS[value]) }))}
          onChange={(value) => actions.setHealthSort(value)}
          className={css.segmented}
        />
        <div className={css.row}>
          <SegmentedControl
            id={`${ids}-kind`}
            label={t('health.filterLabel')}
            value={kind}
            options={(Object.keys(KIND_LABEL_KEYS) as HealthKindFilter[]).map((value) => ({ value, label: t(KIND_LABEL_KEYS[value]) }))}
            onChange={(value) => actions.setHealthKindFilter(value)}
            className={css.segmented}
          />
          <Checkbox checked={hideA} label={t('health.hideA')} onChange={(checked) => actions.setHealthHideA(checked)} />
        </div>
      </section>

      {rows.length === 0 ? (
        <p className={css.empty}>{t('health.empty')}</p>
      ) : (
        <ul className={css.list} aria-label={t('health.title')}>
          {rows.map((entry) => {
            const { attribution } = entry
            return (
              // Same identity as `contributorKey` in core/src/ledger.ts, so rows never collide.
              <li key={attributionKey(attribution)} className={css.healthRow} data-grade={entry.grade} data-contributor={attribution.label}>
                <span className={css.grade} role="img" aria-label={t('health.grade', { grade: entry.grade })}>
                  <Tag tone={GRADE_TONE[entry.grade]}>{entry.grade}</Tag>
                </span>
                <span className={css.healthName}>
                  <span className={css.code}>{attribution.label}</span>
                  <Tag tone="quiet">{t(`kind.${attribution.kind}`)}</Tag>
                  {attribution.sourcePlugin !== undefined && <span className={css.hint}>{attribution.sourcePlugin}</span>}
                  {isLowConfidence(entry) && <Tag tone="outline">{t('health.lowConfidence')}</Tag>}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t('health.drillInAria', { label: attribution.label })}
                  onClick={() => onDrillIn(entry)}
                >
                  {t('health.drillIn')}
                </Button>
                <span className={css.healthStats}>
                  {fmt.plural('health.invalidations', entry.comparedTurns, {
                    count: fmt.integer(entry.invalidations),
                    turns: fmt.integer(entry.comparedTurns),
                  })}
                  {' · '}
                  {fmt.bytes(entry.wastedBytes)}
                  {' · '}
                  {fmt.plural('health.wasted', entry.estimatedWastedTokens, { tokens: fmt.tokens(entry.estimatedWastedTokens) })}
                  {' · '}
                  {entry.estimatedWastedUsd === null
                    ? t('health.unpriced')
                    : t('health.wastedUsd', { amount: fmt.usd(entry.estimatedWastedUsd) })}
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
