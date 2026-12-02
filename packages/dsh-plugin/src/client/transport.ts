import type { FocusHeartbeatResponse } from '../shared/protocol.js'

/** Minimal EventSource surface used by the client, so tests can inject a fake stream. */
export interface EventSourceLike {
  readonly readyState: number
  onopen: ((event: Event) => unknown) | null
  onmessage: ((event: MessageEvent) => unknown) | null
  onerror: ((event: Event) => unknown) | null
  addEventListener(type: string, listener: (event: MessageEvent) => unknown): void
  removeEventListener(type: string, listener: (event: MessageEvent) => unknown): void
  close(): void
}

export interface PostJsonOptions {
  readonly signal?: AbortSignal
  readonly keepalive?: boolean
}

/** Injectable network boundary for the client store (tests swap in fakes). */
export interface ClientTransport {
  getJson<T>(url: string, signal?: AbortSignal): Promise<T>
  postJson<T>(url: string, body: unknown, options?: PostJsonOptions): Promise<T>
  sendBeaconJson(url: string, body: unknown): boolean
  createEventSource(url: string): EventSourceLike
}

export class TransportError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(message: string, status: number, body: unknown) {
    super(message)
    this.name = 'TransportError'
    this.status = status
    this.body = body
  }
}

/** Lightweight ack returned by `POST /api/cacheline/focus` (no full snapshot). */
export function isFocusHeartbeatResponse(value: unknown): value is FocusHeartbeatResponse {
  if (typeof value !== 'object' || value === null) return false
  const ack = value as Record<string, unknown>
  return typeof ack.ok === 'boolean'
    && (ack.focusedSessionId === null || typeof ack.focusedSessionId === 'string')
    && (ack.expiresAtMs === null || (typeof ack.expiresAtMs === 'number' && Number.isFinite(ack.expiresAtMs)))
    && typeof ack.revision === 'number' && Number.isFinite(ack.revision)
}

interface DshTransportOverride {
  fetch?: typeof fetch
}

function getTransportOverride(): DshTransportOverride | undefined {
  return (globalThis as { __DSH_TRANSPORT__?: DshTransportOverride }).__DSH_TRANSPORT__
}

/** Resolve a relative client URL (e.g. `api/cacheline/state`) against the document base, like DSH Web/Desktop. */
export function resolveClientUrl(relative: string): string {
  const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : globalThis.location?.href
  return base ? new URL(relative, base).toString() : relative
}

/** Resolved per call so a DSH-installed transport is honored even if it appears after plugin load. */
export function getFetch(): typeof fetch {
  const override = getTransportOverride()
  if (override?.fetch) return override.fetch.bind(override)
  return globalThis.fetch.bind(globalThis)
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text()
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }
  if (!response.ok) {
    const detail =
      body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error
        : response.statusText
    throw new TransportError(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`, response.status, body)
  }
  return body as T
}

export async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await getFetch()(resolveClientUrl(url), {
    method: 'GET',
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  })
  return readJson<T>(response)
}

export async function postJson<T>(url: string, body: unknown, options: PostJsonOptions = {}): Promise<T> {
  const response = await getFetch()(resolveClientUrl(url), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
    signal: options.signal,
    keepalive: options.keepalive ?? false,
  })
  return readJson<T>(response)
}

/**
 * Fire-and-forget JSON POST that survives page unload. Uses `navigator.sendBeacon` unless DSH
 * installed a custom fetch (which may carry auth the beacon would bypass), then falls back to a
 * keepalive fetch. Returns whether the request was handed off.
 */
export function sendBeaconJson(url: string, body: unknown): boolean {
  const payload = JSON.stringify(body)
  if (!getTransportOverride()?.fetch && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      if (navigator.sendBeacon(resolveClientUrl(url), new Blob([payload], { type: 'application/json' }))) return true
    } catch {
      // Fall through to keepalive fetch.
    }
  }
  try {
    void postJson(url, body, { keepalive: true }).catch(() => undefined)
    return true
  } catch {
    return false
  }
}

export function createEventSource(url: string): EventSourceLike {
  return new EventSource(resolveClientUrl(url))
}

export const browserTransport: ClientTransport = Object.freeze({
  getJson,
  postJson,
  sendBeaconJson,
  createEventSource,
})
