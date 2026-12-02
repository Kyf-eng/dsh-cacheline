import { describe, expect, it } from 'vitest'
import {
  CachelineHostRuntime,
  createCachelineCommand,
  type DshAgent,
  type DshCommandInvocation,
  type DshStreamChunk,
} from '../src/host/index.js'

function makeAgent(sessionId: string): DshAgent {
  return {
    session: { id: sessionId },
    status: 'idle',
    async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
    async whenIdle() {},
  }
}

async function* chunksOf(chunks: readonly DshStreamChunk[]): AsyncIterable<DshStreamChunk> {
  for (const chunk of chunks) yield chunk
}

describe('/cacheline command', () => {
  it('binds approval to the contributor and exact risk in the invoking session', async () => {
    const agents = [makeAgent('first'), makeAgent('current')]
    const runtime = new CachelineHostRuntime({
      llm: { stream: () => chunksOf([]) }, isAgentLoopRequest: () => true,
      agents: { list: () => agents, get: id => agents.find(agent => agent.session.id === id) },
      sessions: { list: () => agents.map(agent => agent.session), get: id => agents.find(agent => agent.session.id === id)?.session },
    })
    await runtime.init()
    const sectionName = 'plugin:status'
    for (const [index, agent] of agents.entries()) {
      const presentation = {
        sections: [{ name: sectionName, sourcePlugin: agent.session.id, text: index === 0 ? 'You must stop.' : 'branch: main' }],
        variables: {}, contexts: [],
      }
      await runtime.handleSystemPromptAssemble(presentation, { agent }, async () => presentation)
    }
    const response = await createCachelineCommand(runtime).handler({
      agent: agents[1]!, rawInput: 'approve ' + sectionName, commandId: 'approve', signal: new AbortController().signal,
    })
    expect(response.kind).toBe('success')
    expect(runtime.getSnapshot().policy.approvedSectionRules).toEqual([{
      sectionName, sourcePlugin: 'current', approvedRiskLevel: 'low', approvedRiskReasons: ['declarative-context'],
    }])
    await runtime.dispose()
  })

  it('supports status, lock, unlock, mode, approve, undo, xray, board, help, and error handling', async () => {
    const agent = makeAgent('s1')
    const runtime = new CachelineHostRuntime({
      llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
      agents: { list: () => [agent], get: () => agent },
      sessions: { list: () => [agent.session], get: () => agent.session },
      now: () => 1_000_000,
    })
    await runtime.init()
    const cmd = createCachelineCommand(runtime)

    const invoke = (rawInput: string, aborted = false) => {
      const controller = new AbortController()
      if (aborted) controller.abort()
      const inv: DshCommandInvocation = {
        commandId: 'c1',
        agent,
        rawInput,
        signal: controller.signal,
      }
      return cmd.handler(inv)
    }

    const status = await invoke('')
    expect(status.kind).toBe('success')
    expect(status.text).toContain('Cacheline session s1')
    expect(status.text).toContain('safe-context-only')

    const lockRes = await invoke(' lock 15')
    expect(lockRes.kind).toBe('success')
    expect(runtime.getSnapshot('s1').sessions[0]?.overtimeLock?.enabled).toBe(true)

    const unlockRes = await invoke(' unlock')
    expect(unlockRes.kind).toBe('success')
    expect(runtime.getSnapshot('s1').sessions[0]?.overtimeLock).toBeNull()

    const modeRes = await invoke(' mode observe')
    expect(modeRes.kind).toBe('success')
    expect(runtime.getSnapshot().policy.mode).toBe('observe-only')

    const approveRes = await invoke(' approve mcp:my server')
    expect(approveRes.kind).toBe('success')
    expect(runtime.getSnapshot().policy.approvedDynamicSections).toContain('mcp:my server')

    const undoRes = await invoke(' undo mcp:my server')
    expect(undoRes.kind).toBe('success')
    expect(runtime.getSnapshot().policy.approvedDynamicSections).not.toContain('mcp:my server')

    const xray = await invoke(' xray')
    expect(xray.kind).toBe('success')
    expect(xray.text).toContain('No prompt diff yet')

    const board = await invoke(' board')
    expect(board.kind).toBe('success')

    const help = await invoke(' help')
    expect(help.kind).toBe('success')
    expect(help.text).toContain('/cacheline lock')

    const bad = await invoke(' bogus')
    expect(bad.kind).toBe('error')

    const cancelled = await invoke(' status', true)
    expect(cancelled.kind).toBe('error')

    await runtime.dispose()
  })
})
