import type {
  CompiledPrompt,
  CompiledSection,
  DynamicSectionApproval,
  ExplicitBreakpoint,
  JsonValue,
  PromptPolicy,
  PromptSection,
  PromptZone,
  ProviderProfile,
  RenderedVariable,
  SectionRisk,
  SectionRiskReason,
  ToolSchema,
  ToolSchemaDrift,
} from './types.js'

/** DSH 0.2.2-rc.5 identity, policy, and format anchors, including PTC name aliases. */
export const DEFAULT_PROTECTED_ANCHORS: readonly string[] = Object.freeze([
  'harness:identity',
  'deployment:persona-prefix',
  'plan:policy',
  'team:policy',
  'tools:ptc-only',
  'ptc:only',
  'ptc-only',
  'context:file-reference',
  'ui:deliverable-file-references',
  'tool:structured_output',
  'deployment:persona-suffix',
])

/** DSH's high-precedence tail anchors, in SECTION_ORDERS order. */
export const DEFAULT_PROTECTED_SUFFIX_ANCHORS: readonly string[] = Object.freeze([
  'ui:deliverable-file-references',
  'tool:structured_output',
  'harness:source',
  'web:surface',
  'deployment:persona-suffix',
])

const encoder = new TextEncoder()
const sectionSeparator = '\n\n'
const variableName = /^[a-z][a-z0-9_]*$/

function splitsSurrogatePair(text: string, offset: number): boolean {
  const left = text.charCodeAt(offset - 1)
  const right = text.charCodeAt(offset)
  return left >= 0xD800 && left <= 0xDBFF && right >= 0xDC00 && right <= 0xDFFF
}

/**
 * Expand DSH's strict `{{name}}` groups once and attribute each expansion to a
 * half-open UTF-8 span in the rendered section. A missing table or
 * `interpolate: false` treats the input as literal text.
 *
 * With a table, malformed, unregistered, and undefined references throw, as
 * they do in DSH. An opening `{{` with no later `}}` is literal. An empty
 * value is a valid expansion and occupies a zero-width span.
 */
export function interpolateSectionText(
  text: string,
  variables?: Readonly<Record<string, string | undefined>>,
  interpolate?: boolean,
): { text: string; variables: RenderedVariable[] } {
  if (variables === undefined || interpolate === false) return { text, variables: [] }

  const expansions: { name: string; value: string; start: number }[] = []
  let rendered = ''
  let cursor = 0
  for (let open = text.indexOf('{{'); open !== -1; open = text.indexOf('{{', cursor)) {
    const close = text.indexOf('}}', open + 2)
    if (close === -1) break

    const name = text.slice(open + 2, close)
    if (!variableName.test(name)) {
      throw new Error(`malformed prompt variable reference ${JSON.stringify(text.slice(open, close + 2))}`)
    }
    if (!Object.hasOwn(variables, name)) {
      throw new Error(`unknown prompt variable "{{${name}}}"`)
    }
    const value = variables[name]
    if (value === undefined) {
      throw new Error(`prompt variable "{{${name}}}" has no value for this assembly`)
    }

    rendered += text.slice(cursor, open)
    expansions.push({ name, value, start: rendered.length })
    rendered += value
    cursor = close + 2
  }
  rendered += text.slice(cursor)

  // Measure disjoint slices of the final text. A Unicode scalar can span a
  // substitution boundary when two separately supplied surrogates form a pair.
  let encodedThrough = 0
  let byteOffset = 0
  function byteOffsetAt(offset: number): number {
    const boundary = splitsSurrogatePair(rendered, offset) ? offset - 1 : offset
    byteOffset += encoder.encode(rendered.slice(encodedThrough, boundary)).length
    encodedThrough = boundary
    return byteOffset
  }

  return {
    text: rendered,
    variables: expansions.map(({ name, value, start }) => {
      const end = start + value.length
      const startByte = byteOffsetAt(start)
      let endByte = byteOffsetAt(end)
      // Attribute a split scalar's four bytes to each non-empty expansion
      // contributing to it. Empty expansions still occupy zero bytes.
      if (value.length > 0 && splitsSurrogatePair(rendered, end)) endByte += 4
      return { name, value, startByte, endByte }
    }),
  }
}

const imperativeRule = /\b(?:must(?:\s+not)?|never|always|do\s+not|required|forbidden)\b|必须|禁止|严禁|务必|切勿|绝对不要/iu
const backwardPositionalReference = /\b(?:above|preceding|earlier\s+sections?)\b|上述|前述/iu
const forwardPositionalReference = /\b(?:below|following|later\s+sections?)\b|以下|下文/iu
const positionalReference = /\b(?:above|below|preceding|following|(?:earlier|later)\s+sections?)\b|上述|以下|前述|下文/iu
const directiveLanguage = /\b(?:prefer|should|avoid)\b|建议|优先/iu
const keyValueLine = /^(?:[-*+]\s+)?[\p{L}\p{N}_][\p{L}\p{N}_. -]*[:=：](?![:=/])/u

