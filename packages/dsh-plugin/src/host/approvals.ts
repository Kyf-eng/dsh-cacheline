import { isSectionApprovalSatisfied, isSectionImmovable } from '@dsh-cacheline/core'
import type { CompiledSection, DynamicSectionApproval, PromptMode, SectionRiskLevel, SectionRiskReasonCode } from '@dsh-cacheline/core'
import type { CachelineActionPayload, CachelinePolicyView } from '../shared/protocol.js'

type ApprovalRequest = Extract<CachelineActionPayload, { type: 'approve-dynamic-section' }>
type ApprovalFields = Pick<CachelinePolicyView, 'approvedSectionRules' | 'approvedDynamicSections'>

export interface ApprovalUndoRecord {
  readonly sectionName: string
  readonly sourcePlugin: string | null
  readonly previousRule: DynamicSectionApproval | null
  readonly appliedRule: DynamicSectionApproval
  readonly previousMode: PromptMode
  readonly switchedMode: boolean
  readonly baselineRuleKeys: readonly string[]
}

const reasonCodes: ReadonlySet<string> = new Set<SectionRiskReasonCode>([
  'protected-anchor', 'complete-section', 'instruction-section', 'imperative-rule', 'positional-reference',
  'directive-language', 'mixed-context', 'unclassified', 'declarative-context',
])

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isOptionalSourcePlugin(value: unknown): value is string | null | undefined {
  return value == null || isName(value)
}

function isRiskLevel(value: unknown): value is SectionRiskLevel {
  return value === 'low' || value === 'medium' || value === 'high'
}

function isRiskReasons(value: unknown): value is SectionRiskReasonCode[] {
  return Array.isArray(value) && value.every(code => typeof code === 'string' && reasonCodes.has(code))
}

export function isApprovalRequest(fields: Record<string, unknown>): boolean {
  return isName(fields.sectionName) && isOptionalSourcePlugin(fields.sourcePlugin)
    && (fields.sessionId === undefined || isName(fields.sessionId))
    && (fields.reviewedRiskLevel === undefined || isRiskLevel(fields.reviewedRiskLevel))
    && (fields.reviewedRiskReasons === undefined || (fields.reviewedRiskLevel !== undefined && isRiskReasons(fields.reviewedRiskReasons)))
    && (fields.switchModeTo === undefined || fields.switchModeTo === 'with-approved-overrides')
}

function approvalKey(rule: DynamicSectionApproval): string {
  return JSON.stringify([rule.sectionName, rule.sourcePlugin ?? null])
}

export function approvalFields(rules: readonly DynamicSectionApproval[]): ApprovalFields {
  return {
    approvedSectionRules: rules,
    approvedDynamicSections: [...new Set(rules.map(rule => rule.sectionName))].sort(),
  }
}

function makeRule(
  sectionName: string,
  sourcePlugin: string | null | undefined,
  approvedRiskLevel: SectionRiskLevel,
  reasons: readonly SectionRiskReasonCode[],
): DynamicSectionApproval {
  return { sectionName, sourcePlugin: sourcePlugin ?? null, approvedRiskLevel, approvedRiskReasons: [...new Set(reasons)].sort() }
}

/** An explicit rule list is authoritative, including an empty or malformed list. */
export function normalizeApprovalFields(rules: unknown, legacyNames: unknown): ApprovalFields {
  const byKey = new Map<string, DynamicSectionApproval>()
  if (rules === undefined && Array.isArray(legacyNames)) {
    for (const name of legacyNames.filter(isName)) {
      const rule = makeRule(name, null, 'low', [])
      byKey.set(approvalKey(rule), rule)
    }
  } else if (Array.isArray(rules)) {
    for (const entry of rules) {
      if (!entry || !isName(entry.sectionName) || !isOptionalSourcePlugin(entry.sourcePlugin)
        || !isRiskLevel(entry.approvedRiskLevel) || !isRiskReasons(entry.approvedRiskReasons)) continue
      const rule = makeRule(entry.sectionName, entry.sourcePlugin, entry.approvedRiskLevel, entry.approvedRiskReasons)
      byKey.set(approvalKey(rule), rule)
    }
  }
  return approvalFields([...byKey.values()])
}

