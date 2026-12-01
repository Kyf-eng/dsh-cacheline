import { createCachelineCommand } from './commands.js'
import type {
  DshCommandsService,
  DshConnectionService,
  DshCordisFiber,
  DshDisposer,
  DshHostContext,
  DshStorageService,
} from './dsh-types.js'
import { registerCachelineHttpBridge } from './http-bridge.js'
import { CachelineHostRuntime, type CachelinePluginConfig } from './runtime.js'

export * from './commands.js'
export * from './dsh-types.js'
export * from './http-bridge.js'
export * from './keepalive-runner.js'
export * from './runtime.js'
export * from './storage.js'
export * from '../shared/protocol.js'
export * from '../shared/routes.js'
export type { CachelinePluginConfig as Config } from './runtime.js'

export const name = 'dsh-cacheline'
export const inject = ['llm', 'systemPrompt', 'agents', 'sessions'] as const

function toDisposer(handle: DshCordisFiber | DshDisposer): DshDisposer {
  if (typeof handle === 'function') return handle
  return () => handle.dispose()
}

export function apply(ctx: DshHostContext, config?: CachelinePluginConfig): void {
  const logger = ctx.logger?.(name)
  // NEVER read optional `ctx.storage` directly on the root context: Cordis 4.1.0
  // throws when accessing an uninjected service. Storage attaches via child inject below.
  const runtime = new CachelineHostRuntime({
    llm: ctx.llm,
    agents: ctx.agents,
    sessions: ctx.sessions,
    config,
    logger,
  })
  const activeCommandOps = new Set<Promise<unknown>>()

  const mountCommands = (commands: DshCommandsService): DshDisposer => {
    const command = createCachelineCommand(runtime)
    return commands.register({
      ...command,
      handler(invocation) {
        const operation = Promise.resolve().then(() => command.handler(invocation))
        activeCommandOps.add(operation)
        const forgetOperation = () => {
          activeCommandOps.delete(operation)
        }
        void operation.then(forgetOperation, forgetOperation)
        return operation
      },
    })
  }

  const mountConnection = (connection: DshConnectionService): DshDisposer => {
    const bridge = registerCachelineHttpBridge(connection, runtime)
    return () => bridge.dispose()
  }

  const mountStorage = (storage: DshStorageService): DshDisposer => {
    void runtime.attachStorage(storage).catch((error: unknown) => {
      logger?.warn('Cacheline storage attach failed', error)
    })
    return () => runtime.detachStorage()
  }

  ctx.effect(function* () {
    // Cordis unwinds yielded disposers in LIFO order:
    // 1. Optional child injections & event listeners unregister first.
    // 2. Active probes abort BEFORE draining in-flight commands (so `/cacheline ping` settles immediately).
    // 3. Commands drain, then runtime flushes & closes storage.
    yield async () => {
      runtime.abortActiveProbes()
      await Promise.allSettled(activeCommandOps)
      await runtime.dispose()
    }

    // Mount optional storage backend BEFORE init() so when already ready,
    // storage attaches synchronously before init() runs load().
    if (ctx.inject) {
      yield toDisposer(ctx.inject(['storage', 'storage.backend.json'], (scope) => {
        const { storage } = scope
        if (storage) scope.effect(() => mountStorage(storage), 'dsh-cacheline: storage')
      }))
    } else if (ctx.storage) {
      yield mountStorage(ctx.storage)
    }

    yield ctx.on('system-prompt/assemble', runtime.handleSystemPromptAssemble.bind(runtime))
    yield ctx.on('llm/stream', runtime.wrapLlmStream.bind(runtime))
    yield ctx.on('agent/status', ({ agent, status }) => runtime.handleAgentStatus(agent, status))
    yield ctx.on('session/event', runtime.handleSessionEvent.bind(runtime))
    yield ctx.on('session/disposed', runtime.handleSessionDisposed.bind(runtime))

    if (ctx.inject) {
      yield toDisposer(ctx.inject(['commands'], (scope) => {
        const { commands } = scope
        if (commands) scope.effect(() => mountCommands(commands), 'dsh-cacheline: commands')
      }))
      yield toDisposer(ctx.inject(['connection'], (scope) => {
        const { connection } = scope
        if (connection) scope.effect(() => mountConnection(connection), 'dsh-cacheline: connection')
      }))
    } else {
      if (ctx.commands) yield mountCommands(ctx.commands)
      if (ctx.connection) yield mountConnection(ctx.connection)
    }

    void runtime.init().catch((error: unknown) => {
      logger?.warn('Cacheline runtime initialization failed', error)
    })
  }, 'dsh-cacheline: lifecycle')
}
