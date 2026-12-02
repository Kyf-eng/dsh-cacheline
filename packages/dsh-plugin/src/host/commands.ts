import type { CachelineActionPayload, CachelineActionResponse, CachelineStateSnapshot, SessionCachelineView } from '../shared/protocol.js'
import { INVALID_APPROVAL_UNDO, MAX_APPROVAL_UNDOS, requiresSectionReview, sectionApprovalBlock } from './approvals.js'
import type { DshCommandDefinition, DshCommandResult } from './dsh-types.js'
import type { CachelineHostRuntime } from './runtime.js'

const HELP = [
  '/cacheline [status] — show the current session’s cache status',
  '/cacheline xray — show the latest prompt diff',
  '/cacheline lock [minutes] — engage Overtime Lock',
  '/cacheline unlock — release Overtime Lock',
  '/cacheline mode <observe|safe|approved> — switch the prompt compiler mode',
  '/cacheline approve <sectionName> — approve a dynamic section override',
  '/cacheline undo <sectionName> — undo or revoke a dynamic section override',
  '/cacheline board — show the top contributors by cache health',
  '/cacheline ping — run a bounded keepalive probe',
  '/cacheline reset [session|all] — clear ledger records (default session)',
  '/cacheline help — show this list',
].join('\n')

const MODES = {
  observe: 'observe-only',
  safe: 'safe-context-only',
  approved: 'with-approved-overrides',
} as const

const RECOMMENDATIONS = {
  'fix-variable-or-plugin': 'Stabilize the variable or plugin that changed the prefix.',
  'review-dynamic-section': 'Review the dynamic section before approving an override.',
  'inspect-source': 'Inspect the source of the changed prefix.',
} as const

const CANCELLED = { kind: 'error', text: 'Cacheline command cancelled.' } as const
const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })

function success(text: string): DshCommandResult {
  return { kind: 'success', text }
}

function usage(syntax: string): DshCommandResult {
  return { kind: 'error', text: `Use /cacheline ${syntax}.` }
}

