import { describe, expect, it } from 'vitest'
import {
  buildTurnSnapshot,
  diffTurnSnapshots,
  resolveProviderProfile,
} from '../src/index.js'

describe('blame', () => {
  it('treats pure message append as a 100% prefix match with zero waste and new-tail segment', () => {
    const prev = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [{ name: 'deployment:persona-prefix', text: '你好，这是稳态提示词。' }],
      tools: [{ name: 'read', parameters: { a: 1, b: 2 } }],
      messages: [{ role: 'user', content: '第一步' }],
      usage: { inputTokens: 100, outputTokens: 20, cacheWriteTokens: 1000 },
    })

    const next = buildTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: 2000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [{ name: 'deployment:persona-prefix', text: '你好，这是稳态提示词。' }],
      tools: [{ name: 'read', parameters: { a: 1, b: 2 } }],
      messages: [
        { role: 'user', content: '第一步' },
        { role: 'assistant', content: '收到' },
        { role: 'user', content: '第二步' },
      ],
      usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 1000 },
    })

    const report = diffTurnSnapshots(prev, next)
    expect(report.sameRoute).toBe(true)
    expect(report.firstDifferenceByte).toBeNull()
    expect(report.wastedBytes).toBe(0)
    expect(report.estimatedWastedTokens).toBe(0)
    expect(report.culprit).toBeNull()
    expect(report.matchingPrefixBytes).toBe(prev.byteLength)
    expect(report.localPrefixMatchRatio).toBeLessThan(1)
    expect(report.providerHitRate).toBeCloseTo(1000 / 1080, 6)
    expect(report.segments.some(s => s.status === 'cached')).toBe(true)
    expect(report.segments.some(s => s.status === 'new-tail')).toBe(true)
  })

  it('pinpoints multi-byte UTF-8 section mutation, volatile variable inside high-risk rule, and recommends fixing plugin instead of blind reorder', () => {
    const prev = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [
        { name: 'deployment:persona-prefix', text: '你必须遵守规范，当前时刻：{{clock}}。' },
        { name: 'tool:bash', text: 'Check exit codes.' },
      ],
      variables: { clock: '10:00' },
    })
    const next = buildTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: 2000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [
        { name: 'deployment:persona-prefix', text: '你必须遵守规范，当前时刻：{{clock}}。' },
        { name: 'tool:bash', text: 'Check exit codes.' },
      ],
      variables: { clock: '10:01' },
    })

    const claude = resolveProviderProfile('anthropic', 'claude-sonnet-4-5')
    const report = diffTurnSnapshots(prev, next, { pricing: claude.pricing! })
    expect(report.firstDifferenceByte).not.toBeNull()
    expect(report.wastedBytes).toBeGreaterThan(0)
    expect(report.estimatedWastedUsd).toBeGreaterThan(0)
    expect(report.culprit).not.toBeNull()
    expect(report.culprit?.attribution.sectionName).toBe('deployment:persona-prefix')
    expect(report.culprit?.attribution.confidence).toBe('built-in')
    expect(report.culprit?.volatileVariables).toContain('clock')
    expect(report.culprit?.recommendation).toBe('fix-variable-or-plugin')

    expect(report.segments.some(s => s.status === 'mutated')).toBe(true)
    expect(report.segments.some(s => s.status === 'invalidated-downstream')).toBe(true)
  })

  it('honestly marks unknown third-party sections as section-name-only and recommends review-dynamic-section for low-risk text', () => {
    const prev = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'openai',
      model: 'gpt-4.1',
      sections: [
        { name: 'thirdparty:status-bar', text: 'tab: index.ts\nlines: 40' },
        { name: 'tool:bash', text: 'Check exit codes.' },
      ],
    })
    const next = buildTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: 2000,
      provider: 'openai',
      model: 'gpt-4.1',
      sections: [
        { name: 'thirdparty:status-bar', text: 'tab: app.ts\nlines: 42' },
        { name: 'tool:bash', text: 'Check exit codes.' },
      ],
    })

    const report = diffTurnSnapshots(prev, next)
    expect(report.culprit?.attribution.confidence).toBe('section-name-only')
    expect(report.culprit?.attribution.label).toBe('thirdparty:status-bar')
    expect(report.culprit?.attribution.sourcePlugin).toBeUndefined()
    expect(report.culprit?.recommendation).toBe('review-dynamic-section')
  })

  it('attributes DSH time-context message snapshot mutations cleanly via message.source.sections', () => {
    const prev = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      sections: [{ name: 'deployment:persona-prefix', text: 'Static' }],
      messages: [
        {
          role: 'user',
          content: 'Current time: 10:00',
          source: {
            kind: 'time-context',
            form: 'snapshot',
            sections: [{ name: 'time-context', text: 'Current time: 10:00' }],
          },
        },
        { role: 'user', content: 'Hello' },
      ],
    })
    const next = buildTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: 2000,
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      sections: [{ name: 'deployment:persona-prefix', text: 'Static' }],
      messages: [
        {
          role: 'user',
          content: 'Current time: 10:05',
          source: {
            kind: 'time-context',
            form: 'snapshot',
            sections: [{ name: 'time-context', text: 'Current time: 10:05' }],
          },
        },
        { role: 'user', content: 'Hello' },
      ],
    })

    const report = diffTurnSnapshots(prev, next)
    expect(report.culprit?.attribution.kind).toBe('message')
    expect(report.culprit?.attribution.sourceKind).toBe('time-context')
    expect(report.culprit?.attribution.confidence).toBe('built-in')
    expect(report.culprit?.attribution.label).toBe('Time context')
  })

  it('detects raw tool schema key-order drift when buildTurnSnapshot receives raw tools', () => {
    const prev = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [{ name: 'deployment:persona-prefix', text: 'Static' }],
      tools: [{ name: 'read', parameters: { a: 1, b: 2 } }],
    })
    const next = buildTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: 2000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [{ name: 'deployment:persona-prefix', text: 'Static' }],
      tools: [{ name: 'read', parameters: { b: 2, a: 1 } }],
    })

    const report = diffTurnSnapshots(prev, next)
    expect(report.firstDifferenceByte).not.toBeNull()
    expect(report.culprit?.attribution.kind).toBe('tool')
    expect(report.culprit?.attribution.label).toBe('Tool (read)')
    expect(report.culprit?.recommendation).toBe('inspect-source')
  })

  it('blames the deleted middle section rather than its unchanged successor', () => {
    const prev = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [
        { name: 'deployment:persona-prefix', text: 'Header' },
        { name: 'custom:clock', text: 'time: 10:00' },
        { name: 'plan:policy', text: 'Plan rules.' },
      ],
    })
    const next = buildTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: 2000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [
        { name: 'deployment:persona-prefix', text: 'Header' },
        { name: 'plan:policy', text: 'Plan rules.' },
      ],
    })

    const report = diffTurnSnapshots(prev, next)
    expect(report.culprit?.attribution.sectionName).toBe('custom:clock')
  })

  it('does not falsely blame an unchanged variable whose exclusive endByte borders a mutated character', () => {
    const prev = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [{ name: 'custom:tpl', text: '{{v}}x' }],
      variables: { v: '界' },
    })
    const next = buildTurnSnapshot({
      sessionId: 's1',
      generation: 2,
      capturedAtMs: 2000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      sections: [{ name: 'custom:tpl', text: '{{v}}y' }],
      variables: { v: '界' },
    })

    const report = diffTurnSnapshots(prev, next)
    expect(report.culprit?.volatileVariables).toEqual([])
  })

  it('does not match message source section spans inside JSON escape sequences like \\n', () => {
    const snap = buildTurnSnapshot({
      sessionId: 's1',
      generation: 1,
      capturedAtMs: 1000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      messages: [
        {
          role: 'user',
          content: '界\nn',
          source: {
            kind: 'time-context',
            form: 'snapshot',
            sections: [{ name: 'time-context', text: 'n' }],
          },
        },
      ],
    })
    const msgPart = snap.parts.find(p => p.attribution.kind === 'message')!
    const payloadSpan = msgPart.attributionSpans![0]!
    const bytes = new TextEncoder().encode(snap.prefixText)
    const matchedRaw = new TextDecoder().decode(bytes.slice(payloadSpan.startByte, payloadSpan.endByte))
    expect(matchedRaw).toBe('n')
    // Must point to the literal 'n' AFTER '\\n', not inside '\\n'
    const beforeRaw = new TextDecoder().decode(bytes.slice(msgPart.startByte, payloadSpan.startByte))
    expect(beforeRaw).toContain('\\n')
  })
})
