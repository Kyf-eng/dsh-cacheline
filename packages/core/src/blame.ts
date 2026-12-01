import { canonicalizeJsonValue, compilePrompt } from './linker.js'
import { computeProviderHitRate } from './providers.js'
import type {
  Attribution,
  AttributionSpan,
  BlameRecommendation,
  BlameReport,
  DiffTurnOptions,
  JsonValue,
  MessageSourceSection,
  PrefixCulprit,
  RenderedVariable,
  SnapshotMessage,
  SnapshotPart,
  TokenPricing,
  ToolSchema,
  TurnSnapshot,
  TurnSnapshotInput,
  XRaySegment,
  XRaySegmentStatus,
} from './types.js'

export const DEFAULT_BYTES_PER_TOKEN = 4

/** DSH 0.2.2-rc.5 section names and message source kinds. */
export const KNOWN_DSH_SECTION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'harness:identity': 'Harness identity',
  'deployment:persona-prefix': 'Deployment persona prefix',
  'deployment:persona-suffix': 'Deployment persona suffix',
  'plan:policy': 'Plan policy',
  'team:policy': 'Team policy',
  'tools:ptc-only': 'Programmatic tool calling policy',
  'ptc:only': 'Programmatic tool calling policy',
  'ptc-only': 'Programmatic tool calling policy',
  'tools:sdk': 'Tool SDK instructions',
  'context:file-reference': 'File reference context',
  'ui:deliverable-file-references': 'Deliverable file references',
  'tool:structured_output': 'Structured output instructions',
  'harness:source': 'Harness source',
  'web:surface': 'Web surface instructions',
  'time-context': 'Time context',
  'working-directory:current': 'Current working directory',
  'sandbox:policy': 'Sandbox policy',
  'approval:policy': 'Approval policy',
  'subagent:delegation': 'Subagent delegation',
  'mcp:*': 'MCP server context',
  'tool:*': 'Tool instructions',
})

const encoder = new TextEncoder()
const partSeparator = '\n\n'

function builtInLabel(name: string | undefined): string | undefined {
  if (name === undefined) return undefined
  if (Object.hasOwn(KNOWN_DSH_SECTION_LABELS, name)) return KNOWN_DSH_SECTION_LABELS[name]
  if (name.startsWith('mcp:')) return `${KNOWN_DSH_SECTION_LABELS['mcp:*']} (${name.slice(4)})`
  if (name.startsWith('tool:')) return `${KNOWN_DSH_SECTION_LABELS['tool:*']} (${name.slice(5)})`
  return undefined
}

function attribute(
  details: Omit<Attribution, 'confidence' | 'label'>,
  fallbackLabel: string,
): Attribution {
  const { sectionName, sourceKind, sourcePlugin } = details
  const sectionLabel = builtInLabel(sectionName)
  const sourceLabel = builtInLabel(sourceKind)
  const confidence = sourcePlugin !== undefined ? 'explicit'
    : sectionLabel !== undefined || sourceLabel !== undefined ? 'built-in'
    : sectionName !== undefined ? 'section-name-only'
    : 'unknown'

  return {
    ...details,
    label: sectionLabel ?? sectionName ?? sourceLabel ?? sourceKind ?? sourcePlugin ?? fallbackLabel,
    confidence,
  }
}

function messageAttribution(message: SnapshotMessage, sectionName?: string): Attribution {
  const sourcePlugin = message.sourcePlugin ?? message.source?.sourcePlugin
  const sourceKind = message.source?.kind || undefined
  const sourceForm = message.source?.form
  return attribute({
    kind: 'message',
    ...(sectionName ? { sectionName } : {}),
    ...(sourceKind === undefined ? {} : { sourceKind }),
    ...(sourceForm === undefined ? {} : { sourceForm }),
    ...(sourcePlugin === undefined ? {} : { sourcePlugin }),
  }, `Message (${message.role})`)
}

interface MessageSectionRange {
  readonly name: string
  readonly start: number
  readonly end: number
}

function isCharacterBoundary(text: string, offset: number): boolean {
  const left = text.charCodeAt(offset - 1)
  const right = text.charCodeAt(offset)
  return !(left >= 0xD800 && left <= 0xDBFF && right >= 0xDC00 && right <= 0xDFFF)
}

