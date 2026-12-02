import type {
  KeepaliveCoordinator,
  ProbeResult,
  ProviderProfile,
  SessionBlockReason,
  TokenUsage,
} from '@dsh-cacheline/core'
import { CACHELINE_KEEPALIVE_PURPOSE } from '../shared/routes.js'
import type {
  DshAgentsService,
  DshFinishReason,
  DshGenerateOptions,
  DshLlmRuntime,
  DshRequestUserInput,
  DshStreamChunk,
} from './dsh-types.js'

/** Request data captured independently of the original stream's lifecycle. */
export type CapturedReplayRequest = Pick<DshGenerateOptions,
  'provider' | 'model' | 'reasoningEffort' | 'messages' | 'system' | 'tools'
  | 'toolHistory' | 'temperature' | 'stop'> & { readonly sessionId: string }

interface ReplaySnapshot {
  readonly request: CapturedReplayRequest
  readonly profile: ProviderProfile
  readonly generation: number
  readonly sessionIncarnation: number
}

interface ProbeExecutionResult extends ProbeResult {
  readonly error?: ProbeErrorMessage
}

interface ProbeIdentity {
  readonly sessionId: string
  readonly sessionIncarnation: number
  readonly generation: number
}

export interface ProbeSettledEvent extends ProbeExecutionResult, ProbeIdentity {
  readonly profile: ProviderProfile
  readonly manual: boolean
  readonly startedAtMs: number
  readonly settledAtMs: number
}

export type ManualProbeOutcome = ProbeSettledEvent | {
  readonly status: 'skipped'
  readonly reason: 'disposed' | 'no-agent' | 'no-snapshot' | 'busy' | 'in-flight'
    | 'concurrency-limit' | 'stale-snapshot' | 'not-eligible' | SessionBlockReason
}

export interface KeepaliveRunnerOptions {
  readonly llm: DshLlmRuntime
  readonly agents: DshAgentsService
  readonly coordinator: KeepaliveCoordinator
  readonly getReplaySnapshot: (sessionId: string) => ReplaySnapshot | undefined
  readonly onProbeSettled: (event: ProbeSettledEvent) => void
  readonly onProbeStarted?: (probe: ProbeIdentity) => void
  readonly now?: () => number
  readonly tickIntervalMs?: number
  readonly probeTimeoutMs?: number
  readonly iteratorCleanupTimeoutMs?: number
  readonly appendProbeText?: string
  readonly logger?: { warn(...args: unknown[]): void }
}

const DEFAULT_ITERATOR_CLEANUP_TIMEOUT_MS = 500
const PROBE_FAILED = 'Keepalive probe failed'
const PROBE_TIMED_OUT = 'Keepalive probe timed out'
const PROBE_ABORTED = 'Keepalive probe aborted'
const NO_FINISH_CHUNK = 'Keepalive stream ended without a finish chunk'
const NETWORK_FAILURE = 'Keepalive probe failed (network error)'
const NETWORK_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND'])

type ProbeErrorMessage = typeof PROBE_FAILED | typeof PROBE_TIMED_OUT | typeof PROBE_ABORTED
  | typeof NO_FINISH_CHUNK | typeof NETWORK_FAILURE | `Keepalive probe failed (HTTP ${number})`

function isHttpErrorStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
}

/** Adapter failures can contain request text. Inspect them only to select a public message. */
export function describeProbeError(error: unknown, aborted = false): ProbeErrorMessage {
  try {
    const failure = typeof error === 'object' && error !== null ? error as Record<string, unknown> : undefined
    const message = typeof error === 'string' ? error : failure?.message
    if (failure?.name === 'TimeoutError' || (typeof message === 'string' && /\b(?:TimeoutError|timed out)\b/i.test(message))) {
      return PROBE_TIMED_OUT
    }
    if (aborted || failure?.name === 'AbortError' || (typeof message === 'string' && /\b(?:AbortError|aborted|disposed)\b/i.test(message))) {
      return PROBE_ABORTED
    }
    const status = [failure?.status, failure?.statusCode].find(isHttpErrorStatus)
    if (status !== undefined) return `Keepalive probe failed (HTTP ${status})`
    const code = failure?.code
    if (typeof code === 'string' && NETWORK_ERROR_CODES.has(code)) return NETWORK_FAILURE
  } catch {
    // An unexpected error shape still gets a fixed message.
  }
  return aborted ? PROBE_ABORTED : PROBE_FAILED
}

function classifyFinishReason(reason: DshFinishReason): Pick<ProbeExecutionResult, 'status' | 'error'> {
  if (reason.kind === 'error' || reason.kind === 'aborted') {
    return {
      status: reason.kind,
      error: describeProbeError(reason.failure, reason.kind === 'aborted'),
    }
  }
  return { status: 'success' }
}

