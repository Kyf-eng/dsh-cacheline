/**
 * Structural TypeScript contracts matching real DSH 0.2.2-rc.5 host services
 * (verified in Phase 0 — see docs/dsh-0.2.2-api-notes.md).
 * Keeping these structural avoids compile-time coupling to private `@deepseek-ai/*`
 * packages while remaining 100% runtime-compatible with Cordis 4.1.0 inside DSH.
 */
import type { TokenUsage, ToolSchema } from '@dsh-cacheline/core'

export interface DshAssembledSection {
  name: string
  text: string
  interpolate?: boolean
}

export interface DshAssembledContext {
  name: string
  text: string
  interpolate?: boolean
}

export interface DshPromptPresentation {
  sections: DshAssembledSection[]
  contexts: DshAssembledContext[]
  variables: Record<string, string | undefined>
}

export interface DshSession {
  readonly id: string
}

export type DshAgentStatus = 'idle' | 'running'

export interface DshAgent {
  readonly session: DshSession
  readonly status: DshAgentStatus
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  whenIdle(): Promise<void>
}

export interface DshAssembleContext {
  scope?: object
  signal?: AbortSignal
  agent?: DshAgent
}

export interface DshMessageSourceSection {
  readonly name: string
  readonly text?: string
}

export interface DshMessageSource {
  readonly kind: string
  readonly form?: string
  readonly sections?: readonly DshMessageSourceSection[]
  readonly sourcePlugin?: string
}

export interface DshTextBlock {
  readonly type: 'text'
  readonly text: string
}

/** DSH 0.2.2-rc.5 `RequestUserInput`: request-only user input uses content-block arrays. */
export interface DshRequestUserInput {
  readonly role: 'user'
  readonly content: readonly DshTextBlock[]
  readonly id?: never
  readonly source?: never
}

export interface DshRequestMessage {
  readonly role: string
  readonly content: unknown
  readonly id?: string
  readonly source?: DshMessageSource
  readonly [key: string]: unknown
}

export interface DshGenerateOptions {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
  readonly messages: readonly (DshRequestMessage | DshRequestUserInput)[]
  readonly system?: string
  readonly tools?: readonly ToolSchema[]
  readonly toolHistory?: unknown
  readonly temperature?: number
  readonly maxTokens?: number
  readonly stop?: readonly string[]
  readonly signal?: AbortSignal
  readonly sessionId?: string
  readonly purpose?: string
}

export interface DshLlmFailure {
  readonly code?: string
  readonly message?: string
  readonly [key: string]: unknown
}

/** Matches DSH 0.2.2-rc.5 `FinishReason` discriminated union from `@deepseek-ai/dsh-llm`. */
export type DshFinishReason =
  | { readonly kind: 'stop' }
  | { readonly kind: 'tool-calls' }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'aborted'; readonly failure?: DshLlmFailure }
  | { readonly kind: 'error'; readonly failure?: DshLlmFailure }
  | { readonly kind: string; readonly failure?: DshLlmFailure }

export type DshStreamChunk =
  | { readonly type: 'block-start'; readonly index: number; readonly blockType: string }
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'tool-call-delta'; readonly index: number; readonly id: string; readonly name?: string; readonly argumentsDelta: string }
  | { readonly type: 'block-end'; readonly index: number; readonly block: unknown }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'finish'; readonly reason: DshFinishReason; readonly replayState?: unknown }

export interface DshLlmRuntime {
  stream(options: DshGenerateOptions): AsyncIterable<DshStreamChunk>
}

export interface DshAgentsService {
  list(): readonly DshAgent[]
  get(id: string): DshAgent | undefined
}

export interface DshSessionsService {
  list(): readonly DshSession[]
  get(id: string): DshSession | undefined
}

export interface DshSessionEvent {
  readonly type: string
  readonly [key: string]: unknown
}

export interface DshCommandInvocation {
  readonly commandId: string
  readonly agent: DshAgent
  readonly rawInput: string
  readonly attachments?: readonly unknown[]
  readonly signal: AbortSignal
}

export type DshCommandResult =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string }

export interface DshCommandDefinition {
  readonly definitionId?: string
  readonly name: string
  readonly description: string
  readonly recordInput?: boolean
  readonly handler: (invocation: DshCommandInvocation) => DshCommandResult | Promise<DshCommandResult>
}

export interface DshCommandsService {
  register(definition: DshCommandDefinition): () => void
}

export interface DshKvUnitDescriptor {
  readonly name: string
  readonly version: number
  readonly tables: readonly string[]
  readonly hasGlobal: boolean
  readonly layout?: 'single' | 'per-record'
  readonly compatibleVersions?: readonly number[]
}

export interface DshKvUnit {
  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }>
  putRecord(table: string, key: string, value: unknown): Promise<void>
  deleteRecord(table: string, key: string): Promise<void>
  setGlobal(value: unknown): Promise<void>
  close(): Promise<void>
}

export interface DshStorageService {
  readonly backend?: {
    get(name: string): { readonly kv?: { open(descriptor: DshKvUnitDescriptor): Promise<DshKvUnit> } } | undefined
  }
}

export interface DshConnectionFetchRoute {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

export interface DshConnectionService {
  readonly fetch: {
    register(route: DshConnectionFetchRoute): () => Promise<void>
  }
}

export type DshDisposer = () => void | Promise<void>

/** Cordis 4.1.0 `ctx.inject()` returns a Fiber object exposing `dispose()`. */
export interface DshCordisFiber {
  dispose(): void | Promise<void>
}

export interface DshHostContext {
  readonly llm: DshLlmRuntime
  readonly systemPrompt: object
  readonly agents: DshAgentsService
  readonly sessions: DshSessionsService
  readonly commands?: DshCommandsService
  readonly storage?: DshStorageService
  readonly connection?: DshConnectionService
  readonly logger?: (name: string) => { info(...args: unknown[]): void; warn(...args: unknown[]): void; error(...args: unknown[]): void }

  on(
    event: 'system-prompt/assemble',
    listener: (
      assembly: DshPromptPresentation,
      context: DshAssembleContext,
      next: () => Promise<DshPromptPresentation>,
    ) => Promise<DshPromptPresentation>,
    options?: { prepend?: boolean },
  ): () => void
  on(
    event: 'llm/stream',
    listener: (
      options: DshGenerateOptions,
      next: () => AsyncIterable<DshStreamChunk>,
    ) => AsyncIterable<DshStreamChunk>,
    options?: { prepend?: boolean },
  ): () => void
  on(
    event: 'agent/status',
    listener: (payload: { readonly agent: DshAgent; readonly status: DshAgentStatus }) => void,
  ): () => void
  on(
    event: 'session/event',
    listener: (session: DshSession, event: DshSessionEvent) => void,
  ): () => void
  on(
    event: 'session/disposed',
    listener: (session: DshSession) => void,
  ): () => void

  effect(callback: () => void | DshDisposer | Generator<DshDisposer, void, void>, label?: string): () => void
  inject?(deps: readonly string[], callback: (ctx: DshHostContext) => void): DshCordisFiber | DshDisposer
}
