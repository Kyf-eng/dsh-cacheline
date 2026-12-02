const BASE_DELAY_MS = 500
const MAX_DELAY_MS = 30_000
const MIN_DELAY_MS = 250

/** Full-jitter exponential reconnect delay: `max(250, random() * min(30_000, 500 * 2 ** attempt))`. */
export function computeBackoffMs(attempt: number, random: () => number = Math.random): number {
  const exponent = Number.isNaN(attempt) ? 0 : Math.max(0, Math.floor(attempt))
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** exponent)
  return Math.max(MIN_DELAY_MS, random() * ceiling)
}