interface DecodedJsonSegment {
  readonly decoded: string
  /** Raw UTF-16 offset in the serialized JSON text for each decoded index, plus trailing end offset. */
  readonly rawOffsets: readonly number[]
}

/** Decode a JSON string literal inner slice while mapping every decoded index back to its raw offset. */
function decodeJsonStringSegment(rawInner: string, rawBaseOffset: number): DecodedJsonSegment {
  let decoded = ''
  const rawOffsets: number[] = []
  let i = 0
  while (i < rawInner.length) {
    const ch = rawInner[i]!
    if (ch !== '\\') {
      rawOffsets.push(rawBaseOffset + i)
      decoded += ch
      i++
      continue
    }
    const esc = rawInner[i + 1]
    if (esc === undefined) {
      rawOffsets.push(rawBaseOffset + i)
      decoded += ch
      i++
      continue
    }
    rawOffsets.push(rawBaseOffset + i)
    if (esc === 'u' && i + 5 < rawInner.length) {
      const code = Number.parseInt(rawInner.slice(i + 2, i + 6), 16)
      if (!Number.isNaN(code)) {
        decoded += String.fromCharCode(code)
        i += 6
        continue
      }
    }
    switch (esc) {
      case 'n': decoded += '\n'; break
      case 'r': decoded += '\r'; break
      case 't': decoded += '\t'; break
      case 'b': decoded += '\b'; break
      case 'f': decoded += '\f'; break
      default: decoded += esc; break
    }
    i += 2
  }
  rawOffsets.push(rawBaseOffset + rawInner.length)
  return { decoded, rawOffsets }
}

/** Locate section payloads in assembly order, mapping decoded JSON strings back to raw offsets. */
function findMessageSections(
  text: string,
  sections: readonly MessageSourceSection[],
  json: boolean,
): MessageSectionRange[] {
  // In JSON, decode string values first so escape sequences like `\n` cannot be
  // mistaken for literal payload characters, then map boundaries back to raw offsets.
  const segments: DecodedJsonSegment[] = json
    ? Array.from(text.matchAll(/"(?:[^"\\]|\\.)*"/gu))
      .filter(match => text[match.index + match[0].length] !== ':')
      .map(match => decodeJsonStringSegment(match[0].slice(1, -1), match.index + 1))
    : [{ decoded: text, rawOffsets: [] }]
  const ranges: MessageSectionRange[] = []
  let segmentIndex = 0
  let cursor = 0

  for (const section of sections) {
    if (!section.text) continue
    for (let index = segmentIndex; index < segments.length; index++) {
      const segment = segments[index]!
      const from = index === segmentIndex ? cursor : 0
      const start = segment.decoded.indexOf(section.text, from)
      if (start === -1) continue
      const end = start + section.text.length
      if (!isCharacterBoundary(segment.decoded, start) || !isCharacterBoundary(segment.decoded, end)) continue
      const rawStart = json ? segment.rawOffsets[start]! : start
      const rawEnd = json ? segment.rawOffsets[end]! : end
      ranges.push({ name: section.name, start: rawStart, end: rawEnd })
      segmentIndex = index
      cursor = end
      break
    }
  }

  return ranges
}

function serializeMessage(message: SnapshotMessage): { text: string; ranges: MessageSectionRange[] } {
  const sections = message.source?.sections ?? []
  if (message.wireText !== undefined) {
    return { text: message.wireText, ranges: findMessageSections(message.wireText, sections, false) }
  }

  const content = JSON.stringify(canonicalizeJsonValue(message.content))
  const head = `{"content":${content},"role":${JSON.stringify(message.role)}`
  if (message.source === undefined) return { text: `${head}}`, ranges: [] }

  const contentStart = '{"content":'.length
  const ranges = findMessageSections(content, sections, true).map(({ name, start, end }) => ({
    name,
    start: contentStart + start,
    end: contentStart + end,
  }))
  const source = canonicalizeJsonValue(message.source) as Readonly<Record<string, JsonValue>>
  const sourceStart = `${head},"source":`
  const properties: string[] = []
  let offset = sourceStart.length + 1
  for (const [key, value] of Object.entries(source)) {
    const field = `${JSON.stringify(key)}:`
    const serialized = JSON.stringify(value)
    if (key === 'sections' && Array.isArray(value)) {
      // Metadata is also in the diagnostic text and can change independently
      // of the payload. Record each serialized entry at its own position.
      let entryStart = offset + field.length + 1
      for (const [index, section] of sections.entries()) {
        const end = entryStart + JSON.stringify(value[index]).length
        ranges.push({ name: section.name, start: entryStart, end })
        entryStart = end + 1
      }
    }
    properties.push(field + serialized)
    offset += field.length + serialized.length + 1
  }
  return { text: `${sourceStart}{${properties.join(',')}}}`, ranges }
}

