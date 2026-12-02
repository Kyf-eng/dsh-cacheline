import { describe, expect, it } from 'vitest'
import {
  assessSectionRisk,
  canonicalizeJsonValue,
  canonicalizeTools,
  compilePrompt,
  detectToolSchemaDrift,
  interpolateSectionText,
  isSectionApprovalSatisfied,
  planExplicitBreakpoints,
  resolveProviderProfile,
  type DynamicSectionApproval,
  type PromptSection,
  type ToolSchema,
} from '../src/index.js'

const encoder = new TextEncoder()

describe('linker: interpolation', () => {
  it('interpolates DSH {{variable}} references with exact UTF-8 byte spans', () => {
    const res = interpolateSectionText('你好 {{user_name}}! 🚀 模式={{mode}}', {
      user_name: '世界',
      mode: 'safe',
    })
    expect(res.text).toBe('你好 世界! 🚀 模式=safe')
    const bytes = encoder.encode(res.text)
    expect(res.variables).toHaveLength(2)

    const v0 = res.variables[0]!
    expect(v0.name).toBe('user_name')
    expect(new TextDecoder().decode(bytes.slice(v0.startByte, v0.endByte))).toBe('世界')

    const v1 = res.variables[1]!
    expect(v1.name).toBe('mode')
    expect(new TextDecoder().decode(bytes.slice(v1.startByte, v1.endByte))).toBe('safe')
  })

  it('respects interpolate: false and throws on malformed or unresolved references when table is supplied', () => {
    expect(interpolateSectionText('literal {{bad!}}', { ok: '1' }, false)).toEqual({
      text: 'literal {{bad!}}',
      variables: [],
    })
    expect(() => interpolateSectionText('bad {{NotLower}}', { notlower: '1' })).toThrow(/malformed/i)
    expect(() => interpolateSectionText('missing {{nope}}', {})).toThrow(/unknown prompt variable/i)
    expect(() => interpolateSectionText('undef {{x}}', { x: undefined })).toThrow(/has no value/i)
  })
})

describe('linker: risk assessment', () => {
  it('marks DSH built-in anchors, tool instructions, complete sections, imperative rules, and positional refs as high risk', () => {
    expect(assessSectionRisk({ name: 'deployment:persona-prefix', text: 'Hi' }).level).toBe('high')
    expect(assessSectionRisk({ name: 'tools:ptc-only', text: 'info' }).level).toBe('high')
    expect(assessSectionRisk({ name: 'tools:sdk', text: 'sdk info' }).level).toBe('high')
    expect(assessSectionRisk({ name: 'tool:structured_output', text: 'format' }).level).toBe('high')
    expect(assessSectionRisk({ name: 'custom:complete', text: 'state: ok', complete: true }).level).toBe('high')
    expect(assessSectionRisk({ name: 'custom:rule', text: 'You MUST never skip tests.' }).level).toBe('high')
    expect(assessSectionRisk({ name: 'custom:zh-rule', text: '必须先读文件再修改。' }).level).toBe('high')
    expect(assessSectionRisk({ name: 'custom:pos', text: 'Follow the instructions above carefully.' }).level).toBe('high')
    expect(assessSectionRisk({ name: 'custom:zh-pos', text: '请结合上述约定执行。' }).level).toBe('high')
  })

  it('marks MCP mixed context and unknown third-party text as medium, and pure declarative context as low', () => {
    expect(assessSectionRisk({ name: 'mcp:linear', text: 'workspace: acme' }).level).toBe('medium')
    expect(assessSectionRisk({ name: 'custom:unknown', text: 'General background prose here.' }).level).toBe('medium')
    expect(assessSectionRisk({
      name: 'custom:clock',
      text: 'now: 2026-12-01T10:00:00Z\nbranch: main',
      volatility: 'dynamic-context',
    }).level).toBe('low')
  })
})

