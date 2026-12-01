import {
  buildTurnSnapshot,
  CachelineLedger,
  compilePrompt,
  computeProviderHitRate,
  DEFAULT_KEEPALIVE_CONFIG,
  detectToolSchemaDrift,
  diffTurnSnapshots,
  KeepaliveCoordinator,
  planExplicitBreakpoints,
  resolveProviderProfile,
} from '@dsh-cacheline/core'
import type {
  BlameReport,
  CompiledPrompt,
  ExplicitBreakpoint,
  KeepaliveConfig,
  PromptSection,
  ProviderProfile,
  SnapshotMessage,
  TokenUsage,
  ToolSchemaDrift,
  TurnSnapshot,
} from '@dsh-cacheline/core'
import type {
  CachelineActionPayload,
  CachelineActionResponse,
  CachelinePolicyView,
  CachelineStateSnapshot,
  FocusHeartbeatPayload,
} from '../shared/protocol.js'
import { CACHELINE_KEEPALIVE_PURPOSE } from '../shared/routes.js'
import type {
  DshAgent,
  DshAgentsService,
  DshAgentStatus,
  DshAssembleContext,
  DshGenerateOptions,
  DshLlmRuntime,
  DshPromptPresentation,
  DshRequestMessage,
  DshRequestUserInput,
  DshSession,
  DshSessionEvent,
  DshSessionsService,
  DshStorageService,
  DshStreamChunk,
} from './dsh-types.js'
import { KeepaliveRunner } from './keepalive-runner.js'
import type { CapturedReplayRequest, ProbeSettledEvent } from './keepalive-runner.js'
import { CachelineStorage, isValidProviderOverride } from './storage.js'
import type { PersistedCachelineState } from './storage.js'

export interface CachelinePluginConfig extends Partial<Omit<CachelinePolicyView, 'keepaliveConfig'>> {
  readonly keepaliveConfig?: Partial<KeepaliveConfig>
}

export function createDefaultPolicy(config: CachelinePluginConfig = {}): CachelinePolicyView {
  return {
    mode: config.mode ?? 'safe-context-only',
    preserveSuffixPrecedence: config.preserveSuffixPrecedence ?? true,
    approvedDynamicSections: [...config.approvedDynamicSections ?? []],
    providerOverrides: structuredClone(config.providerOverrides ?? []),
    keepaliveConfig: config.keepaliveConfig
      ? { ...DEFAULT_KEEPALIVE_CONFIG, ...config.keepaliveConfig }
      : DEFAULT_KEEPALIVE_CONFIG,
  }
}

type LoopRequestPredicate = (options: DshGenerateOptions) => boolean
type NextStream = () => AsyncIterable<DshStreamChunk>
type StateListener = (snapshot: CachelineStateSnapshot) => void

export interface CachelineHostRuntimeOptions {
  readonly llm: DshLlmRuntime
  readonly agents: DshAgentsService
  readonly sessions: DshSessionsService
  readonly storage?: DshStorageService
  readonly config?: CachelinePluginConfig
  readonly now?: () => number
  readonly isAgentLoopRequest?: LoopRequestPredicate
  readonly logger?: { warn(...args: unknown[]): void }
}

interface PromptAssembly {
  readonly sections: readonly PromptSection[]
  readonly variables: Readonly<DshPromptPresentation['variables']>
  readonly compiled: CompiledPrompt
}

interface CapturedTurn {
  readonly request: CapturedReplayRequest
  profile: ProviderProfile
  readonly generation: number
  readonly sections: CompiledPrompt['sections']
  breakpoints: readonly ExplicitBreakpoint[]
  readonly toolDrift: ToolSchemaDrift | null
  readonly compiledForBreakpoints: CompiledPrompt
  latestTurnSnapshot: TurnSnapshot
  blame: BlameReport | null
}

