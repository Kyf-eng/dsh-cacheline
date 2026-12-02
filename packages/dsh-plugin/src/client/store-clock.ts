/** `useSyncExternalStore`-compatible source. */
export interface ObservableSnapshot<T> {
  subscribe(listener: () => void): () => void
  getSnapshot(): T
}

/** Server-aligned wall clock whose snapshot is quantized to whole seconds. */
export interface ServerClock extends ObservableSnapshot<number> {
  observeServerTime(serverMs: number): void
  /** Forget the sampled offset, e.g. on `'connection-reset'`. */
  resetOffset(): void
  getOffsetMs(): number
  rawNow(): number
  dispose(): void
}

/** Structural subset of `Document`, so the clock stays testable without a DOM. */
export interface VisibilityDocument {
  readonly visibilityState: string
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

export interface ServerClockOptions {
  readonly monoNow?: () => number
  readonly doc?: VisibilityDocument
}

const TICK_MS = 1000
const MIN_TIMER_DELAY_MS = 50

const defaultMonoNow = (): number =>
  typeof performance !== 'undefined' ? performance.timeOrigin + performance.now() : Date.now()

export function createServerClock({ monoNow = defaultMonoNow, doc }: ServerClockOptions = {}): ServerClock {
  const listeners = new Set<() => void>()
  let offsetMs = 0
  // Whether `offsetMs` was sampled in the current connection epoch.
  let sampled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let watchingVisibility = false
  let disposed = false

  const rawNow = (): number => monoNow() + offsetMs
  const getSnapshot = (): number => Math.floor(rawNow() / TICK_MS) * TICK_MS
  const shouldRun = (): boolean =>
    listeners.size > 0 && !disposed && (doc ? doc.visibilityState !== 'hidden' : true)

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const clearTimer = (): void => {
    if (timer === null) return
    clearTimeout(timer)
    timer = null
  }

  // Re-aligns the next tick to the upcoming server-second boundary.
  const schedule = (): void => {
    clearTimer()
    if (!shouldRun()) return
    const phase = ((rawNow() % TICK_MS) + TICK_MS) % TICK_MS
    timer = setTimeout(tick, Math.max(MIN_TIMER_DELAY_MS, TICK_MS - phase))
  }

  function tick(): void {
    timer = null
    notify()
    schedule()
  }

  const onVisibilityChange = (): void => {
    if (!shouldRun()) return clearTimer()
    tick()
  }

  const stop = (): void => {
    clearTimer()
    if (!watchingVisibility) return
    watchingVisibility = false
    doc?.removeEventListener('visibilitychange', onVisibilityChange)
  }

  const setOffset = (next: number): void => {
    const before = getSnapshot()
    offsetMs = next
    if (getSnapshot() !== before) notify()
    schedule()
  }

  return {
    getSnapshot,
    rawNow,
    getOffsetMs: () => offsetMs,
    subscribe(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      if (doc && !watchingVisibility) {
        watchingVisibility = true
        doc.addEventListener('visibilitychange', onVisibilityChange)
      }
      if (timer === null) schedule()
      return () => {
        if (listeners.delete(listener) && listeners.size === 0) stop()
      }
    },
    observeServerTime(serverMs) {
      if (disposed || !Number.isFinite(serverMs)) return
      // Server timestamps only arrive late, so each sample underestimates the true
      // offset by its latency; the largest one in an epoch is the most accurate.
      const sample = serverMs - monoNow()
      if (sampled && sample <= offsetMs) return
      sampled = true
      setOffset(sample)
    },
    resetOffset() {
      if (disposed) return
      sampled = false
      setOffset(0)
    },
    dispose() {
      if (disposed) return
      disposed = true
      stop()
      listeners.clear()
    },
  }
}
