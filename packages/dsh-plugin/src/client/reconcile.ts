function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function reconcile(prev: unknown, next: unknown): unknown {
  if (Object.is(prev, next)) return prev

  if (Array.isArray(prev) && Array.isArray(next)) {
    let equal = prev.length === next.length
    const out: unknown[] = new Array(next.length)
    for (let i = 0; i < next.length; i++) {
      const item = reconcile(prev[i], next[i])
      out[i] = item
      if (!Object.is(item, prev[i])) equal = false
    }
    return equal ? prev : out
  }

  if (isPlainObject(prev) && isPlainObject(next)) {
    const nextKeys = Object.keys(next)
    let equal = nextKeys.length === Object.keys(prev).length
    const out: Record<string, unknown> = {}
    for (const key of nextKeys) {
      const value = reconcile(prev[key], next[key])
      // Own `__proto__` keys (possible from JSON.parse) must not rewire the new object's prototype.
      if (key === '__proto__') Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
      else out[key] = value
      if (!Object.hasOwn(prev, key) || !Object.is(value, prev[key])) equal = false
    }
    return equal ? prev : out
  }

  return next
}

/**
 * Structural sharing for JSON-like data: returns `next`, but reuses every subtree of `prev` that is
 * deeply equal, and returns `prev` itself when nothing changed. Keeps unchanged session, policy,
 * ledger and health objects referentially stable across SSE snapshots so memoized selectors skip work.
 */
export function replaceEqualDeep<T>(prev: T, next: T): T {
  return reconcile(prev, next) as T
}