describe('linker: safe-by-default prompt compilation & model quality invariants', () => {
  const baseSections: PromptSection[] = [
    { name: 'deployment:persona-prefix', text: 'Core identity.' },
    { name: 'custom:telemetry', text: 'branch: main\ntick: 1', volatility: 'dynamic-context', reorderSafe: true },
    { name: 'custom:blackbox', text: 'Third-party plugin notes.' },
    { name: 'custom:rule-dynamic', text: 'You MUST validate every path.', volatility: 'dynamic-context', reorderSafe: true },
    { name: 'tool:bash', text: 'Check exit codes.' },
    { name: 'tool:structured_output', text: 'Return JSON schema.' },
    { name: 'deployment:persona-suffix', text: 'Final override suffix.' },
  ]

  it('observe-only mode makes zero section or tool reordering changes', () => {
    const rawTools: ToolSchema[] = [
      { name: 'z_tool', parameters: { b: 2, a: 1 } },
      { name: 'a_tool', parameters: { y: 2, x: 1 } },
    ]
    const res = compilePrompt(baseSections, rawTools, { mode: 'observe-only' })
    expect(res.reordered).toBe(false)
    expect(res.sections.map(s => s.name)).toEqual(baseSections.map(s => s.name))
    expect(res.tools.map(t => t.name)).toEqual(['z_tool', 'a_tool'])
    expect(JSON.stringify(res.tools[0]?.parameters)).toBe('{"b":2,"a":1}')
  })

  it('treats positional-reference sections as directional ordering barriers so referenced neighbors never shift', () => {
    const withBackward: PromptSection[] = [
      { name: 'custom:region', text: 'region: EU', volatility: 'dynamic-context', reorderSafe: true },
      { name: 'custom:rule', text: 'Use the region listed above for compliance.' },
      { name: 'tool:bash', text: 'Check exit codes.' },
    ]
    const resBack = compilePrompt(withBackward, [], { mode: 'safe-context-only' })
    expect(resBack.sections.map(s => s.name)).toEqual(['custom:region', 'custom:rule', 'tool:bash'])
    expect(resBack.reordered).toBe(false)

    const withForward: PromptSection[] = [
      { name: 'custom:rule', text: 'Use the region in the immediately following section.' },
      { name: 'custom:eu', text: 'region: EU', volatility: 'dynamic-context', reorderSafe: true },
      { name: 'custom:us', text: 'region: US' },
    ]
    const resFwd = compilePrompt(withForward, [], { mode: 'safe-context-only' })
    expect(resFwd.sections.map(s => s.name)).toEqual(['custom:rule', 'custom:eu', 'custom:us'])
    expect(resFwd.reordered).toBe(false)
  })

  it('starts protected tail at the earliest configured suffix anchor even when followed by a dynamic section and fixed footer', () => {
    const suffixFirst: PromptSection[] = [
      { name: 'tool:structured_output', text: 'Return JSON schema.' },
      { name: 'custom:clock', text: 'tick: 1', volatility: 'dynamic-context', reorderSafe: true },
      { name: 'custom:footer', text: 'Fixed footer.' },
    ]
    const res = compilePrompt(suffixFirst, [], { preserveSuffixPrecedence: true })
    expect(res.sections.map(s => s.name)).toEqual([
      'tool:structured_output',
      'custom:clock',
      'custom:footer',
    ])
    expect(res.reordered).toBe(false)
  })

  it('complete: true section disables all reordering even in with-approved-overrides mode', () => {
    const withComplete: PromptSection[] = [
      ...baseSections,
      { name: 'custom:override-all', text: 'Complete prompt', complete: true },
    ]
    const res = compilePrompt(withComplete, [], {
      mode: 'with-approved-overrides',
      approvedDynamicSections: ['custom:blackbox', 'custom:telemetry'],
    })
    expect(res.reordered).toBe(false)
    expect(res.sections.map(s => s.name)).toEqual(withComplete.map(s => s.name))
  })

  it('safe-context-only moves ONLY low/medium explicitly reorderSafe dynamic context, BEFORE protected suffix anchors', () => {
    const res = compilePrompt(baseSections, [], {
      mode: 'safe-context-only',
      preserveSuffixPrecedence: true,
    })
    expect(res.reordered).toBe(true)
    // custom:telemetry moves AFTER tool:bash and BEFORE tool:structured_output & deployment:persona-suffix!
    // custom:blackbox stays in place (unapproved unknown)
    // custom:rule-dynamic stays in place (high-risk imperative rule!)
    expect(res.sections.map(s => s.name)).toEqual([
      'deployment:persona-prefix',
      'custom:blackbox',
      'custom:rule-dynamic',
      'tool:bash',
      'custom:telemetry',
      'tool:structured_output',
      'deployment:persona-suffix',
    ])
    expect(res.sections.find(s => s.name === 'custom:telemetry')?.zone).toBe('dynamic')
    expect(res.sections.find(s => s.name === 'tool:structured_output')?.zone).toBe('protected-suffix')
    expect(res.sections.find(s => s.name === 'deployment:persona-suffix')?.zone).toBe('protected-suffix')

    const bytes = encoder.encode(res.systemText)
    const bash = res.sections.find(s => s.name === 'tool:bash')!
    expect(res.stablePrefixEndByte).toBe(bash.endByte)
    expect(new TextDecoder().decode(bytes.slice(bash.startByte, bash.endByte))).toBe('Check exit codes.')
  })

  it('with-approved-overrides moves approved blackbox sections and supports instant undo', () => {
    const moved = compilePrompt(baseSections, [], {
      mode: 'with-approved-overrides',
      approvedDynamicSections: ['custom:blackbox'],
      preserveSuffixPrecedence: true,
    })
    expect(moved.sections.map(s => s.name)).toEqual([
      'deployment:persona-prefix',
      'custom:rule-dynamic',
      'tool:bash',
      'custom:telemetry',
      'custom:blackbox',
      'tool:structured_output',
      'deployment:persona-suffix',
    ])

    // Instant undo by removing approval restores original placement relative to static peers
    const undone = compilePrompt(baseSections, [], {
      mode: 'with-approved-overrides',
      approvedDynamicSections: [],
      preserveSuffixPrecedence: true,
    })
    expect(undone.sections.map(s => s.name)).toEqual([
      'deployment:persona-prefix',
      'custom:blackbox',
      'custom:rule-dynamic',
      'tool:bash',
      'custom:telemetry',
      'tool:structured_output',
      'deployment:persona-suffix',
    ])
  })

  it('never allows approvedDynamicSections to move immovable anchors or tool instructions', () => {
    const res = compilePrompt(baseSections, [], {
      mode: 'with-approved-overrides',
      approvedDynamicSections: ['deployment:persona-prefix', 'tool:bash', 'tool:structured_output'],
    })
    expect(res.sections.find(s => s.name === 'deployment:persona-prefix')?.zone).toBe('static-prefix')
    expect(res.sections.find(s => s.name === 'tool:bash')?.zone).toBe('static-prefix')
    expect(res.sections.find(s => s.name === 'tool:structured_output')?.zone).toBe('protected-suffix')
  })

  it('binds an override to its contributor, maximum risk and reviewed reasons, including after interpolation', () => {
    const rule: DynamicSectionApproval = {
      sectionName: 'custom:live', sourcePlugin: 'one', approvedRiskLevel: 'low', approvedRiskReasons: ['declarative-context'],
    }
    const compiled = (value: string, sourcePlugin = 'one', rules: DynamicSectionApproval[] = [rule]) => compilePrompt([
      { name: rule.sectionName, sourcePlugin, text: 'status: {{value}}' },
      { name: 'tool:bash', text: 'Tool guidance' },
    ], [], {
      mode: 'with-approved-overrides', variables: { value },
      approvedDynamicSections: [rule.sectionName], approvedDynamicSectionRules: rules,
    })
    expect(compiled('ready').reordered).toBe(true)
    for (const result of [compiled('You MUST stop'), compiled('should stop'), compiled('see above'),
      compiled('ready', 'two'), compiled('ready', 'one', [])]) {
      expect(result.sections[0]).toMatchObject({ name: rule.sectionName, zone: 'static-prefix' })
      expect(result.reordered).toBe(false)
    }
    const high: DynamicSectionApproval = { ...rule, approvedRiskLevel: 'high', approvedRiskReasons: ['imperative-rule'] }
    expect(compiled('must stop', 'one', [high]).reordered).toBe(true)
    for (const text of ['must avoid errors', 'must see below']) {
      const section = compiled(text, 'one', [high]).sections[0]!
      expect(section.risk.level).toBe('high')
      expect(isSectionApprovalSatisfied(section, high)).toBe(false)
      expect(section.zone).toBe('static-prefix')
    }
    const low = compiled('ready').sections.find(section => section.name === rule.sectionName)!
    expect(isSectionApprovalSatisfied({ ...low, sourcePlugin: undefined }, { ...rule, sourcePlugin: null })).toBe(true)
    expect(isSectionApprovalSatisfied(low, { ...rule, sectionName: 'other' })).toBe(false)
    expect(isSectionApprovalSatisfied({ ...low, risk: { ...low.risk, level: 'medium' } }, rule)).toBe(false)
  })

  it('preserves relative order of ordinary sections interleaved inside the protected tail', () => {
    const interleaved: PromptSection[] = [
      { name: 'deployment:persona-prefix', text: 'Core' },
      { name: 'custom:dyn', text: 'tick: 1', volatility: 'dynamic-context', reorderSafe: true },
      { name: 'tool:structured_output', text: 'Output schema' },
      { name: 'custom:tail-note', text: 'Follows structured output' },
      { name: 'deployment:persona-suffix', text: 'Suffix' },
    ]
    const res = compilePrompt(interleaved, [], { preserveSuffixPrecedence: true })
    expect(res.sections.map(s => s.name)).toEqual([
      'deployment:persona-prefix',
      'custom:dyn',
      'tool:structured_output',
      'custom:tail-note',
      'deployment:persona-suffix',
    ])
  })
})

