/** Authenticated owner-only `/api/cacheline/*` routes shared by Host and Client. */
export const CACHELINE_ROUTES = Object.freeze({
  /** GET current JSON state snapshot (optional `?sessionId=...`). */
  STATE: '/api/cacheline/state',
  /** GET Server-Sent Events stream pushing live CachelineStateSnapshot updates. */
  EVENTS: '/api/cacheline/events',
  /** POST client focus/visibility heartbeat lease (`FocusHeartbeatPayload`). */
  FOCUS: '/api/cacheline/focus',
  /** POST user actions (`CachelineActionPayload`). */
  ACTION: '/api/cacheline/action',
})

/** Relative browser URLs (resolved against document base URI, matching DSH Web/Desktop). */
export const CACHELINE_CLIENT_URLS = Object.freeze({
  STATE: 'api/cacheline/state',
  EVENTS: 'api/cacheline/events',
  FOCUS: 'api/cacheline/focus',
  ACTION: 'api/cacheline/action',
})

/** Purpose tag attached to silent keepalive probes so cooperating middleware can identify them. */
export const CACHELINE_KEEPALIVE_PURPOSE = 'cacheline-keepalive'