function messageSpans(
  message: SnapshotMessage,
  text: string,
  ranges: readonly MessageSectionRange[],
  startByte: number,
): AttributionSpan[] {
  let cursor = 0
  let offset = startByte
  return ranges.map(({ name, start, end }) => {
    const startByte = offset + encoder.encode(text.slice(cursor, start)).length
    const endByte = startByte + encoder.encode(text.slice(start, end)).length
    cursor = end
    offset = endByte
    return { startByte, endByte, attribution: messageAttribution(message, name) }
  })
}

/** Capture a local, ordered diagnostic view of the request and its provenance. */
export function buildTurnSnapshot<TTool extends ToolSchema = ToolSchema>(
  input: TurnSnapshotInput<TTool>,
): TurnSnapshot {
  const compiled = input.compiled ?? compilePrompt(input.sections ?? [], input.tools, {
    mode: 'observe-only',
    variables: input.variables,
  })
  const chunks = [compiled.systemText]
  const parts: SnapshotPart[] = []
  const occurrences = new Map<string, number>()
  let byteLength = encoder.encode(compiled.systemText).length

  function partKey(kind: Attribution['kind'], identity: string): string {
    const group = JSON.stringify([kind, identity])
    const occurrence = occurrences.get(group) ?? 0
    occurrences.set(group, occurrence + 1)
    return `${group}:${occurrence}`
  }

  function append(text: string): number {
    if (text.length > 0 && byteLength > 0) {
      chunks.push(partSeparator)
      byteLength += partSeparator.length
    }
    const startByte = byteLength
    chunks.push(text)
    byteLength += encoder.encode(text).length
    return startByte
  }

  for (const section of compiled.sections) {
    const { name, sourcePlugin, startByte, endByte, template, zone, risk } = section
    parts.push({
      key: partKey('section', name),
      startByte,
      endByte,
      dynamic: zone === 'dynamic',
      ...(template === undefined ? {} : { template }),
      variables: section.variables.map(variable => ({
        ...variable,
        startByte: startByte + variable.startByte,
        endByte: startByte + variable.endByte,
      })),
      attribution: attribute({
        kind: 'section',
        risk: risk.level,
        ...(name ? { sectionName: name } : {}),
        ...(sourcePlugin === undefined ? {} : { sourcePlugin }),
      }, 'System prompt section'),
    })
  }

  // The linker canonicalizes tools even in observe mode. Use the supplied
  // representation here so both tool order and nested key order stay visible.
  for (const tool of input.compiled?.tools ?? input.tools ?? []) {
    const startByte = append(JSON.stringify(tool))
    const sourcePlugin = 'sourcePlugin' in tool && typeof tool.sourcePlugin === 'string'
      ? tool.sourcePlugin
      : undefined
    parts.push({
      key: partKey('tool', tool.name),
      startByte,
      endByte: byteLength,
      dynamic: false,
      attribution: attribute({ kind: 'tool', ...(sourcePlugin === undefined ? {} : { sourcePlugin }) },
        `Tool (${tool.name})`),
    })
  }

  for (const message of input.messages ?? []) {
    const { text, ranges } = serializeMessage(message)
    const startByte = append(text)
    const sections = message.source?.sections
    const sectionName = sections?.length === 1 ? sections[0]?.name : undefined
    const identity = message.id === undefined ? `role:${message.role}` : `id:${message.id}`
    parts.push({
      key: partKey('message', identity),
      startByte,
      endByte: byteLength,
      dynamic: false,
      attribution: messageAttribution(message, sectionName),
      ...(sections === undefined ? {} : { attributionSpans: messageSpans(message, text, ranges, startByte) }),
    })
  }

  return {
    sessionId: input.sessionId,
    generation: input.generation,
    capturedAtMs: input.capturedAtMs,
    provider: input.provider,
    model: input.model,
    ...(input.usage === undefined ? {} : { usage: { ...input.usage } }),
    prefixText: chunks.join(''),
    byteLength,
    parts,
    providerHitRate: computeProviderHitRate(input.usage),
  }
}

