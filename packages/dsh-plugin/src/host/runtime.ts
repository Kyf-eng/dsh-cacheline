import {
  buildTurnSnapshot,
  CachelineLedger,
  compilePrompt,
  computeProviderHitRate,
  computeTokenCostUsd,
  DEFAULT_KEEPALIVE_CONFIG,
  DEFAULT_PROTECTED_SUFFIX_ANCHORS,
  detectToolSchemaDrift,
  diffTurnSnapshots,
  KeepaliveCoordinator,
  planExplicitBreakpoints,
  resolveProviderProfile,
} from '@dsh-cacheline/core'
import type {
  BlameReport,
  CompiledPrompt,
  CompiledSection,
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
  FocusHeartbeatResponse,
  SessionProbeLogEntry,
  SessionSectionView,
} from '../shared/protocol.js'
import { isRenderableTimestamp } from '../shared/protocol.js'
import { CACHELINE_KEEPALIVE_PURPOSE } from '../shared/routes.js'
import {
  approvalFields, INVALID_APPROVAL_UNDO, isApprovalRequest, isOptionalSourcePlugin, MAX_APPROVAL_UNDOS,
  normalizeApprovalFields, prepareApproval, prepareApprovalUndo,
  type ApprovalUndoRecord,
} from './approvals.js'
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
import { describeProbeError, KeepaliveRunner } from './keepalive-runner.js'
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
    ...normalizeApprovalFields(config.approvedSectionRules, config.approvedDynamicSections),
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
  readonly incarnation: number
  generation: number
  isGenerating: boolean
  assembly?: PromptAssembly
  liveSections?: readonly CompiledSection[]
  turn?: CapturedTurn
  admittedProbeGeneration?: number
  lastProbeAtMs?: number
  lastProbeError?: string
  recentProbes?: SessionProbeLogEntry[]
}

function rememberBounded<T>(entries: Map<string, T>, key: string, value: T, limit: number): void {
  entries.delete(key)
  entries.set(key, value)
  if (entries.size > limit) entries.delete(entries.keys().next().value!)
}

function sectionView(section: CompiledSection): SessionSectionView {
  const { name, originalIndex, startByte, endByte, zone, volatility, reorderSafe, complete, sourcePlugin, risk } = section
  return {
    name, originalIndex, startByte, endByte, zone, volatility, reorderSafe, complete, sourcePlugin,
    risk: { level: risk.level, reasons: risk.reasons.map(({ code }) => ({ code })) },
    variables: section.variables.map(({ name, startByte, endByte }) => ({ name, startByte, endByte })),
  }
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

function sanitizeUsage(usage: TokenUsage | undefined): TokenUsage | null {
  if (!usage) return null
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, reasoningTokens } = usage
  if (!isNonNegativeNumber(inputTokens) || !isNonNegativeNumber(outputTokens)) return null
  return {
    inputTokens,
    outputTokens,
    ...(isNonNegativeNumber(cacheReadTokens) ? { cacheReadTokens } : {}),
    ...(isNonNegativeNumber(cacheWriteTokens) ? { cacheWriteTokens } : {}),
    ...(isNonNegativeNumber(totalTokens) ? { totalTokens } : {}),
    ...(isNonNegativeNumber(reasoningTokens) ? { reasoningTokens } : {}),
  }
}

