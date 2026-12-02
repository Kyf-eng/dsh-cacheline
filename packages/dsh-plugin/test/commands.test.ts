import { describe, expect, it, vi } from 'vitest'
import type { PromptSection } from '@dsh-cacheline/core'
import {
  CachelineHostRuntime,
  createCachelineCommand,
  type DshAgent,
  type DshCommandInvocation,
  type CachelinePluginConfig,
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

async function setup(agents = [makeAgent('s1')], config?: CachelinePluginConfig) {
  const runtime = new CachelineHostRuntime({
    llm: { stream: () => chunksOf([{ type: 'finish', reason: { kind: 'stop' } }]) },
    agents: { list: () => agents, get: id => agents.find(agent => agent.session.id === id) },
    sessions: { list: () => agents.map(agent => agent.session), get: id => agents.find(agent => agent.session.id === id)?.session },
    now: () => 1_000_000,
    config,
  })
  await runtime.init()
  const command = createCachelineCommand(runtime)
  const assemble = (sections: PromptSection[], agent = agents[0]!) => {
    const prompt = { sections, contexts: [], variables: {} }
    return runtime.handleSystemPromptAssemble(prompt, { agent }, async () => prompt)
  }
  const invoke = (rawInput: string, agent = agents[0]!, signal = new AbortController().signal) => {
    const invocation: DshCommandInvocation = { commandId: 'c1', agent, rawInput, signal }
    return command.handler(invocation)
  }
  return { runtime, assemble, invoke }
}

describe('/cacheline command', () => {
  it('binds approval to the contributor and exact risk in the invoking session', async () => {
    const first = makeAgent('first')
    const current = makeAgent('current')
    const { runtime, assemble, invoke } = await setup([first, current])
    const sectionName = 'plugin:status'
    try {
      await assemble([{ name: sectionName, sourcePlugin: 'first', text: 'You must stop.' }], first)
      await assemble([{ name: sectionName, sourcePlugin: 'current', text: 'branch: main' }], current)
      expect(await invoke('approve ' + sectionName, first)).toMatchObject({
        kind: 'error', text: expect.stringMatching(/high risk.*imperative-rule.*Cacheline drawer/i),
      })
      const action = vi.spyOn(runtime, 'handleAction')
      expect(await invoke('approve ' + sectionName, current)).toMatchObject({ kind: 'success' })
      expect(action).toHaveBeenCalledExactlyOnceWith({
        type: 'approve-dynamic-section', sessionId: 'current', sectionName,
        sourcePlugin: 'current', reviewedRiskLevel: 'low', reviewedRiskReasons: ['declarative-context'],
      }, expect.any(AbortSignal))
      expect(runtime.getSnapshot().policy.approvedSectionRules).toEqual([{
        sectionName, sourcePlugin: 'current', approvedRiskLevel: 'low', approvedRiskReasons: ['declarative-context'],
      }])
    } finally {
      await runtime.dispose()
    }
  })

  it('refuses absent, ambiguous, immovable, protected-suffix, and review-required approvals', async () => {
    const name = 'context'
    const section = { name, text: 'branch: main' }
    const oldRule = { sectionName: name, sourcePlugin: null, approvedRiskLevel: 'low', approvedRiskReasons: [] } as const
    const { runtime, assemble, invoke } = await setup(undefined, { approvedSectionRules: [oldRule] })
    const initial = runtime.getSnapshot().policy
    const action = vi.spyOn(runtime, 'handleAction')
    try {
      const cases: [PromptSection[], RegExp][] = [
        [[], /no live section.*this session/i],
        [[{ ...section, sourcePlugin: 'one' }, { ...section, sourcePlugin: 'two' }], /multiple contributors.*Cacheline drawer/i],
        [[{ ...section, complete: true }], /immovable/i],
        [[{ name: 'deployment:persona-suffix', text: 'Identity' }, { ...section, text: 'You must stop.' }], /protected suffix/i],
        [[{ ...section, text: 'You should wait.' }], /medium risk.*directive-language.*Cacheline drawer/i],
        [[{ ...section, text: 'You must avoid changing the above.' }], /high risk.*imperative-rule.*positional-reference.*directive-language.*Cacheline drawer/i],
        [[section], /low risk.*declarative-context.*Cacheline drawer/i],
      ]
      for (const [sections, message] of cases) {
        await assemble(sections)
        expect(await invoke('approve ' + name)).toMatchObject({ kind: 'error', text: expect.stringMatching(message) })
      }
      expect(action).not.toHaveBeenCalled()
      expect(runtime.getSnapshot().policy).toEqual(initial)
    } finally {
      await runtime.dispose()
    }
  })

  it('uses the invoking session’s command Undo token to restore only its contributor rule', async () => {
    const first = makeAgent('first')
    const second = makeAgent('second')
    const name = 'shared'
    const original = {
      sectionName: name, sourcePlugin: 'one', approvedRiskLevel: 'medium', approvedRiskReasons: ['declarative-context'],
    } as const
    const other = { ...original, sourcePlugin: 'two' }
    const { runtime, assemble, invoke } = await setup([first, second], { approvedSectionRules: [original, other] })
    try {
      await assemble([{ name, sourcePlugin: 'one', text: 'branch: main' }], first)
      await assemble([{ name, sourcePlugin: 'two', text: 'branch: dev' }], second)
      expect(await invoke('approve ' + name, first)).toMatchObject({ kind: 'success' })
      const afterApproval = runtime.getSnapshot().policy.approvedSectionRules
      expect(afterApproval).toEqual([{ ...original, approvedRiskLevel: 'low' }, other])

      expect(await invoke('undo ' + name, second)).toMatchObject({
        kind: 'error', text: expect.stringMatching(/multiple contributors.*Cacheline drawer/i),
      })
      expect(runtime.getSnapshot().policy.approvedSectionRules).toEqual(afterApproval)
      expect(await invoke('undo ' + name, first)).toMatchObject({ kind: 'success' })
      expect(runtime.getSnapshot().policy.approvedSectionRules).toEqual([original, other])
    } finally {
      await runtime.dispose()
    }
  })

  it('falls back from an invalid command token only when exactly one contributor can be revoked', async () => {
    const { runtime, assemble, invoke } = await setup()
    const name = 'shared'
    const section = { name, text: 'branch: main' }
    const action = vi.spyOn(runtime, 'handleAction')
    try {
      await assemble([section])
      expect(await invoke('approve ' + name)).toMatchObject({ kind: 'success' })
      await assemble([section, { ...section, sourcePlugin: 'other' }])
      const approve = { type: 'approve-dynamic-section', sectionName: name, sessionId: 's1' } as const
      expect((await runtime.handleAction({ ...approve, sourcePlugin: null })).ok).toBe(true)
      expect((await runtime.handleAction({ ...approve, sourcePlugin: 'other' })).ok).toBe(true)
      action.mockClear()

      expect(await invoke('undo ' + name)).toMatchObject({
        kind: 'error', text: expect.stringMatching(/multiple contributors.*Cacheline drawer/i),
      })
      expect(action).toHaveBeenCalledExactlyOnceWith({ type: 'undo-approval', undoToken: expect.any(String) }, expect.any(AbortSignal))
      expect(runtime.getSnapshot().policy.approvedSectionRules.map(rule => rule.sourcePlugin)).toEqual([null, 'other'])

      await runtime.handleAction({ type: 'revoke-dynamic-section', sectionName: name, sourcePlugin: 'other' })
      action.mockClear()
      expect(await invoke('undo ' + name)).toMatchObject({ kind: 'success' })
      expect(action).toHaveBeenCalledExactlyOnceWith({
        type: 'revoke-dynamic-section', sectionName: name, sourcePlugin: null,
      }, expect.any(AbortSignal))
      expect(await invoke('undo ' + name)).toMatchObject({ kind: 'error', text: expect.stringMatching(/no approval found/i) })
    } finally {
      await runtime.dispose()
    }
  })

  it('supports status, lock, unlock, mode, approve, undo, xray, board, help, and error handling', async () => {
    const { runtime, assemble, invoke } = await setup()

    const status = await invoke('')
    expect(status.kind).toBe('success')
    expect(status.text).toContain('Cacheline session s1')
    expect(status.text).toContain('safe-context-only')

    const lockRes = await invoke(' lock 15')
    expect(lockRes.kind).toBe('success')
    expect(runtime.getSnapshot('s1').sessions[0]?.overtimeLock).toEqual({ enabled: true, expiresAtMs: 1_900_000 })

    const unlockRes = await invoke(' unlock')
    expect(unlockRes.kind).toBe('success')
    expect(runtime.getSnapshot('s1').sessions[0]?.overtimeLock).toBeNull()

    const modeRes = await invoke(' mode observe')
    expect(modeRes.kind).toBe('success')
    expect(runtime.getSnapshot().policy.mode).toBe('observe-only')

    await assemble([{ name: 'plugin:my server', text: 'version: 1' }])
    const approveRes = await invoke(' approve plugin:my server')
    expect(approveRes.kind).toBe('success')
    expect(runtime.getSnapshot().policy.approvedDynamicSections).toContain('plugin:my server')

    const undoRes = await invoke(' undo plugin:my server')
    expect(undoRes.kind).toBe('success')
    expect(runtime.getSnapshot().policy.approvedDynamicSections).not.toContain('plugin:my server')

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

    const cancelled = await invoke(' status', undefined, AbortSignal.abort())
    expect(cancelled.kind).toBe('error')

    await runtime.dispose()
  })
})