interface SessionState {
  generation: number
  isGenerating: boolean
  assembly?: PromptAssembly
  turn?: CapturedTurn
  lastProbeAtMs?: number
  lastProbeError?: string
}

const STREAM_DRAIN_TIMEOUT_MS = 2_000

async function loadHostLoopRequestPredicate(logger?: { warn(...args: unknown[]): void }): Promise<LoopRequestPredicate> {
  const specifier: string = '@deepseek-ai/dsh-llm'
  try {
    const mod = await import(specifier) as { isAgentLoopRequest?: LoopRequestPredicate }
    if (typeof mod.isAgentLoopRequest === 'function') return mod.isAgentLoopRequest
  } catch {
    // Handled cleanly below.
  }
  logger?.warn('dsh-cacheline: @deepseek-ai/dsh-llm isAgentLoopRequest unavailable; passing LLM streams through without capture.')
  return () => false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function requireNonEmptyString(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`)
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') return block.text
        return JSON.stringify(block)
      })
      .join('\n')
  }
  return JSON.stringify(content)
}

function toSnapshotMessage(message: DshRequestMessage | DshRequestUserInput): SnapshotMessage {
  const reqMsg = message as DshRequestMessage
  const source = reqMsg.source
  // For DSH snapshot messages (e.g. dsh-time-context), content blocks and
  // source.sections both hold the same text. Supplying wireText counts only the
  // model-visible text once while preserving source.kind/form/section attribution.
  if (source?.sections && source.sections.length > 0) {
    const visible = extractMessageText(reqMsg.content)
    return {
      role: reqMsg.role,
      content: reqMsg.content,
      ...(reqMsg.id === undefined ? {} : { id: reqMsg.id }),
      source,
      wireText: `${reqMsg.role}:${visible}`,
    }
  }
  return {
    role: reqMsg.role,
    content: reqMsg.content,
    ...(reqMsg.id === undefined ? {} : { id: reqMsg.id }),
    ...(source === undefined ? {} : { source }),
  }
}

export class CachelineHostRuntime {
  private readonly now: () => number
  private readonly storage: CachelineStorage
  private readonly coordinator: KeepaliveCoordinator
  private readonly ledger = new CachelineLedger()
  private readonly runner: KeepaliveRunner
  private readonly sessions = new Map<string, SessionState>()
  private readonly listeners = new Set<StateListener>()
  private readonly activeStreams = new Set<Promise<void>>()
  private policy: CachelinePolicyView
  private focus?: { readonly sessionId: string; readonly expiresAtMs: number }
  private isLoopRequest?: LoopRequestPredicate
  private loopPredicateLoad?: Promise<LoopRequestPredicate>
  private initialization?: Promise<void>
  private storageRestore?: Promise<void>
  private hasLocalMutations = false
  private disposal?: Promise<void>

  constructor(private readonly options: CachelineHostRuntimeOptions) {
    this.now = options.now ?? Date.now
    this.isLoopRequest = options.isAgentLoopRequest
    this.policy = createDefaultPolicy(options.config)
    this.storage = new CachelineStorage(options.storage, options.logger)
    this.coordinator = new KeepaliveCoordinator(this.policy.keepaliveConfig)
    this.runner = new KeepaliveRunner({
      llm: options.llm,
      agents: options.agents,
      coordinator: this.coordinator,
      getReplaySnapshot: sessionId => {
        const session = this.sessions.get(sessionId)
        return session?.turn?.generation === session?.generation ? session?.turn : undefined
      },
      onProbeSettled: event => this.recordProbe(event),
      now: this.now,
      logger: options.logger,
    })
  }

  init(): Promise<void> {
    return this.initialization ??= this.initialize()
  }

  /**
   * Attach an optional DSH storage backend when Cordis mounts `storage` and
   * `storage.backend.json`. Restores saved state if the runtime has not yet
   * received newer local mutations.
   */
  attachStorage(storage: DshStorageService): Promise<void> {
    if (this.disposal) return Promise.resolve()
    this.storage.attachStorage(storage)
    // If init() has not run yet, init() itself will load from the attached storage.
    if (!this.initialization) return Promise.resolve()
    this.storageRestore = (this.storageRestore ?? Promise.resolve()).then(async () => {
      if (this.disposal || this.hasLocalMutations) return
      const saved = await this.storage.load()
      if (this.disposal || this.hasLocalMutations || !saved) return
      this.applyPersistedState(saved)
      this.notify()
    })
    return this.storageRestore
  }

  /** Flush pending state and detach the storage backend when Cordis unloads `storage-json`. */
  detachStorage(): Promise<void> {
    return this.storage.detachStorage()
  }

  /** Stop new probe admission and abort all active probes immediately (used before draining commands). */
  abortActiveProbes(): void {
    this.runner.abortActive()
  }

  private applyPersistedState(saved: PersistedCachelineState): void {
    this.coordinator.importState(saved.keepalive)
    this.ledger.importState(saved.ledger)
    this.policy = { ...structuredClone(saved.policy), keepaliveConfig: this.coordinator.getConfig() }
  }

  private async initialize(): Promise<void> {
    if (this.disposal) return
    const [saved] = await Promise.all([
      this.storage.load(),
      this.isLoopRequest ? Promise.resolve(this.isLoopRequest) : this.resolveLoopPredicate(),
    ])
    if (this.disposal) return
    if (saved && !this.hasLocalMutations) {
      this.applyPersistedState(saved)
    }
    for (const { id } of this.options.sessions.list()) this.getSession(id)
    for (const agent of this.options.agents.list()) {
      this.setGenerating(agent.session.id, agent.status === 'running')
    }
    this.runner.start()
    this.notify()
  }

  private async readyForMutation(): Promise<void> {
    await this.init()
    if (this.storageRestore) await this.storageRestore
  }

  private resolveLoopPredicate(): Promise<LoopRequestPredicate> {
    return this.loopPredicateLoad ??= loadHostLoopRequestPredicate(this.options.logger).then(predicate => {
      this.isLoopRequest = predicate
      return predicate
    })
  }

  async handleSystemPromptAssemble(
    _assembly: DshPromptPresentation,
    context: DshAssembleContext,
    next: () => Promise<DshPromptPresentation>,
  ): Promise<DshPromptPresentation> {
    const assembled = await next()
    if (this.disposal) return assembled

    const { sections, variables } = assembled
    const { mode, preserveSuffixPrecedence, approvedDynamicSections } = this.policy
    const policy = { mode, preserveSuffixPrecedence, approvedDynamicSections }
    try {
      let compiled: CompiledPrompt
      try {
        compiled = compilePrompt(sections, [], { ...policy, variables })
      } catch {
        compiled = compilePrompt(sections, [], policy)
      }

      if (compiled.reordered) {
        // Move the original section objects so DSH renders each template once.
        const reordered = compiled.sections.map(({ originalIndex }) => sections[originalIndex]!)
        sections.splice(0, sections.length, ...reordered)
      }
      const sessionId = context.agent?.session.id
      if (sessionId) {
        this.getSession(sessionId).assembly = {
          sections: sections.map(section => ({ ...section })),
          variables: { ...variables },
          compiled,
        }
      }
    } catch (error) {
      this.options.logger?.warn('Could not compile the Cacheline prompt', error)
    }
    return assembled
  }

  wrapLlmStream(options: DshGenerateOptions, next: NextStream): AsyncIterable<DshStreamChunk> {
    const { sessionId } = options
    if (this.disposal || options.purpose === CACHELINE_KEEPALIVE_PURPOSE || !sessionId) return next()
    if (this.isLoopRequest) {
      return this.isLoopRequest(options) ? this.captureStream(sessionId, options, next) : next()
    }

    const runtime = this
    return (async function* () {
      const isLoopRequest = await runtime.resolveLoopPredicate()
      yield* !runtime.disposal && isLoopRequest(options)
        ? runtime.captureStream(sessionId, options, next)
        : next()
    })()
  }

  private captureStream(sessionId: string, options: DshGenerateOptions, next: NextStream): AsyncIterable<DshStreamChunk> {
    const session = this.getSession(sessionId)
    const generation = ++session.generation
    const capturedAtMs = this.now()
    const marker = { sessionId, generation, capturedAtMs }
    const { provider, model, reasoningEffort, messages, system, tools, toolHistory, temperature, stop } = options
    const previous = session.turn
    let turn: CapturedTurn
    try {
      const profile = resolveProviderProfile(provider, model, this.policy.providerOverrides)
      const request: CapturedReplayRequest = structuredClone({
        provider, model, reasoningEffort, messages, system, tools, toolHistory, temperature, stop, sessionId,
      })

      // Represent each system prompt once at its real request position.
      // Attach cached section/variable spans ONLY when rendered text matches
      // the actual system message (protects against post-waterfall complete:true
      // restoration and DeepSeek in-history system updates).
      const assembly = session.assembly
      const firstMessage = messages[0]
      const hasLeadingSystemMsg = firstMessage !== undefined && firstMessage.role === 'system'
      let leadingSystemText: string | undefined
      let remainingMessages: readonly (DshRequestMessage | DshRequestUserInput)[] = messages

      if (hasLeadingSystemMsg) {
        leadingSystemText = extractMessageText(firstMessage.content)
        remainingMessages = messages.slice(1)
      } else if (system !== undefined && system.length > 0) {
        leadingSystemText = system
      }

      let compiled: CompiledPrompt
      let snapshotSections: readonly PromptSection[]
      let snapshotVariables: Readonly<DshPromptPresentation['variables']> | undefined

      if (leadingSystemText !== undefined && assembly && leadingSystemText === assembly.compiled.systemText) {
        compiled = { ...assembly.compiled, tools: tools ?? [] }
        snapshotSections = assembly.sections
        snapshotVariables = assembly.variables
      } else if (leadingSystemText !== undefined) {
        snapshotSections = [{ name: 'system', text: leadingSystemText, interpolate: false }]
        compiled = compilePrompt(snapshotSections, tools, { mode: 'observe-only' })
      } else {
        snapshotSections = []
        compiled = compilePrompt([], tools, { mode: 'observe-only' })
      }

      const snapshotMessages = remainingMessages.map(toSnapshotMessage)
      const latestTurnSnapshot = buildTurnSnapshot({
        ...marker,
        provider,
        model,
        compiled,
        sections: snapshotSections,
        variables: snapshotVariables,
        tools,
        messages: snapshotMessages,
      })
      const blame = previous
        ? diffTurnSnapshots(previous.latestTurnSnapshot, latestTurnSnapshot, { pricing: profile.pricing ?? undefined })
        : null
      const toolDrift = previous ? detectToolSchemaDrift(previous.request.tools ?? [], tools ?? []) : null
      turn = {
        request,
        profile,
        generation,
        latestTurnSnapshot,
        blame,
        toolDrift,
        compiledForBreakpoints: compiled,
        sections: compiled.sections,
        breakpoints: planExplicitBreakpoints(compiled, profile),
      }
      this.coordinator.recordTurnSnapshot(marker, profile)
      if (blame) this.ledger.recordBlame(blame)
      session.turn = turn
      this.hasLocalMutations = true
    } catch (error) {
      this.options.logger?.warn('Could not capture the Cacheline turn', error)
      return next()
    }

    const runtime = this
    let resolveDone!: () => void
    const streamDone = new Promise<void>((resolve) => { resolveDone = resolve })
    runtime.activeStreams.add(streamDone)

    return (async function* () {
      let usage: TokenUsage | undefined
      try {
        for await (const chunk of next()) {
          if (chunk.type === 'usage') usage = { ...chunk.usage }
          yield chunk
        }
      } finally {
        runtime.ledger.recordTurn({ sessionId, usage, profile: turn.profile })
        if (runtime.sessions.get(sessionId) === session && session.generation === generation) {
          if (usage) runtime.coordinator.recordTurnSnapshot({ ...marker, usage }, turn.profile)
          const providerHitRate = computeProviderHitRate(usage)
          turn.latestTurnSnapshot = { ...turn.latestTurnSnapshot, usage, providerHitRate }
          if (turn.blame) turn.blame = { ...turn.blame, providerHitRate }
        }
        runtime.activeStreams.delete(streamDone)
        resolveDone()
        if (!runtime.disposal) {
          runtime.scheduleSave()
          runtime.notify()
        }
      }
    })()
  }

  handleAgentStatus(agent: DshAgent, status: DshAgentStatus): void {
    if (this.disposal) return
    this.setGenerating(agent.session.id, status === 'running')
    this.notify()
  }

  handleSessionEvent(session: DshSession, event: DshSessionEvent): void {
    if (this.disposal || (event.type !== 'turn/start' && event.type !== 'turn/end')) return
    this.setGenerating(session.id, event.type === 'turn/start' || this.options.agents.get(session.id)?.status === 'running')
    this.notify()
  }

  handleSessionDisposed(session: DshSession): void {
    if (this.disposal) return
    this.sessions.delete(session.id)
    this.coordinator.removeSession(session.id)
    if (this.focus?.sessionId === session.id) this.focus = undefined
    this.hasLocalMutations = true
    this.scheduleSave()
    this.notify()
  }

  handleFocusHeartbeat({ sessionId, focused, visible, leaseTtlMs }: FocusHeartbeatPayload): void {
    if (this.disposal) return
    if (sessionId && focused === true && visible === true) {
      // Ignore stale heartbeats for unknown or already-disposed sessions.
      if (!this.isKnownSession(sessionId)) {
        if (this.focus?.sessionId === sessionId) {
          this.coordinator.clearFocusLease(sessionId)
          this.focus = undefined
          this.notify()
        }
        return
      }
      const ttl = Number.isFinite(leaseTtlMs) ? Math.min(60_000, Math.max(5_000, leaseTtlMs!)) : 25_000
      const expiresAtMs = this.now() + ttl
      this.getSession(sessionId)
      this.coordinator.updateFocusLease(sessionId, { focused, visible, expiresAtMs })
      this.focus = { sessionId, expiresAtMs }
    } else {
      this.coordinator.clearFocusLease(sessionId ?? undefined)
      if (sessionId === null || this.focus?.sessionId === sessionId) this.focus = undefined
    }
    this.notify()
  }

  async handleAction(payload: CachelineActionPayload, signal?: AbortSignal): Promise<CachelineActionResponse> {
    try {
      if (this.disposal) throw new Error('Cacheline is disposed')
      if (signal?.aborted) throw new Error('Cacheline action cancelled')
      await this.readyForMutation()
      if (this.disposal) throw new Error('Cacheline is disposed')
      if (signal?.aborted) throw new Error('Cacheline action cancelled')
      if (!isRecord(payload)) throw new TypeError('Invalid Cacheline action')

      switch (payload.type) {
        case 'set-overtime-lock': {
          const { sessionId, enabled, expiresAtMs } = payload
          requireNonEmptyString(sessionId, 'sessionId')
          if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
          if (expiresAtMs !== undefined && !isNonNegativeNumber(expiresAtMs)) {
            throw new TypeError('expiresAtMs must be finite and non-negative')
          }
          if (enabled) {
            if (!this.isKnownSession(sessionId)) {
              throw new Error(`Unknown session: ${sessionId}`)
            }
            this.getSession(sessionId)
          }
          this.coordinator.setOvertimeLock(sessionId, { enabled, expiresAtMs })
          break
        }
        case 'set-mode': {
          const { mode } = payload
          if (mode !== 'observe-only' && mode !== 'safe-context-only' && mode !== 'with-approved-overrides') {
            throw new TypeError('Invalid Cacheline prompt mode')
          }
          this.policy = { ...this.policy, mode }
          break
        }
        case 'set-preserve-suffix': {
          const { preserveSuffixPrecedence } = payload
          if (typeof preserveSuffixPrecedence !== 'boolean') {
            throw new TypeError('preserveSuffixPrecedence must be a boolean')
          }
          this.policy = { ...this.policy, preserveSuffixPrecedence }
          break
        }
        case 'approve-dynamic-section':
        case 'revoke-dynamic-section': {
          const { sectionName } = payload
          requireNonEmptyString(sectionName, 'sectionName')
          const approved = new Set(this.policy.approvedDynamicSections)
          if (payload.type === 'approve-dynamic-section') approved.add(sectionName)
          else approved.delete(sectionName)
          this.policy = { ...this.policy, approvedDynamicSections: [...approved] }
          break
        }
        case 'update-keepalive-config': {
          const { patch } = payload
          if (!isRecord(patch) || !Object.keys(patch).every(key => Object.hasOwn(DEFAULT_KEEPALIVE_CONFIG, key))) {
            throw new TypeError('Invalid keepalive configuration patch')
          }
          this.coordinator.updateConfig(patch)
          this.policy = { ...this.policy, keepaliveConfig: this.coordinator.getConfig() }
          break
        }
        case 'set-provider-overrides': {
          const { overrides } = payload
          if (!Array.isArray(overrides) || !overrides.every(isValidProviderOverride)) {
            throw new TypeError('Invalid provider overrides')
          }
          // Resolve and validate every active session BEFORE mutating state.
          const resolvedBySession = new Map<string, ProviderProfile>()
          for (const [id, { turn }] of this.sessions) {
            if (turn) {
              resolvedBySession.set(id, resolveProviderProfile(turn.profile.provider, turn.profile.model, overrides))
            }
          }
          this.policy = { ...this.policy, providerOverrides: structuredClone(overrides) }
          // Immediately propagate updated profiles to active turns AND coordinator!
          for (const [id, nextProfile] of resolvedBySession) {
            const turn = this.sessions.get(id)?.turn
            if (!turn) continue
            turn.profile = nextProfile
            turn.breakpoints = planExplicitBreakpoints(turn.compiledForBreakpoints, nextProfile)
            this.coordinator.updateSessionProfile(id, nextProfile)
          }
          break
        }
        case 'reset-circuit':
          requireNonEmptyString(payload.sessionId, 'sessionId')
          this.coordinator.resetCircuit(payload.sessionId)
          break
        case 'trigger-keepalive': {
          requireNonEmptyString(payload.sessionId, 'sessionId')
          const outcome = await this.runner.triggerManual(payload.sessionId, signal)
          if (outcome.status === 'skipped') throw new Error(`Keepalive skipped (${outcome.reason})`)
          await this.storage.flush()
          if (outcome.status !== 'success') throw new Error(outcome.error ?? `Keepalive ${outcome.status}`)
          return { ok: true, message: 'Keepalive probe completed', state: this.getSnapshot() }
        }
        case 'reset-ledger':
          if (payload.sessionId === undefined) this.ledger.resetAll()
          else {
            requireNonEmptyString(payload.sessionId, 'sessionId')
            this.ledger.resetSession(payload.sessionId)
          }
          break
        default:
          throw new TypeError('Unknown Cacheline action')
      }

      this.hasLocalMutations = true
      this.notify()
      await this.storage.save(this.persistedState())
      return { ok: true, state: this.getSnapshot() }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Cacheline action failed',
        state: this.getSnapshot(),
      }
    }
  }

  /** Returns all tracked sessions, focused first, or only the matching session for a supplied ID. */
  getSnapshot(sessionId?: string): CachelineStateSnapshot {
    const generatedAtMs = this.now()
    const focusedSessionId = this.focus && generatedAtMs <= this.focus.expiresAtMs ? this.focus.sessionId : null
    const entries = [...this.sessions].filter(([id]) => sessionId === undefined || id === sessionId)
    entries.sort(([left], [right]) => Number(right === focusedSessionId) - Number(left === focusedSessionId)
      || left.localeCompare(right))
    const locks = new Map(this.coordinator.exportState().locks.map(({ sessionId, lock }) => [sessionId, lock]))
    return structuredClone({
      version: 1,
      generatedAtMs,
      policy: this.policy,
      globalLedger: this.ledger.getGlobalSummary(),
      healthBoard: this.ledger.getHealthBoard(),
      sessions: entries.map(([id, session]) => {
        const { turn } = session
        return {
          sessionId: id,
          provider: turn?.profile.provider ?? null,
          model: turn?.profile.model ?? null,
          profile: turn?.profile ?? null,
          latestGeneration: turn?.generation ?? null,
          isGenerating: session.isGenerating,
          evaluation: this.coordinator.evaluateSession(id, generatedAtMs),
          overtimeLock: locks.get(id) ?? null,
          ledger: this.ledger.getSessionSummary(id),
          latestBlame: turn?.blame ?? null,
          latestToolDrift: turn?.toolDrift ?? null,
          latestSections: turn?.sections ?? [],
          latestBreakpoints: turn?.breakpoints ?? [],
          lastProbeAtMs: session.lastProbeAtMs ?? null,
          lastProbeError: session.lastProbeError ?? null,
        }
      }),
      focusedSessionId,
    })
  }

  subscribe(listener: StateListener): () => void {
    if (!this.disposal) this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  dispose(): Promise<void> {
    return this.disposal ??= this.disposeInternal()
  }

  private async disposeInternal(): Promise<void> {
    try {
      await this.runner.dispose()
      // Give any finishing ordinary streams a brief window to record final usage before flushing storage.
      if (this.activeStreams.size > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            Promise.allSettled(this.activeStreams),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, STREAM_DRAIN_TIMEOUT_MS)
              ;(timer as typeof timer & { unref?: () => void }).unref?.()
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
        this.scheduleSave()
      }
    } finally {
      this.listeners.clear()
      await this.storage.close()
    }
  }

  private isKnownSession(sessionId: string): boolean {
    return this.options.sessions.get(sessionId) !== undefined || this.options.agents.get(sessionId) !== undefined
  }

  private getSession(sessionId: string): SessionState {
    let session = this.sessions.get(sessionId)
    if (!session) {
      session = { generation: 0, isGenerating: false }
      this.sessions.set(sessionId, session)
    }
    return session
  }

  private setGenerating(sessionId: string, generating: boolean): void {
    this.getSession(sessionId).isGenerating = generating
    this.coordinator.setGenerating(sessionId, generating)
  }

  private recordProbe(event: ProbeSettledEvent): void {
    const { sessionId, generation, profile, usage, error, settledAtMs } = event
    this.ledger.recordProbe({ sessionId, profile, usage })
    const session = this.sessions.get(sessionId)
    if (session?.generation === generation) {
      session.lastProbeAtMs = settledAtMs
      session.lastProbeError = error
    }
    this.hasLocalMutations = true
    this.scheduleSave()
    this.notify()
  }

  private persistedState(): PersistedCachelineState {
    return {
      version: 1,
      policy: this.policy,
      keepalive: this.coordinator.exportState(),
      ledger: this.ledger.exportState(),
    }
  }

  private scheduleSave(): void {
    this.storage.scheduleSave(() => this.persistedState())
  }

  private notify(): void {
    if (this.listeners.size === 0) return
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        this.options.logger?.warn('Cacheline state subscriber failed', error)
      }
    }
  }
}