function probeCostUsd({ profile, usage }: ProbeSettledEvent): number | null {
  const { verified, pricing, family } = profile
  if (!verified || pricing == null || usage === undefined) return null

  // Match the ledger's completeness check for reported probe spend.
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage
  const requiresWriteBucket = pricing.cacheWriteRate > 0 && family !== 'openai'
  if (![inputTokens, outputTokens, cacheReadTokens].every(isNonNegativeNumber)
    || (requiresWriteBucket && !isNonNegativeNumber(cacheWriteTokens))) return null

  const costUsd = computeTokenCostUsd(usage, pricing)
  return isNonNegativeNumber(costUsd) ? costUsd : null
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
  private ledger = new CachelineLedger()
  /** Account for events arriving while a ledger reset is being written. */
  private stagedLedger?: CachelineLedger
  private readonly runner: KeepaliveRunner
  private readonly sessions = new Map<string, SessionState>()
  private readonly listeners = new Set<StateListener>()
  private readonly activeStreams = new Set<Promise<void>>()
  private readonly hostInstanceId = crypto.randomUUID()
  private stateRevision = 1
  private policyRevision = 1
  private modeEpoch = 0
  private nextSessionIncarnation = 0
  private readonly approvalUndos = new Map<string, ApprovalUndoRecord>()
  private readonly focusOwnerGenerations = new Map<string, number>()
  private mutations: Promise<void> = Promise.resolve()
  private policy: CachelinePolicyView
  private focus?: { readonly sessionId: string; readonly expiresAtMs: number; readonly ownerId?: string; readonly generation?: number }
  private focusExpiryTimer?: ReturnType<typeof setTimeout>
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
        const turn = session?.turn
        if (!session || !turn || turn.generation !== session.generation) return undefined
        return {
          request: turn.request,
          profile: structuredClone(turn.profile),
          generation: turn.generation,
          sessionIncarnation: session.incarnation,
        }
      },
      onProbeSettled: event => this.recordProbe(event),
      onProbeStarted: ({ sessionId, sessionIncarnation, generation }) => {
        const session = this.sessions.get(sessionId)
        if (session?.incarnation === sessionIncarnation) session.admittedProbeGeneration = generation
        this.notify()
      },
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
    this.storageRestore = this.enqueueMutation(async () => {
      await this.init()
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
    return this.enqueueMutation(() => this.storage.detachStorage())
  }

  /** Stop new probe admission and abort all active probes immediately (used before draining commands). */
  abortActiveProbes(): void {
    this.runner.abortActive()
  }

  private applyPersistedState(saved: PersistedCachelineState): void {
    this.coordinator.importState(saved.keepalive)
    this.ledger.importState(saved.ledger)
    this.policy = { ...structuredClone(saved.policy), keepaliveConfig: this.coordinator.getConfig() }
    this.policyRevision++
  }

  private async initialize(): Promise<void> {
    if (this.disposal) return
    const [saved] = await Promise.all([
      this.storage.load(),
      this.isLoopRequest ? Promise.resolve(this.isLoopRequest) : this.resolveLoopPredicate(),
    ])
    if (this.disposal) return
    let changed = false
    if (saved && !this.hasLocalMutations) {
      this.applyPersistedState(saved)
      changed = true
    }
    for (const { id } of this.options.sessions.list()) {
      if (!this.sessions.has(id)) {
        this.getSession(id)
        changed = true
      }
    }
    for (const agent of this.options.agents.list()) {
      if (this.setGenerating(agent.session.id, agent.status === 'running')) changed = true
    }
    this.runner.start()
    if (changed) this.notify()
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutations.then(operation)
    this.mutations = next.then(() => {}, () => {})
    return next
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
    const { mode, preserveSuffixPrecedence, approvedSectionRules } = this.policy
    const policy = { mode, preserveSuffixPrecedence, approvedDynamicSectionRules: approvedSectionRules }
    try {
      let compiled: CompiledPrompt
      try {
        compiled = compilePrompt(sections, [], { ...policy, variables })
      } catch {
        // An unresolved template cannot establish the risk of its expanded contents.
        compiled = compilePrompt(sections, [], { ...policy, mode: 'observe-only' })
      }

      if (compiled.reordered) {
        // Move the original section objects so DSH renders each template once.
        const reordered = compiled.sections.map(({ originalIndex }) => sections[originalIndex]!)
        sections.splice(0, sections.length, ...reordered)
      }
      const sessionId = context.agent?.session.id
      if (sessionId) {
        const isNew = !this.sessions.has(sessionId)
        const session = this.getSession(sessionId)
        session.liveSections = compiled.sections
        session.assembly = {
          sections: sections.map(section => ({ ...section })),
          variables: { ...variables },
          compiled,
        }
        if (isNew) this.notify()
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
    let capture: { turn: CapturedTurn; admittedProfile: ProviderProfile }
    try {
      const profile = resolveProviderProfile(provider, model, this.policy.providerOverrides)
      const admittedProfile = structuredClone(profile)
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
        ? diffTurnSnapshots(previous.latestTurnSnapshot, latestTurnSnapshot, { pricing: admittedProfile.verified ? admittedProfile.pricing ?? undefined : undefined })
        : null
      const toolDrift = previous ? detectToolSchemaDrift(previous.request.tools ?? [], tools ?? []) : null
      const turn: CapturedTurn = {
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
      this.coordinator.recordTurnSnapshot(marker, admittedProfile)
      if (blame) {
        this.ledger.recordBlame(blame)
        this.stagedLedger?.recordBlame(blame)
        this.scheduleSave()
      }
      session.liveSections = compiled.sections
      session.turn = turn
      capture = { turn, admittedProfile }
      this.hasLocalMutations = true
      this.notify()
    } catch (error) {
      this.options.logger?.warn('Could not capture the Cacheline turn', error)
      return next()
    }

    const runtime = this
    const { turn, admittedProfile } = capture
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
        const entry = { sessionId, usage, profile: admittedProfile }
        runtime.ledger.recordTurn(entry)
        runtime.stagedLedger?.recordTurn(entry)
        if (runtime.sessions.get(sessionId) === session && session.generation === generation) {
          if (usage) runtime.coordinator.recordTurnSnapshot({ ...marker, usage }, admittedProfile)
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
    if (this.setGenerating(agent.session.id, status === 'running')) this.notify()
  }

  handleSessionEvent(session: DshSession, event: DshSessionEvent): void {
    if (this.disposal || (event.type !== 'turn/start' && event.type !== 'turn/end')) return
    const generating = event.type === 'turn/start' || this.options.agents.get(session.id)?.status === 'running'
    if (this.setGenerating(session.id, generating)) this.notify()
  }

  handleSessionDisposed(session: DshSession): void {
    if (this.disposal) return
    this.sessions.delete(session.id)
    this.coordinator.removeSession(session.id)
    if (this.focus?.sessionId === session.id) this.clearFocus()
    this.hasLocalMutations = true
    this.scheduleSave()
    this.notify()
  }

  private getEffectiveFocusedSessionId(now: number): string | null {
    return this.focus && now <= this.focus.expiresAtMs ? this.focus.sessionId : null
  }

  private clearFocus(): void {
    this.coordinator.clearFocusLease()
    this.focus = undefined
    clearTimeout(this.focusExpiryTimer)
    this.focusExpiryTimer = undefined
  }

  private scheduleFocusExpiry(now: number): void {
    clearTimeout(this.focusExpiryTimer)
    if (!this.focus) return
    const timer = setTimeout(() => {
      const currentTime = this.now()
      if (this.getEffectiveFocusedSessionId(currentTime) !== null) {
        this.scheduleFocusExpiry(currentTime)
      } else {
        this.clearFocus()
        this.notify()
      }
    }, this.focus.expiresAtMs - now + 1)
    this.focusExpiryTimer = timer
    ;(timer as typeof timer & { unref?: () => void }).unref?.()
  }

  handleFocusHeartbeat(payload: FocusHeartbeatPayload): Omit<FocusHeartbeatResponse, 'ok'> {
    const now = this.now()
    const previous = this.getEffectiveFocusedSessionId(now)
    if (!this.disposal) this.updateFocusLease(payload, now)
    const focusedSessionId = this.getEffectiveFocusedSessionId(now)
    if (focusedSessionId !== previous) this.notify()
    return { focusedSessionId, expiresAtMs: focusedSessionId ? this.focus!.expiresAtMs : null, revision: this.stateRevision }
  }

  private updateFocusLease(payload: FocusHeartbeatPayload, now: number): void {
    const { sessionId, focused, visible, ownerId, generation, leaseTtlMs } = payload
    if (ownerId !== undefined && generation !== undefined) {
      const last = this.focusOwnerGenerations.get(ownerId) ?? (this.focus?.ownerId === ownerId ? this.focus.generation : undefined)
      if (last !== undefined && generation < last) return
      rememberBounded(this.focusOwnerGenerations, ownerId, generation, 128)
    }
    if (!sessionId || !focused || !visible) {
      if ((ownerId === undefined || this.focus?.ownerId === ownerId) && (sessionId === null || this.focus?.sessionId === sessionId)) {
        this.clearFocus()
      }
      return
    }
    if (!this.isKnownSession(sessionId)) {
      if (this.focus?.sessionId === sessionId) this.clearFocus()
      return
    }
    const ttl = leaseTtlMs !== undefined && Number.isFinite(leaseTtlMs) ? Math.min(60_000, Math.max(5_000, leaseTtlMs)) : 25_000
    const expiresAtMs = now + ttl
    this.getSession(sessionId)
    this.coordinator.updateFocusLease(sessionId, { focused, visible, expiresAtMs })
    this.focus = { sessionId, expiresAtMs, ownerId, generation }
    this.scheduleFocusExpiry(now)
  }

  private assertActionActive(signal?: AbortSignal): void {
    if (this.disposal) throw new Error('Cacheline is disposed')
    if (signal?.aborted) throw new Error('Cacheline action cancelled')
  }

  async handleAction(payload: CachelineActionPayload, signal?: AbortSignal): Promise<CachelineActionResponse> {
    try {
      this.assertActionActive(signal)
      if (!isRecord(payload)) throw new TypeError('Invalid Cacheline action')
      if (payload.type === 'trigger-keepalive') {
        await this.init()
        await this.storageRestore
        this.assertActionActive(signal)
        requireNonEmptyString(payload.sessionId, 'sessionId')
        const outcome = await this.runner.triggerManual(payload.sessionId, signal).catch(error => {
          throw new Error(describeProbeError(error))
        })
        if (outcome.status === 'skipped') throw new Error(`Keepalive skipped (${outcome.reason})`)
        await this.storage.flush()
        if (outcome.status !== 'success') throw new Error(outcome.error ?? describeProbeError(undefined, outcome.status === 'aborted'))
        return { ok: true, message: 'Keepalive probe completed', state: this.getSnapshot() }
      }
      return await this.enqueueMutation(async () => {
        await this.init()
        this.assertActionActive(signal)
        return this.commitAction(payload)
      })
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Cacheline action failed', state: this.getSnapshot() }
    }
  }

  private async commitAction(
    payload: Exclude<CachelineActionPayload, { type: 'trigger-keepalive' }>,
  ): Promise<CachelineActionResponse> {
    if ((payload.type === 'set-provider-overrides' || payload.type === 'update-keepalive-config')
      && payload.expectedPolicyRevision !== undefined && payload.expectedPolicyRevision !== this.policyRevision) {
      throw new Error('Policy changed concurrently; please refresh settings before saving.')
    }

    let { policy, keepalive, ledger } = this.persistedState()
    let apply: (() => void) | undefined
    let undoToken: string | undefined
    let message: string | undefined

    switch (payload.type) {
      case 'set-overtime-lock': {
        const { sessionId, enabled, durationMs, expiresAtMs } = payload
        requireNonEmptyString(sessionId, 'sessionId')
        if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
        if (durationMs !== undefined && !isNonNegativeNumber(durationMs)) {
          throw new TypeError('durationMs must be finite and non-negative')
        }
        if (expiresAtMs !== undefined && !isNonNegativeNumber(expiresAtMs)) {
          throw new TypeError('expiresAtMs must be finite and non-negative')
        }
        if (enabled && !this.isKnownSession(sessionId)) throw new Error(`Unknown session: ${sessionId}`)
        const computedExpiresAtMs = enabled && durationMs !== undefined ? Math.round(this.now() + durationMs) : expiresAtMs
        if (enabled && durationMs !== undefined
          && (!isRenderableTimestamp(computedExpiresAtMs) || computedExpiresAtMs < 0)) {
          throw new RangeError('durationMs produces an invalid lock expiry')
        }
        const lock = { enabled, expiresAtMs: computedExpiresAtMs }
        const locks = new Map(keepalive.locks.map(entry => [entry.sessionId, entry]))
        if (enabled) locks.set(sessionId, { sessionId, lock })
        else locks.delete(sessionId)
        keepalive = { ...keepalive, locks: [...locks.values()] }
        apply = () => {
          if (enabled && !this.isKnownSession(sessionId)) {
            this.scheduleSave()
            return
          }
          if (enabled) this.getSession(sessionId)
          this.coordinator.setOvertimeLock(sessionId, lock)
        }
        break
      }
      case 'set-mode': {
        const { mode } = payload
        if (mode !== 'observe-only' && mode !== 'safe-context-only' && mode !== 'with-approved-overrides') {
          throw new TypeError('Invalid Cacheline prompt mode')
        }
        policy = { ...policy, mode }
        break
      }
      case 'set-preserve-suffix': {
        const { preserveSuffixPrecedence } = payload
        if (typeof preserveSuffixPrecedence !== 'boolean') throw new TypeError('preserveSuffixPrecedence must be a boolean')
        policy = { ...policy, preserveSuffixPrecedence }
        break
      }
      case 'approve-dynamic-section': {
        if (!isApprovalRequest(payload)) throw new TypeError('Invalid dynamic section approval')
        const { sectionName, sessionId } = payload
        const candidates = sessionId === undefined
          ? [...this.sessions.keys()].flatMap(id => this.getLiveSectionCandidates(id, sectionName))
          : this.getLiveSectionCandidates(sessionId, sectionName)
        const approved = prepareApproval(policy, payload, candidates, this.modeEpoch)
        policy = approved.policy
        const token = crypto.randomUUID()
        undoToken = token
        apply = () => rememberBounded(this.approvalUndos, token, approved.record, MAX_APPROVAL_UNDOS)
        break
      }
      case 'revoke-dynamic-section': {
        const { sectionName, sourcePlugin } = payload
        requireNonEmptyString(sectionName, 'sectionName')
        if (!isOptionalSourcePlugin(sourcePlugin)) throw new TypeError('Invalid sourcePlugin')
        const remaining = policy.approvedSectionRules.filter(rule => rule.sectionName !== sectionName
          || (sourcePlugin !== undefined && (rule.sourcePlugin ?? null) !== sourcePlugin))
        policy = { ...policy, ...approvalFields(remaining) }
        break
      }
      case 'undo-approval': {
        const record = this.approvalUndos.get(payload.undoToken)
        const undone = record && prepareApprovalUndo(policy, record, this.modeEpoch)
        if (!undone) {
          this.approvalUndos.delete(payload.undoToken)
          throw new Error(INVALID_APPROVAL_UNDO)
        }
        policy = undone.policy
        message = undone.message
        apply = () => { this.approvalUndos.delete(payload.undoToken) }
        break
      }
      case 'update-keepalive-config': {
        const { patch } = payload
        if (!isRecord(patch) || !Object.keys(patch).every(key => Object.hasOwn(DEFAULT_KEEPALIVE_CONFIG, key))) {
          throw new TypeError('Invalid keepalive configuration patch')
        }
        const config = new KeepaliveCoordinator({ ...keepalive.config, ...patch }).getConfig()
        policy = { ...policy, keepaliveConfig: config }
        keepalive = { ...keepalive, config }
        apply = () => this.coordinator.updateConfig(config)
        break
      }
      case 'set-provider-overrides': {
        const { overrides } = payload
        if (!Array.isArray(overrides) || !overrides.every(isValidProviderOverride)) throw new TypeError('Invalid provider overrides')
        const providerOverrides = structuredClone(overrides)
        policy = { ...policy, providerOverrides }
        apply = () => {
          for (const [id, { turn, admittedProbeGeneration }] of this.sessions) {
            if (!turn) continue
            const profile = resolveProviderProfile(turn.profile.provider, turn.profile.model, providerOverrides)
            turn.profile = profile
            turn.breakpoints = planExplicitBreakpoints(turn.compiledForBreakpoints, profile)
            // Keep the coordinator on the admitted rates until this probe settles.
            if (admittedProbeGeneration !== turn.generation) this.coordinator.updateSessionProfile(id, profile)
          }
        }
        break
      }
      case 'reset-circuit': {
        requireNonEmptyString(payload.sessionId, 'sessionId')
        apply = () => this.coordinator.resetCircuit(payload.sessionId)
        break
      }
      case 'reset-ledger': {
        const reset = new CachelineLedger()
        reset.importState(ledger)
        if (payload.sessionId === undefined) reset.resetAll()
        else {
          requireNonEmptyString(payload.sessionId, 'sessionId')
          reset.resetSession(payload.sessionId)
        }
        ledger = reset.exportState()
        this.stagedLedger = reset
        apply = () => { this.ledger = reset }
        break
      }
      default:
        throw new TypeError('Unknown Cacheline action')
    }

    try {
      await this.storage.save({ version: 1, policy, keepalive, ledger }, () => {
        if (this.policy !== policy) this.policyRevision++
        if (payload.type === 'set-mode' || policy.mode !== this.policy.mode) this.modeEpoch++
        this.policy = policy
        apply?.()
        this.stagedLedger = undefined
        this.hasLocalMutations = true
        this.notify()
      })
    } finally {
      this.stagedLedger = undefined
    }
    return { ok: true, ...(undoToken && { undoToken }), ...(message && { message }), state: this.getSnapshot() }
  }

  /** Read the newest assembly or capture, including sections not yet visible in a turn snapshot. */
  getLiveSectionCandidates(sessionId: string, sectionName: string): readonly SessionSectionView[] {
    const sections = this.sessions.get(sessionId)?.liveSections ?? []
    const suffixStart = this.policy.preserveSuffixPrecedence
      ? sections.findIndex(section => DEFAULT_PROTECTED_SUFFIX_ANCHORS.includes(section.name)) : -1
    return sections.flatMap((section, index) => {
      if (section.name !== sectionName) return []
      const view = sectionView(section)
      // The compiler can label an approved section dynamic while keeping it behind a suffix anchor.
      return [suffixStart !== -1 && index >= suffixStart ? { ...view, zone: 'protected-suffix' } : view]
    })
  }

  /** Returns all tracked sessions, focused first, or only the matching session for a supplied ID. */
  getSnapshot(sessionId?: string): CachelineStateSnapshot {
    const generatedAtMs = this.now()
    const focusedSessionId = this.getEffectiveFocusedSessionId(generatedAtMs)
    const entries = [...this.sessions].filter(([id]) => sessionId === undefined || id === sessionId)
    entries.sort(([left], [right]) => Number(right === focusedSessionId) - Number(left === focusedSessionId)
      || left.localeCompare(right))
    const locks = new Map(this.coordinator.exportState().locks.map(({ sessionId, lock }) => [sessionId, lock]))
    return structuredClone({
      version: 1,
      hostInstanceId: this.hostInstanceId,
      revision: this.stateRevision,
      policyRevision: this.policyRevision,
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
          manualProbe: this.coordinator.evaluateManualProbe(id, generatedAtMs),
          overtimeLock: locks.get(id) ?? null,
          ledger: this.ledger.getSessionSummary(id),
          latestBlame: turn?.blame ?? null,
          latestToolDrift: turn?.toolDrift ?? null,
          latestSections: turn?.sections.map(sectionView) ?? [],
          latestBreakpoints: turn?.breakpoints ?? [],
          lastProbeAtMs: session.lastProbeAtMs ?? null,
          lastProbeError: session.lastProbeError ?? null,
          recentProbes: session.recentProbes ?? [],
          lastTurnAtMs: turn?.latestTurnSnapshot.capturedAtMs ?? null,
          latestUsage: sanitizeUsage(turn?.latestTurnSnapshot.usage),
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
    clearTimeout(this.focusExpiryTimer)
    try {
      await this.runner.dispose()
      await this.mutations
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
      session = { incarnation: ++this.nextSessionIncarnation, generation: 0, isGenerating: false }
      this.sessions.set(sessionId, session)
    }
    return session
  }

  private setGenerating(sessionId: string, generating: boolean): boolean {
    if (this.sessions.get(sessionId)?.isGenerating === generating) return false
    this.getSession(sessionId).isGenerating = generating
    this.coordinator.setGenerating(sessionId, generating)
    return true
  }

  private recordProbe(event: ProbeSettledEvent): void {
    const { sessionId, sessionIncarnation, generation, profile, usage, error, settledAtMs, manual, status } = event
    this.ledger.recordProbe({ sessionId, profile, usage })
    this.stagedLedger?.recordProbe({ sessionId, profile, usage })
    const session = this.sessions.get(sessionId)
    if (session?.incarnation === sessionIncarnation) {
      if (session.admittedProbeGeneration === generation) {
        session.admittedProbeGeneration = undefined
        if (session.turn?.generation === generation) this.coordinator.updateSessionProfile(sessionId, session.turn.profile)
      }
      const cacheReadTokens = usage?.cacheReadTokens
      const entry: SessionProbeLogEntry = {
        atMs: settledAtMs,
        trigger: manual ? 'manual' : 'auto',
        status,
        cacheReadTokens: isNonNegativeNumber(cacheReadTokens) ? cacheReadTokens : null,
        costUsd: probeCostUsd(event),
        error: error ?? null,
      }
      session.recentProbes = [entry, ...(session.recentProbes ?? [])].slice(0, 8)
      if (session.generation === generation) {
        session.lastProbeAtMs = settledAtMs
        session.lastProbeError = error
      }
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
    this.stateRevision++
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
