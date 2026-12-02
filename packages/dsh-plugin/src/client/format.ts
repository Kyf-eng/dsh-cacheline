import { useMemo } from 'react'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import { formatBytes, formatCountdown, formatPercent, formatTokens, formatUsd } from './selectors.js'

/**
 * Formatting bound to DSH's active UI language. DSH injects only `t`, so the language comes from
 * the `meta.localeTag` entry of whichever dictionary `t` currently resolves ('zh-CN' / 'en-US'),
 * never from the browser locale. Punctuation (list and label separators) comes from the same
 * dictionary, and plurals use `Intl.PluralRules` with `.one` / `.other` keys.
 */
export interface Formatter {
  readonly localeTag: string
  usd(amount: number): string
  integer(value: number): string
  percent(ratio: number): string
  tokens(count: number): string
  bytes(count: number): string
  countdown(ms: number): string
  clockTime(epochMs: number): string
  /** Joins names (e.g. tool names) with the language's enumeration comma. */
  list(items: readonly string[]): string
  /** Joins clauses of one sentence (e.g. an accessible name made of several facts). */
  clauses(items: readonly (string | null | undefined | false)[]): string
  /** "label: value" with the language's colon. */
  labeled(label: string, value: string): string
  /** `t(`${key}.one`)` or `t(`${key}.other`)` for `count`. */
  plural(key: string, count: number, params?: Readonly<Record<string, string | number>>): string
}

const FALLBACK_LOCALE = 'en-US'

function resolveLocaleTag(t: Translate): string {
  const tag = t('meta.localeTag')
  try {
    if (tag && tag !== 'meta.localeTag' && Intl.getCanonicalLocales(tag).length > 0) return tag
  } catch {
    // Fall through to the fallback.
  }
  return FALLBACK_LOCALE
}

function separator(t: Translate, key: string, fallback: string): string {
  const value = t(key)
  return value && value !== key ? value : fallback
}

export function createFormatter(t: Translate): Formatter {
  const localeTag = resolveLocaleTag(t)
  const integerFormat = new Intl.NumberFormat(localeTag, { maximumFractionDigits: 0 })
  const plurals = new Intl.PluralRules(localeTag)
  const timeFormat = new Intl.DateTimeFormat(localeTag, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const listSeparator = separator(t, 'meta.listSeparator', ', ')
  const clauseSeparator = separator(t, 'meta.clauseSeparator', ', ')
  return {
    localeTag,
    usd: (amount) => formatUsd(amount, localeTag),
    integer: (value) => (Number.isFinite(value) ? integerFormat.format(value) : '—'),
    percent: formatPercent,
    tokens: formatTokens,
    bytes: formatBytes,
    countdown: formatCountdown,
    clockTime: (epochMs) => timeFormat.format(epochMs),
    list: (items) => items.join(listSeparator),
    clauses: (items) => items.filter((item): item is string => typeof item === 'string' && item.length > 0).join(clauseSeparator),
    labeled: (label, value) => t('meta.labeled', { label, value }),
    plural: (key, count, params) =>
      t(`${key}.${plurals.select(count) === 'one' ? 'one' : 'other'}`, { count, ...params }),
  }
}

/** Memoized per translator; `t` changes identity when the DSH UI language changes. */
export function useFormatter(t: Translate): Formatter {
  return useMemo(() => createFormatter(t), [t])
}