function contributorKey({ kind, sourcePlugin, sectionName, sourceKind, label }: Attribution): string {
  return JSON.stringify([kind, sourcePlugin, sectionName, sourceKind, label])
}

function attributionChanged(before: Attribution, after: Attribution): boolean {
  return contributorKey(before) !== contributorKey(after) || before.confidence !== after.confidence
    || before.sourceForm !== after.sourceForm || before.risk !== after.risk
}

/** A separator belongs to the following part for diagnostic purposes. */
function partAt(parts: readonly SnapshotPart[], byte: number): SnapshotPart | undefined {
  return parts.find(part => part.startByte < part.endByte && byte < part.endByte)
}

function attributionAt(part: SnapshotPart, byte: number): Attribution {
  const span = part.attributionSpans?.find(({ startByte, endByte }) => startByte <= byte && byte < endByte)
  return span?.attribution ?? part.attribution
}

function variableValues(variables: readonly RenderedVariable[]): Map<string, string[]> {
  const values = new Map<string, string[]>()
  for (const { name, value } of variables) {
    const group = values.get(name)
    if (group === undefined) values.set(name, [value])
    else group.push(value)
  }
  return values
}

function volatileVariables(
  part: SnapshotPart,
  counterpart: SnapshotPart | undefined,
  byte: number,
): string[] {
  const variables = part.variables ?? []
  const otherVariables = counterpart?.variables ?? []
  const names = new Set<string>()
  for (const { name, startByte, endByte } of [...variables, ...otherVariables]) {
    if (startByte <= byte && byte < endByte) names.add(name)
  }
  if (counterpart !== undefined) {
    const values = variableValues(variables)
    const otherValues = variableValues(otherVariables)
    for (const name of new Set([...values.keys(), ...otherValues.keys()])) {
      const group = values.get(name) ?? []
      const otherGroup = otherValues.get(name) ?? []
      if (group.length !== otherGroup.length || group.some((value, index) => value !== otherGroup[index])) {
        names.add(name)
      }
    }
  }
  return [...names]
}

function recommend(part: SnapshotPart, counterpart: SnapshotPart | undefined): BlameRecommendation {
  const { kind, risk, confidence } = part.attribution
  if (kind === 'section') {
    if (risk === 'high' || counterpart?.attribution.risk === 'high') return 'fix-variable-or-plugin'
    if (!part.dynamic && confidence !== 'unknown' && (risk === 'low' || risk === 'medium')) {
      return 'review-dynamic-section'
    }
  }
  return 'inspect-source'
}

function findCulprit(previous: TurnSnapshot, next: TurnSnapshot, byte: number): PrefixCulprit | null {
  const nextPart = partAt(next.parts, byte)
  const previousPart = partAt(previous.parts, byte)
  // Removing a middle part shifts its unchanged successor into `byte`; blame
  // the deleted part rather than its innocent successor.
  const deletedPrevious = previousPart !== undefined
    && nextPart !== undefined
    && previousPart.key !== nextPart.key
    && !next.parts.some(candidate => candidate.key === previousPart.key)
    && previous.parts.some(candidate => candidate.key === nextPart.key)
  const part = deletedPrevious ? previousPart : (nextPart ?? previousPart)
  if (part === undefined) return null

  const otherParts = part === previousPart ? next.parts : previous.parts
  const counterpart = otherParts.find(candidate => candidate.key === part.key)
  const attribution = attributionAt(part, byte)
  const previousAttribution = deletedPrevious || previousPart === undefined
    ? undefined
    : attributionAt(previousPart, byte)
  return {
    attribution,
    ...(previousAttribution !== undefined && attributionChanged(previousAttribution, attribution)
      ? { previousAttribution }
      : {}),
    recommendation: recommend(part, counterpart),
    volatileVariables: volatileVariables(part, counterpart, byte),
  }
}

