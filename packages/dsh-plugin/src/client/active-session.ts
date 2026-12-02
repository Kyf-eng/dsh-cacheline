import type { SessionListSnapshot } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

function readActiveSession(
  sidebarRightMounted: ObservableSnapshot<string | undefined> | undefined,
  sessionsList: ObservableSnapshot<SessionListSnapshot> | undefined,
): string | null {
  const mounted = sidebarRightMounted?.getSnapshot()
  if (mounted) return mounted

  const list = sessionsList?.getSnapshot()
  if (!list) return null

  // Fall back to the single session retained by a main view; ambiguous or empty means no active session.
  let found: string | null = null
  for (const id of list.ids) {
    if ((list.byId[id]?.retainedBy?.mainView ?? 0) <= 0) continue
    if (found !== null) return null
    found = id
  }
  return found
}

/**
 * Derives the active session id. DSH 0.2.2-rc.5 has no `sessions.onScreen`, so prefer the
 * session the right sidebar is mounted for, then the unique main-view-retained session.
 */
export function createActiveSessionSource(
  sidebarRightMounted?: ObservableSnapshot<string | undefined>,
  sessionsList?: ObservableSnapshot<SessionListSnapshot>,
): ObservableSnapshot<string | null> {
  const listeners = new Set<() => void>()
  let upstream: (() => void)[] = []
  let current: string | null = null

  const read = () => readActiveSession(sidebarRightMounted, sessionsList)

  const onUpstreamChange = () => {
    const next = read()
    if (next === current) return
    current = next
    for (const listener of [...listeners]) listener()
  }

  return {
    getSnapshot() {
      // Without subscribers the cache is not kept fresh, so read through.
      if (listeners.size === 0) current = read()
      return current
    },
    subscribe(listener) {
      if (listeners.size === 0) {
        current = read()
        const disposers: (() => void)[] = []
        if (sidebarRightMounted) disposers.push(sidebarRightMounted.subscribe(onUpstreamChange))
        if (sessionsList) disposers.push(sessionsList.subscribe(onUpstreamChange))
        upstream = disposers
      }
      // Wrap so the same listener subscribed twice gets two independent refs.
      const entry = () => listener()
      listeners.add(entry)
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(entry)
        if (listeners.size === 0) {
          const disposers = upstream
          upstream = []
          for (const dispose of disposers) dispose()
        }
      }
    },
  }
}