function hasDeclarativeStructure(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed)
      return true
    } catch {
      // It may still contain plain key-value lines.
    }
  }
  return trimmed.split(/\r\n?|\n/u).every((line) => {
    const content = line.trim()
    return content.length === 0 || keyValueLine.test(content)
  })
}

/**
 * Classify a section by its strongest observed hazard and retain the matching
 * evidence. Policy anchors extend the DSH defaults. Unclassified text needs
 * explicit approval before it is a candidate for reordering.
 */
export function assessSectionRisk(
  section: PromptSection,
  policy?: Pick<PromptPolicy, 'protectedAnchors' | 'protectedSuffixAnchors'>,
): SectionRisk {
  const { name, text } = section
  const reasons: SectionRiskReason[] = []
  if (section.complete === true) reasons.push({ code: 'complete-section' })
  if (
    DEFAULT_PROTECTED_ANCHORS.includes(name) || DEFAULT_PROTECTED_SUFFIX_ANCHORS.includes(name)
    || policy?.protectedAnchors?.includes(name) || policy?.protectedSuffixAnchors?.includes(name)
  ) {
    reasons.push({ code: 'protected-anchor', evidence: name })
  }
  if (name.startsWith('tool:') || name === 'tools:sdk') {
    reasons.push({ code: 'instruction-section', evidence: name })
  }
  const imperative = imperativeRule.exec(text)
  if (imperative) reasons.push({ code: 'imperative-rule', evidence: imperative[0] })
  const positional = positionalReference.exec(text)
  if (positional) reasons.push({ code: 'positional-reference', evidence: positional[0] })
  const highRisk = reasons.length > 0

  const directive = directiveLanguage.exec(text)
  if (directive) reasons.push({ code: 'directive-language', evidence: directive[0] })
  if (name.startsWith('mcp:')) reasons.push({ code: 'mixed-context', evidence: name })

  if (highRisk) return { level: 'high', reasons }
  if (reasons.length > 0) return { level: 'medium', reasons }
  if (section.volatility === 'dynamic-context' || hasDeclarativeStructure(text)) {
    return { level: 'low', reasons: [{ code: 'declarative-context' }] }
  }
  return { level: 'medium', reasons: [{ code: 'unclassified' }] }
}

function canonicalizeValue(value: unknown, ancestors: Set<object>): JsonValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'object') throw new TypeError(`Unsupported JSON value of type ${typeof value}`)
  if (ancestors.has(value)) throw new TypeError('Cannot canonicalize a circular JSON value')

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return Array.from(value, item => canonicalizeValue(item, ancestors))
    }
    const record = value as Readonly<Record<string, unknown>>
    const entries: [string, JsonValue][] = []
    for (const key of Object.keys(record).sort()) {
      const item = record[key]
      if (item !== undefined) entries.push([key, canonicalizeValue(item, ancestors)])
    }
    return Object.fromEntries(entries)
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Create a JSON value with sorted own object keys and preserved array order.
 * Ordinary object enumeration retains ECMAScript's numeric index ordering.
 * Undefined properties are omitted. Undefined array entries, sparse slots,
 * and non-finite numbers become null. Cycles and unsupported primitives throw.
 */
export function canonicalizeJsonValue(value: unknown): JsonValue {
  return canonicalizeValue(value, new Set<object>())
}

/**
 * Copy tools in UTF-16 name order, breaking ties by original index. Canonicalize
 * their parameter schemas recursively and carry through other tool fields.
 */
export function canonicalizeTools<TTool extends ToolSchema>(tools: readonly TTool[]): TTool[] {
  return tools
    .map((tool, index) => ({ tool, index }))
    .sort((left, right) => {
      if (left.tool.name === right.tool.name) return left.index - right.index
      return left.tool.name < right.tool.name ? -1 : 1
    })
    .map(({ tool }) => {
      if (tool.parameters === undefined) return { ...tool }
      const parameters = canonicalizeJsonValue(tool.parameters) as Readonly<Record<string, JsonValue>>
      return { ...tool, parameters }
    })
}

function schemaFingerprints(tools: readonly ToolSchema[]): Map<string, string[]> {
  const fingerprints = new Map<string, string[]>()
  for (const tool of tools) {
    const signature = JSON.stringify(tool)
    const group = fingerprints.get(tool.name)
    if (group === undefined) fingerprints.set(tool.name, [signature])
    else group.push(signature)
  }
  return fingerprints
}