function percentage(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function ttl(session: SessionCachelineView | undefined): string {
  if (session?.profile?.ttlKind === 'long-opaque') return 'opaque (provider expiry unreported)'
  const remaining = session?.evaluation.remainingMs
  if (remaining == null) return 'unknown'
  return remaining <= 0 ? 'expired' : `${duration(remaining)} remaining`
}

function lockState(lock: SessionCachelineView['overtimeLock'] | undefined, now: number): string {
  if (!lock?.enabled) return 'off'
  if (lock.expiresAtMs === undefined) return 'on'
  const remaining = lock.expiresAtMs - now
  return remaining <= 0 ? 'expired' : `on (${duration(remaining)} remaining)`
}

function formatStatus(snapshot: CachelineStateSnapshot, sessionId: string): string {
  const session = snapshot.sessions[0]
  const ledger = session?.ledger
  const hitRate = ledger?.observedHitRate
  const savings = ledger?.netSavingsUsd
  const savingsText = savings != null
    ? USD.format(savings)
    : ledger ? `known subtotal ${USD.format(ledger.accountedNetSavingsUsd)}` : 'unreported'

  return [
    `Cacheline session ${sessionId} · provider/model ${session?.provider ?? 'unknown'}/${session?.model ?? 'unknown'}`,
    `Observed hit rate ${hitRate == null ? '未上报 / unreported' : percentage(hitRate)} · TTL ${ttl(session)}`,
    `Overtime Lock ${lockState(session?.overtimeLock, snapshot.generatedAtMs)} · consecutive keepalives ${session?.evaluation.consecutiveCount ?? 0}`,
    `Net savings ${savingsText} · linker mode ${snapshot.policy.mode}`,
  ].join('\n')
}

function formatToolDrift(drift: SessionCachelineView['latestToolDrift']): string {
  if (!drift) return 'Tool drift unavailable'
  if (!drift.hasDrift) return 'Tool drift none'
  const changes = [
    drift.added.length && `added ${drift.added.join(', ')}`,
    drift.removed.length && `removed ${drift.removed.join(', ')}`,
    drift.changed.length && `changed ${drift.changed.join(', ')}`,
  ].filter(Boolean)
  return `Tool drift detected${changes.length ? ` (${changes.join(' · ')})` : ''}`
}

function formatXray(session: SessionCachelineView | undefined): string {
  const blame = session?.latestBlame
  if (!blame) return 'No prompt diff yet. X-ray compares consecutive captured turns.'

  const lines = [
    `Local byte match ${percentage(blame.localPrefixMatchRatio)} · first differing byte ${blame.firstDifferenceByte ?? 'none'}`,
  ]
  const { culprit } = blame
  if (culprit) {
    const { label, confidence, risk } = culprit.attribution
    lines.push(`Culprit ${label} · attribution confidence ${confidence} · risk ${risk ?? 'unknown'}`)
    if (culprit.volatileVariables.length) lines.push(`Volatile variables ${culprit.volatileVariables.join(', ')}`)
    lines.push(`Recommendation — ${RECOMMENDATIONS[culprit.recommendation]}`)
  } else {
    lines.push('Culprit none identified')
  }
  lines.push(formatToolDrift(session.latestToolDrift))
  return lines.join('\n')
}

function formatBoard(board: CachelineStateSnapshot['healthBoard']): string {
  if (!board.length) return 'No contributor comparisons recorded yet.'
  return board.slice(0, 10).map(contributor => {
    const { grade, attribution, invalidations, estimatedWastedTokens, estimatedWastedUsd } = contributor
    const cost = estimatedWastedUsd === null ? 'USD unreported' : USD.format(estimatedWastedUsd)
    return `${grade} · ${attribution.label} · invalidations ${invalidations} · estimated waste ${estimatedWastedTokens.toLocaleString('en-US')} tokens (${cost})`
  }).join('\n')
}

async function runAction(
  runtime: CachelineHostRuntime,
  signal: AbortSignal,
  payload: CachelineActionPayload,
  message: string,
  onCommit?: (result: CachelineActionResponse) => void,
): Promise<DshCommandResult> {
  if (signal.aborted) return CANCELLED
  try {
    const result = await runtime.handleAction(payload, signal)
    if (result.ok) onCommit?.(result)
    if (signal.aborted) return CANCELLED
    return result.ok
      ? success(result.message ?? message)
      : { kind: 'error', text: result.error ?? 'Cacheline action failed.' }
  } catch (error) {
    if (signal.aborted) return CANCELLED
    return { kind: 'error', text: error instanceof Error ? error.message : 'Cacheline action failed.' }
  }
}

export function createCachelineCommand(runtime: CachelineHostRuntime): DshCommandDefinition {
  const undoTokens = new Map<string, string>()

  function approve(sessionId: string, sectionName: string, signal: AbortSignal): DshCommandResult | Promise<DshCommandResult> {
    const sections = runtime.getLiveSectionCandidates(sessionId, sectionName)
    if (!sections.length) return { kind: 'error', text: `No live section named ${sectionName} in this session.` }
    const contributors = new Set(sections.map(section => section.sourcePlugin ?? null))
    if (contributors.size > 1) {
      return { kind: 'error', text: 'Multiple contributors share this section name. Approve the specific contributor in the Cacheline drawer.' }
    }
    const blocked = sectionApprovalBlock(sections)
    if (blocked) return { kind: 'error', text: blocked }

    const { approvedSectionRules } = runtime.getSnapshot(sessionId).policy
    if (sections.some(section => requiresSectionReview(section, approvedSectionRules))) {
      const risks = new Set(sections.map(({ risk }) => `${risk.level} risk (${risk.reasons.map(({ code }) => code).join(', ')})`))
      return { kind: 'error', text: `${sectionName} requires review for ${[...risks].join(', ')}. Review and confirm in the Cacheline drawer.` }
    }

    const sourcePlugin = sections[0]!.sourcePlugin ?? null
    const reviewedRiskReasons = [...new Set(sections.flatMap(section => section.risk.reasons.map(({ code }) => code)))]
    return runAction(runtime, signal, {
      type: 'approve-dynamic-section', sessionId, sectionName, sourcePlugin, reviewedRiskLevel: 'low', reviewedRiskReasons,
    }, `Approved override for ${sectionName}.`, ({ undoToken }) => {
      if (undoToken === undefined) return
      const key = JSON.stringify([sessionId, sectionName])
      undoTokens.delete(key)
      undoTokens.set(key, undoToken)
      if (undoTokens.size > MAX_APPROVAL_UNDOS) undoTokens.delete(undoTokens.keys().next().value!)
    })
  }

  async function undo(sessionId: string, sectionName: string, signal: AbortSignal): Promise<DshCommandResult> {
    const key = JSON.stringify([sessionId, sectionName])
    const token = undoTokens.get(key)
    if (token !== undefined) {
      const clearToken = () => { if (undoTokens.get(key) === token) undoTokens.delete(key) }
      const result = await runAction(runtime, signal, { type: 'undo-approval', undoToken: token },
        `Undid approval for ${sectionName}.`, clearToken)
      if (result.kind !== 'error' || result.text !== INVALID_APPROVAL_UNDO) return result
      clearToken()
    }

    const rules = runtime.getSnapshot(sessionId).policy.approvedSectionRules.filter(rule => rule.sectionName === sectionName)
    if (!rules.length) return { kind: 'error', text: `No approval found for ${sectionName}.` }
    const contributors = new Set(rules.map(rule => rule.sourcePlugin ?? null))
    if (contributors.size > 1) {
      return { kind: 'error', text: 'Multiple contributors have approvals for this section. Revoke the specific contributor in the Cacheline drawer.' }
    }
    return runAction(runtime, signal, {
      type: 'revoke-dynamic-section', sectionName, sourcePlugin: rules[0]!.sourcePlugin ?? null,
    }, `Revoked override for ${sectionName}.`)
  }

  return {
    definitionId: 'dsh-cacheline',
    name: 'cacheline',
    description: 'Inspect prompt cache X-ray, keepalive lock, and savings ledger',
    recordInput: false,
    handler({ agent, rawInput, signal }) {
      if (signal.aborted) return CANCELLED

      const input = rawInput.trim()
      const separator = input.search(/\s/u)
      const subcommand = (separator === -1 ? input : input.slice(0, separator)) || 'status'
      const argument = separator === -1 ? '' : input.slice(separator).trim()
      const sessionId = agent.session.id

      switch (subcommand) {
        case 'status':
          return argument ? usage('status') : success(formatStatus(runtime.getSnapshot(sessionId), sessionId))
        case 'xray':
          return argument ? usage('xray') : success(formatXray(runtime.getSnapshot(sessionId).sessions[0]))
        case 'lock': {
          const durationMs = argument ? Number(argument) * 60_000 : undefined
          if (durationMs !== undefined && (!Number.isFinite(durationMs) || durationMs <= 0)) {
            return usage('lock [positive minutes]')
          }
          return runAction(runtime, signal, { type: 'set-overtime-lock', sessionId, enabled: true, durationMs }, 'Overtime Lock engaged.')
        }
        case 'unlock':
          if (argument) return usage('unlock')
          return runAction(runtime, signal, { type: 'set-overtime-lock', sessionId, enabled: false }, 'Overtime Lock released.')
        case 'mode': {
          if (argument !== 'observe' && argument !== 'safe' && argument !== 'approved') return usage('mode <observe|safe|approved>')
          const mode = MODES[argument]
          return runAction(runtime, signal, { type: 'set-mode', mode }, `Linker mode set to ${mode}.`)
        }
        case 'approve':
          return argument ? approve(sessionId, argument, signal) : usage('approve <sectionName>')
        case 'undo':
          return argument ? undo(sessionId, argument, signal) : usage('undo <sectionName>')
        case 'board':
          return argument ? usage('board') : success(formatBoard(runtime.getSnapshot().healthBoard))
        case 'ping':
          if (argument) return usage('ping')
          return runAction(runtime, signal, { type: 'trigger-keepalive', sessionId }, 'Keepalive probe completed.')
        case 'reset':
          if (argument === 'all') return runAction(runtime, signal, { type: 'reset-ledger' }, 'All ledger records reset.')
          if (argument && argument !== 'session') return usage('reset [session|all]')
          return runAction(runtime, signal, { type: 'reset-ledger', sessionId }, 'Session ledger reset.')
        case 'help':
          return argument ? usage('help') : success(HELP)
        default:
          return { kind: 'error', text: `Unknown Cacheline subcommand ${subcommand}. Use /cacheline help.` }
      }
    },
  }
}