function nextWithAbort<T>(
  iterator: AsyncIterator<T>,
  signal: AbortSignal,
): Promise<IteratorResult<T>> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<IteratorResult<T>>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    iterator.next().then(
      (result) => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function closeIteratorBounded(iterator: AsyncIterator<DshStreamChunk>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve().then(() => iterator.return?.()).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        ;(timer as typeof timer & { unref?: () => void }).unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export class KeepaliveRunner {
  private readonly now: () => number
  private readonly tickIntervalMs: number
  private readonly probeTimeoutMs: number
  private readonly iteratorCleanupTimeoutMs: number
  private readonly appendProbeText: string
  private readonly disposeController = new AbortController()
  private readonly activeProbes = new Map<string, Promise<ManualProbeOutcome>>()
  private interval?: ReturnType<typeof setInterval>

  constructor(private readonly options: KeepaliveRunnerOptions) {
    this.now = options.now ?? Date.now
    this.tickIntervalMs = options.tickIntervalMs ?? 5_000
    this.probeTimeoutMs = options.probeTimeoutMs ?? 12_000
    this.iteratorCleanupTimeoutMs = options.iteratorCleanupTimeoutMs ?? DEFAULT_ITERATOR_CLEANUP_TIMEOUT_MS
    this.appendProbeText = options.appendProbeText ?? '.'
  }

  start(): void {
    if (this.interval !== undefined || this.disposeController.signal.aborted) return
    const interval = setInterval(() => this.tick(), this.tickIntervalMs)
    this.interval = interval
    ;(interval as typeof interval & { unref?: () => void }).unref?.()
    this.tick()
  }

  tick(): void {
    if (this.disposeController.signal.aborted) return
    for (const { sessionId } of this.options.coordinator.selectDueSessions(this.now())) {
      void this.launchProbe(sessionId, false).catch(error => {
        this.options.logger?.warn('Could not run a keepalive probe', describeProbeError(error))
      })
    }
  }

  triggerManual(sessionId: string, callerSignal?: AbortSignal): Promise<ManualProbeOutcome> {
    return this.launchProbe(sessionId, true, callerSignal)
  }

  /** Stop new probe admission and abort all currently active probes immediately. */
  abortActive(): void {
    clearInterval(this.interval)
    this.interval = undefined
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort(new DOMException('Cacheline plugin disposed', 'AbortError'))
    }
  }

  async dispose(): Promise<void> {
    this.abortActive()
    await Promise.allSettled(this.activeProbes.values())
  }

  private async launchProbe(
    sessionId: string,
    manual: boolean,
    callerSignal?: AbortSignal,
  ): Promise<ManualProbeOutcome> {
    if (this.disposeController.signal.aborted) return { status: 'skipped', reason: 'disposed' }
    if (callerSignal?.aborted) return { status: 'skipped', reason: 'disposed' }
    if (this.activeProbes.has(sessionId)) return { status: 'skipped', reason: 'in-flight' }
    if (this.activeProbes.size >= this.options.coordinator.getConfig().maxConcurrentSessions) {
      return { status: 'skipped', reason: 'concurrency-limit' }
    }

    const probe = Promise.resolve().then(() => this.runProbe(sessionId, manual, callerSignal)).finally(() => {
      this.activeProbes.delete(sessionId)
    })
    this.activeProbes.set(sessionId, probe)
    return probe
  }

  private async runProbe(
    sessionId: string,
    manual: boolean,
    callerSignal?: AbortSignal,
  ): Promise<ManualProbeOutcome> {
    const disposeSignal = this.disposeController.signal
    if (disposeSignal.aborted) return { status: 'skipped', reason: 'disposed' }
    if (callerSignal?.aborted) return { status: 'skipped', reason: 'disposed' }

    const { agents, coordinator, getReplaySnapshot, onProbeSettled, logger } = this.options
    const agent = agents.get(sessionId)
    if (!agent) return { status: 'skipped', reason: 'no-agent' }
    if (agent.status === 'running') return { status: 'skipped', reason: 'busy' }
    const snapshot = getReplaySnapshot(sessionId)
    if (!snapshot || snapshot.request.sessionId !== sessionId) return { status: 'skipped', reason: 'no-snapshot' }

    let enteredMaintenance = false
    try {
      return await agent.runMaintenance(async (maintenanceSignal): Promise<ManualProbeOutcome> => {
        enteredMaintenance = true
        if (disposeSignal.aborted) return { status: 'skipped', reason: 'disposed' }
        if (maintenanceSignal.aborted) return { status: 'skipped', reason: 'busy' }
        if (callerSignal?.aborted) return { status: 'skipped', reason: 'disposed' }

        const startedAtMs = this.now()
        const latestSnapshot = getReplaySnapshot(sessionId)
        if (!latestSnapshot || latestSnapshot.generation !== snapshot.generation
          || latestSnapshot.sessionIncarnation !== snapshot.sessionIncarnation) {
          return { status: 'skipped', reason: 'stale-snapshot' }
        }
        const { request, profile: admittedProfile, generation, sessionIncarnation } = latestSnapshot

        // Maintenance has claimed the idle agent. Reserve a coordinator ticket now
        // so both automatic and manual probes enforce circuit, spend, and concurrency limits.
        let ticket = null
        if (manual) {
          const reservation = coordinator.beginManualProbe(sessionId, startedAtMs)
          if (!('ticket' in reservation)) return { status: 'skipped', reason: reservation.reason }
          ticket = reservation.ticket
        } else {
          const evaluation = coordinator.evaluateSession(sessionId, startedAtMs)
          if (evaluation.generation !== null && evaluation.generation !== snapshot.generation) {
            return { status: 'skipped', reason: 'stale-snapshot' }
          }
          if (!evaluation.eligible) {
            return { status: 'skipped', reason: evaluation.reason ?? 'not-eligible' }
          }
          ticket = coordinator.beginProbe(sessionId, startedAtMs)
          if (!ticket) return { status: 'skipped', reason: 'not-eligible' }
        }

        let result: ProbeExecutionResult = { status: 'error', error: PROBE_FAILED }
        let event: ProbeSettledEvent
        const identity = { sessionId, sessionIncarnation, generation }
        try {
          this.options.onProbeStarted?.(identity)
          result = await this.streamProbe(request, admittedProfile, maintenanceSignal, callerSignal)
        } finally {
          const settledAtMs = this.now()
          event = {
            ...result,
            ...identity,
            profile: admittedProfile,
            manual,
            startedAtMs,
            settledAtMs,
          }
          try {
            coordinator.completeProbe(ticket, result, settledAtMs)
          } finally {
            try {
              onProbeSettled(event)
            } catch (error) {
              logger?.warn('Could not report a settled keepalive probe', error)
            }
          }
        }
        return event
      })
    } catch (error) {
      if (enteredMaintenance) throw error
      return { status: 'skipped', reason: disposeSignal.aborted ? 'disposed' : 'busy' }
    }
  }

  private async streamProbe(
    request: CapturedReplayRequest,
    profile: ProviderProfile,
    maintenanceSignal: AbortSignal,
    callerSignal?: AbortSignal,
  ): Promise<ProbeExecutionResult> {
    const timeoutController = new AbortController()
    const signals: AbortSignal[] = [maintenanceSignal, this.disposeController.signal, timeoutController.signal]
    if (callerSignal) signals.push(callerSignal)
    const signal = AbortSignal.any(signals)
    const timeout = setTimeout(() => {
      timeoutController.abort(new DOMException('Keepalive probe timed out', 'TimeoutError'))
    }, this.probeTimeoutMs)
    ;(timeout as typeof timeout & { unref?: () => void }).unref?.()

    let usage: TokenUsage | undefined
    let finish: Extract<DshStreamChunk, { type: 'finish' }> | undefined
    let iterator: AsyncIterator<DshStreamChunk> | undefined
    let completed = false

    try {
      signal.throwIfAborted()
      const { provider, model, reasoningEffort, messages, system, tools, toolHistory, temperature, stop, sessionId } = request
      const appendedUser: DshRequestUserInput = {
        role: 'user',
        content: [{ type: 'text', text: this.appendProbeText }],
      }
      const probeOptions: DshGenerateOptions = {
        provider,
        model,
        reasoningEffort,
        messages: profile.keepaliveReplayMode === 'append-probe'
          ? [...messages, appendedUser]
          : messages,
        ...(system !== undefined && !messages.some(message => message.role === 'system') ? { system } : {}),
        tools,
        toolHistory,
        temperature,
        stop,
        sessionId,
        maxTokens: 1,
        signal,
        purpose: CACHELINE_KEEPALIVE_PURPOSE,
      }

      const stream = this.options.llm.stream(probeOptions)
      iterator = stream[Symbol.asyncIterator]()

      // Race every iterator read against signal abort so an uncooperative adapter
      // cannot hold agent.runMaintenance() open or stall queued user messages.
      while (true) {
        const step = await nextWithAbort(iterator, signal)
        if (step.done) {
          completed = true
          break
        }
        const chunk = step.value
        if (chunk.type === 'usage') usage = chunk.usage
        if (chunk.type === 'finish') finish = chunk
      }

      signal.throwIfAborted()
      if (!finish) return { status: 'error', usage, error: NO_FINISH_CHUNK }
      return { ...classifyFinishReason(finish.reason), usage }
    } catch (error) {
      const message = describeProbeError(signal.aborted ? signal.reason : error, signal.aborted)
      return {
        status: signal.aborted || message === PROBE_ABORTED ? 'aborted' : 'error',
        usage,
        error: message,
      }
    } finally {
      clearTimeout(timeout)
      if (iterator && !completed) {
        await closeIteratorBounded(iterator, this.iteratorCleanupTimeoutMs)
      }
    }
  }
}