/**
 * Compare observed tool schemas by name using their original JSON key order.
 * Reordering distinct tool names is ignored. Repeated names are compared as
 * ordered groups so changes in their multiplicity or schemas remain visible.
 */
export function detectToolSchemaDrift(
  previous: readonly ToolSchema[],
  next: readonly ToolSchema[],
): ToolSchemaDrift {
  const before = schemaFingerprints(previous)
  const after = schemaFingerprints(next)
  const added = [...after.keys()].filter(name => !before.has(name)).sort()
  const removed = [...before.keys()].filter(name => !after.has(name)).sort()
  const changed: string[] = []
  for (const [name, oldGroup] of before) {
    const newGroup = after.get(name)
    if (newGroup === undefined) continue
    if (oldGroup.length !== newGroup.length || oldGroup.some((schema, index) => schema !== newGroup[index])) {
      changed.push(name)
    }
  }
  return { hasDrift: added.length + removed.length + changed.length > 0, added, removed, changed: changed.sort() }
}

type PreparedSection = Omit<CompiledSection, 'zone' | 'startByte' | 'endByte'>

const riskRank = { low: 0, medium: 1, high: 2 } as const

export function isSectionApprovalSatisfied(
  section: Pick<CompiledSection, 'name' | 'sourcePlugin' | 'risk'>,
  rule: DynamicSectionApproval,
): boolean {
  return section.name === rule.sectionName && (section.sourcePlugin ?? null) === (rule.sourcePlugin ?? null)
    && riskRank[section.risk.level] <= riskRank[rule.approvedRiskLevel]
    && section.risk.reasons.every(({ code }) => rule.approvedRiskReasons.includes(code))
}

export function isSectionImmovable(risk: SectionRisk): boolean {
  return risk.reasons.some(({ code }) => (
    code === 'complete-section' || code === 'protected-anchor' || code === 'instruction-section'
  ))
}

interface SectionCandidate {
  readonly section: PreparedSection
  readonly dynamic: boolean
  readonly suffixAnchor: boolean
  readonly blocksPreceding: boolean
  readonly blocksFollowing: boolean
}

/** Start the protected tail at the earliest configured suffix anchor. */
function findSuffixStart(candidates: readonly SectionCandidate[]): number {
  const index = candidates.findIndex(({ suffixAnchor }) => suffixAnchor)
  return index === -1 ? candidates.length : index
}

/**
 * Partition non-tail sections without reordering across positional-reference
 * barriers or mutating the side that a directional reference ("above"/"below")
 * points to. Sections inside the protected tail stay in original order.
 */
function partitionWithBarriers<T extends {
  readonly zone: PromptZone
  readonly blocksPreceding: boolean
  readonly blocksFollowing: boolean
}>(prefix: readonly T[]): T[] {
  const result: T[] = []
  let segment: T[] = []
  let segmentLockedByPrevious = false

  const flush = (lockedByNext: boolean): void => {
    if (segmentLockedByPrevious || lockedByNext) {
      result.push(...segment)
    } else {
      const staticPart: T[] = []
      const dynamicPart: T[] = []
      for (const item of segment) {
        if (item.zone === 'dynamic') dynamicPart.push(item)
        else staticPart.push(item)
      }
      result.push(...staticPart, ...dynamicPart)
    }
    segment = []
  }

  for (const item of prefix) {
    if (item.blocksPreceding || item.blocksFollowing) {
      flush(item.blocksPreceding)
      result.push(item)
      segmentLockedByPrevious = item.blocksFollowing
    } else {
      segment.push(item)
    }
  }
  flush(false)
  return result
}

/**
 * Render a DSH prompt with optional dynamic-context partitioning. Observe mode
 * and complete prompts retain assembly order and raw tools. Other modes move
 * only eligible sections before the earliest protected suffix anchor, never
 * crossing a positional-reference barrier or reordering a referenced side, and
 * keep relative peer order intact.
 * Explicit approvals can move flagged content, while complete sections,
 * protected anchors, and tool guidance stay fixed among their peers.
 *
 * Spans describe the rendered UTF-8 system text. Empty sections occupy zero
 * bytes and contribute no separator or interruption to the rendered prefix.
 */