describe('linker: tools canonicalization, drift, and explicit breakpoints', () => {
  it('sorts tools by UTF-16 code units and recursively sorts JSON schema keys while preserving array order', () => {
    const tools: ToolSchema[] = [
      {
        name: 'zebra',
        parameters: {
          type: 'object',
          required: ['z', 'a'],
          properties: { z: { type: 'string' }, a: { enum: ['second', 'first'], type: 'string' } },
        },
      },
      {
        name: 'alpha',
        parameters: { b: 1, a: 2 },
      },
    ]

    const canonical = canonicalizeTools(tools)
    expect(canonical.map(t => t.name)).toEqual(['alpha', 'zebra'])
    expect(JSON.stringify(canonical[0]?.parameters)).toBe('{"a":2,"b":1}')
    expect(JSON.stringify(canonical[1]?.parameters)).toBe(
      '{"properties":{"a":{"enum":["second","first"],"type":"string"},"z":{"type":"string"}},"required":["z","a"],"type":"object"}',
    )

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => canonicalizeJsonValue(cyclic)).toThrow(/circular/i)
  })

  it('detects added, removed, changed, and key-order-drifted tool schemas', () => {
    const prev: ToolSchema[] = [
      { name: 'read', parameters: { a: 1, b: 2 } },
      { name: 'write', parameters: { path: { type: 'string' } } },
    ]
    const next: ToolSchema[] = [
      { name: 'read', parameters: { b: 2, a: 1 } }, // key order drift!
      { name: 'grep', parameters: { pattern: { type: 'string' } } },
    ]

    const drift = detectToolSchemaDrift(prev, next)
    expect(drift.hasDrift).toBe(true)
    expect(drift.added).toEqual(['grep'])
    expect(drift.removed).toEqual(['write'])
    expect(drift.changed).toEqual(['read'])
  })

  it('plans explicit ephemeral breakpoints for Anthropic and returns empty for implicit-prefix providers', () => {
    const compiled = compilePrompt(
      [
        { name: 'deployment:persona-prefix', text: 'Static system' },
        { name: 'custom:dyn', text: 'tick: 1', volatility: 'dynamic-context', reorderSafe: true },
      ],
      [{ name: 'read', parameters: { path: { type: 'string' } } }],
    )
    const claude = resolveProviderProfile('anthropic', 'claude-sonnet-4-5')
    const bps = planExplicitBreakpoints(compiled, claude)
    expect(bps).toHaveLength(2)
    expect(bps[0]).toMatchObject({ target: 'tool', index: 0, name: 'read', cache_control: { type: 'ephemeral' } })
    expect(bps[1]).toMatchObject({
      target: 'system-section',
      index: 0,
      name: 'deployment:persona-prefix',
      endByte: compiled.stablePrefixEndByte,
      cache_control: { type: 'ephemeral' },
    })

    const deepseek = resolveProviderProfile('deepseek-official', 'deepseek-flash')
    expect(planExplicitBreakpoints(compiled, deepseek)).toEqual([])
  })
})