function buildSegments(
  parts: readonly SnapshotPart[],
  matchingBytes: number,
  firstDifferenceByte: number | null,
  bytesPerToken: number,
): XRaySegment[] {
  const segments: XRaySegment[] = []
  let cursor = 0

  function addSegment(startByte: number, endByte: number, attribution: Attribution, status: XRaySegmentStatus): void {
    if (startByte >= endByte) return
    segments.push({ startByte, endByte, attribution, status,
      estimatedTokens: Math.ceil((endByte - startByte) / bytesPerToken) })
  }

  function addRange(endByte: number, attribution: Attribution, dynamic: boolean): void {
    const cachedEndByte = Math.min(endByte, matchingBytes)
    addSegment(cursor, cachedEndByte, attribution, 'cached')
    const status = firstDifferenceByte === null ? 'new-tail'
      : dynamic ? 'dynamic-tail'
      : cursor <= firstDifferenceByte ? 'mutated'
      : 'invalidated-downstream'
    addSegment(Math.max(cursor, matchingBytes), endByte, attribution, status)
    cursor = endByte
  }

  for (const part of parts) {
    if (part.startByte === part.endByte) continue
    for (const span of part.attributionSpans ?? []) {
      addRange(span.startByte, part.attribution, part.dynamic)
      addRange(span.endByte, span.attribution, part.dynamic)
    }
    addRange(part.endByte, part.attribution, part.dynamic)
  }
  return segments
}

function collectContributors(parts: readonly SnapshotPart[]): Attribution[] {
  const contributors = new Map<string, Attribution>()
  for (const part of parts) {
    for (const { attribution } of [part, ...part.attributionSpans ?? []]) {
      const key = contributorKey(attribution)
      if (!contributors.has(key)) contributors.set(key, attribution)
    }
  }
  return [...contributors.values()]
}

function estimateWasteUsd(tokens: number, pricing: TokenPricing | undefined): number | null {
  if (pricing === undefined) return null
  const { cacheWriteRate, cacheReadRate } = pricing
  if (![cacheWriteRate, cacheReadRate].every(rate => Number.isFinite(rate) && rate >= 0)) return null
  return Math.max(0, cacheWriteRate - cacheReadRate) * tokens / 1_000_000
}

/** Compare local UTF-8 prefixes independently of provider-reported cache reads. */
export function diffTurnSnapshots(previous: TurnSnapshot, next: TurnSnapshot, options?: DiffTurnOptions): BlameReport {
  const before = encoder.encode(previous.prefixText)
  const after = encoder.encode(next.prefixText)
  const previousBytes = before.length
  const nextBytes = after.length
  const limit = Math.min(previousBytes, nextBytes)
  let matchingPrefixBytes = 0
  while (matchingPrefixBytes < limit && before[matchingPrefixBytes] === after[matchingPrefixBytes]) {
    matchingPrefixBytes++
  }

  const firstDifferenceByte = matchingPrefixBytes < previousBytes ? matchingPrefixBytes : null
  const wastedBytes = previousBytes - matchingPrefixBytes
  const requestedBytesPerToken = options?.bytesPerToken ?? DEFAULT_BYTES_PER_TOKEN
  const bytesPerToken = Number.isFinite(requestedBytesPerToken) && requestedBytesPerToken > 0
    ? requestedBytesPerToken
    : DEFAULT_BYTES_PER_TOKEN
  const estimatedWastedTokens = Math.ceil(wastedBytes / bytesPerToken)

  return {
    sessionId: next.sessionId,
    previousGeneration: previous.generation,
    generation: next.generation,
    sameRoute: previous.provider === next.provider && previous.model === next.model,
    previousBytes,
    nextBytes,
    matchingPrefixBytes,
    firstDifferenceByte,
    localPrefixMatchRatio: nextBytes === 0 ? 1 : matchingPrefixBytes / nextBytes,
    providerHitRate: next.providerHitRate,
    culprit: firstDifferenceByte === null ? null : findCulprit(previous, next, firstDifferenceByte),
    wastedBytes,
    estimatedWastedTokens,
    estimatedWastedUsd: estimateWasteUsd(estimatedWastedTokens, options?.pricing),
    segments: buildSegments(next.parts, matchingPrefixBytes, firstDifferenceByte, bytesPerToken),
    contributors: collectContributors(next.parts),
  }
}