export function compilePrompt<TTool extends ToolSchema = ToolSchema>(
  sections: readonly PromptSection[],
  tools: readonly TTool[] = [],
  policy: PromptPolicy = {},
): CompiledPrompt<TTool> {
  const mode = policy.mode ?? 'safe-context-only'
  const canReorder = mode !== 'observe-only' && !sections.some(section => section.complete === true)
  const rules = policy.approvedDynamicSectionRules
  const legacyNames = new Set(rules === undefined ? policy.approvedDynamicSections : undefined)
  const suffixAnchors = new Set([...DEFAULT_PROTECTED_SUFFIX_ANCHORS, ...policy.protectedSuffixAnchors ?? []])

  const candidates = sections.map((section, originalIndex): SectionCandidate => {
    const template = section.template ?? section.text
    const source = policy.variables === undefined || section.interpolate === false ? section.text : template
    const rendered = interpolateSectionText(source, policy.variables, section.interpolate)
    const resolved: PromptSection = {
      ...section,
      ...(rendered.variables.length > 0 ? { template } : {}),
      text: rendered.text,
    }
    const risk = assessSectionRisk(resolved, policy)
    const candidate = { ...resolved, originalIndex, risk, variables: rendered.variables }
    const approved = mode === 'with-approved-overrides' && (rules === undefined
      ? legacyNames.has(section.name)
      : rules.some(rule => isSectionApprovalSatisfied(candidate, rule)))
    const blocksPreceding = backwardPositionalReference.test(resolved.text)
    const blocksFollowing = forwardPositionalReference.test(resolved.text)
    const safeContext = section.volatility === 'dynamic-context' && section.reorderSafe === true && risk.level !== 'high'

    return {
      section: candidate,
      dynamic: !isSectionImmovable(risk) && (safeContext || approved),
      suffixAnchor: suffixAnchors.has(section.name),
      blocksPreceding,
      blocksFollowing,
    }
  })

  const suffixStart = policy.preserveSuffixPrecedence === false ? candidates.length : findSuffixStart(candidates)
  const zoned = candidates.map(({ section, dynamic, blocksPreceding, blocksFollowing }) => {
    const zone: PromptZone = dynamic ? 'dynamic'
      : section.originalIndex >= suffixStart ? 'protected-suffix'
      : 'static-prefix'
    return { ...section, zone, blocksPreceding, blocksFollowing }
  })
  const orderedWithFlags = canReorder
    ? partitionWithBarriers(zoned.slice(0, suffixStart)).concat(zoned.slice(suffixStart))
    : zoned

  const chunks: string[] = []
  let offset = 0
  let stablePrefixEndByte = 0
  let inStablePrefix = true
  const compiledSections = orderedWithFlags.map(({
    blocksPreceding: _bp,
    blocksFollowing: _bf,
    ...section
  }): CompiledSection => {
    const { text, zone } = section
    if (text.length === 0) return { ...section, startByte: offset, endByte: offset }

    if (chunks.length > 0) offset += sectionSeparator.length
    const startByte = offset
    chunks.push(text)
    offset += encoder.encode(text).length
    inStablePrefix &&= zone !== 'dynamic'
    if (inStablePrefix) stablePrefixEndByte = offset
    return { ...section, startByte, endByte: offset }
  })

  return {
    mode,
    systemText: chunks.join(sectionSeparator),
    sections: compiledSections,
    tools: mode === 'observe-only' ? tools.map(tool => ({ ...tool })) : canonicalizeTools(tools),
    reordered: compiledSections.some((section, index) => section.originalIndex !== index),
    stablePrefixEndByte,
  }
}

/**
 * Plan ephemeral Anthropic cache markers in request order, starting at the last
 * tool and then at the last non-empty section in the consecutive stable prefix.
 * Each marker refers to a compiled index. A system marker ends at the section's
 * last byte boundary, before any separator leading into the next section.
 */
export function planExplicitBreakpoints<TTool extends ToolSchema = ToolSchema>(
  compiled: CompiledPrompt<TTool>,
  profile: ProviderProfile,
): ExplicitBreakpoint[] {
  const limit = Math.floor(profile.maxBreakpoints)
  if (profile.breakpointStyle !== 'anthropic-cache-control' || !(limit > 0)) return []

  const breakpoints: ExplicitBreakpoint[] = []
  const cacheControl = { type: 'ephemeral' } as const
  const lastTool = compiled.tools.at(-1)
  if (lastTool !== undefined) {
    breakpoints.push({
      target: 'tool', index: compiled.tools.length - 1, name: lastTool.name, cache_control: cacheControl,
    })
  }
  if (breakpoints.length >= limit || compiled.stablePrefixEndByte <= 0) return breakpoints

  const index = compiled.sections.findLastIndex(section => (
    section.zone !== 'dynamic' && section.startByte < section.endByte
    && section.endByte === compiled.stablePrefixEndByte
  ))
  const section = compiled.sections[index]
  if (section !== undefined) {
    breakpoints.push({
      target: 'system-section', index, name: section.name, endByte: section.endByte, cache_control: cacheControl,
    })
  }
  return breakpoints
}