/** All candidates share the requested section name and come from the requested session scope. */
function bindSectionApproval(request: ApprovalRequest, candidates: readonly CompiledSection[]): DynamicSectionApproval {
  const { sectionName, sourcePlugin, reviewedRiskLevel, reviewedRiskReasons } = request
  const hasContributor = sourcePlugin !== undefined || reviewedRiskLevel !== undefined
  const matching = hasContributor
    ? candidates.filter(section => (section.sourcePlugin ?? null) === (sourcePlugin ?? null))
    : candidates
  const changed = 'Section risk or contributor changed since review; inspect again before approving.'
  if (reviewedRiskLevel !== undefined && candidates.length && !matching.length) throw new Error(changed)
  if (matching.some(section => isSectionImmovable(section.risk))) {
    throw new Error('This section is immovable and cannot be approved for reordering.')
  }
  if (reviewedRiskLevel !== undefined) {
    const rule = makeRule(sectionName, sourcePlugin, reviewedRiskLevel, reviewedRiskReasons ?? [])
    if (!matching.every(section => isSectionApprovalSatisfied(section, rule))) throw new Error(changed)
    return rule
  }

  const live = matching[0]
  if (!live) return makeRule(sectionName, sourcePlugin, 'low', [])
  const rule = makeRule(sectionName, live.sourcePlugin, live.risk.level, live.risk.reasons.map(reason => reason.code))
  if (!matching.every(section => isSectionApprovalSatisfied(section, rule)
    && section.risk.level === rule.approvedRiskLevel
    && rule.approvedRiskReasons.every(code => section.risk.reasons.some(reason => reason.code === code)))) {
    throw new Error('Multiple live sections match this name with different contributors or risks; specify the reviewed section.')
  }
  return rule
}

export function prepareApproval(policy: CachelinePolicyView, request: ApprovalRequest, candidates: readonly CompiledSection[]) {
  const rule = bindSectionApproval(request, candidates)
  const rules = policy.approvedSectionRules
  const keys = rules.map(approvalKey)
  const index = keys.indexOf(approvalKey(rule))
  const updated = index === -1 ? [...rules, rule] : rules.with(index, rule)
  const mode = request.switchModeTo ?? policy.mode
  const record: ApprovalUndoRecord = {
    sectionName: rule.sectionName, sourcePlugin: rule.sourcePlugin ?? null,
    previousRule: rules[index] ?? null, appliedRule: rule,
    previousMode: policy.mode, switchedMode: mode !== policy.mode, baselineRuleKeys: keys,
  }
  return { policy: { ...policy, ...approvalFields(updated), mode }, record }
}

export function prepareApprovalUndo(policy: CachelinePolicyView, record: ApprovalUndoRecord) {
  const rules = policy.approvedSectionRules
  const index = rules.indexOf(record.appliedRule)
  // A later approval of the same pair, even with identical fields, owns its own Undo.
  if (index < 0) return null
  const remaining = record.previousRule
    ? rules.with(index, record.previousRule)
    : rules.filter(rule => rule !== record.appliedRule)
  let mode = policy.mode
  let message: string | undefined
  if (record.switchedMode && mode === 'with-approved-overrides') {
    if (remaining.some(rule => !record.baselineRuleKeys.includes(approvalKey(rule)))) {
      const change = record.previousRule ? 'Previous approval restored' : 'Section approval revoked'
      message = `${change}. Override mode remains active for other approvals.`
    } else {
      mode = record.previousMode
    }
  }
  return { policy: { ...policy, ...approvalFields(remaining), mode }, message }
}
