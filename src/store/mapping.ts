import type { Database } from '@/db/database.types'
import { AI_FIX_STATUSES } from '@/core/ai-fix'
import type { AiJudgmentSource, AiUsageSource, EventSource, HealthStatus, IssueStatus, Severity, Verdict } from '@/core/types'
import type { RuleMatch, TriageRule } from '@/core/rules'
import type { DiagnosisCategory, HeartbeatRunStatus } from '@/core/heartbeat'
import { FALLBACK_KEY } from '@/core/security/constants'
import type { StoredSecurityScan } from '@/core/security/view'
import type { SecurityFindingRecord, SecurityFindingStatus, SecurityFindingWrite } from '@/core/security/findings'
import type { CheckKey, FindingSeverity } from '@/core/security/types'
import type { CommentKind, StoredComment } from '@/core/comments'
import type { StatusEvent } from '@/core/status-history'
import type { IssueAiFix, IssueAiTriage, ServiceRecord, StoredIssue, PollConfig, StoredHeartbeat, StoredAiJudgment } from '@/store/contracts'

type IssueRow = Database['public']['Tables']['issues']['Row']
type ServiceRow = Database['public']['Tables']['services']['Row']
type RuleRow = Database['public']['Tables']['triage_rules']['Row']
type HeartbeatRow = Database['public']['Tables']['heartbeats']['Row']
type SecurityScanRow = Database['public']['Tables']['security_scans']['Row']
type SecurityFindingRow = Database['public']['Tables']['security_findings']['Row']
type AiJudgmentRow = Database['public']['Tables']['ai_judgments']['Row']

const SEVERITIES: readonly Severity[] = ['P0', 'P1', 'P2']
const ISSUE_STATUSES: readonly IssueStatus[] = ['open', 'acknowledged', 'resolved', 'ignored']
const HEALTH_STATUSES: readonly HealthStatus[] = ['down', 'degraded', 'healthy']
const EVENT_SOURCES: readonly EventSource[] = ['push', 'poll']

function narrow<T extends string>(value: string, allowed: readonly T[], label: string): T {
  if ((allowed as readonly string[]).includes(value)) return value as T
  throw new Error(`invalid ${label}: ${value}`)
}

export const narrowSeverity = (v: string): Severity => narrow(v, SEVERITIES, 'severity')
export const narrowIssueStatus = (v: string): IssueStatus => narrow(v, ISSUE_STATUSES, 'issue status')
export const narrowHealthStatus = (v: string): HealthStatus => narrow(v, HEALTH_STATUSES, 'health status')
export const narrowEventSource = (v: string): EventSource => narrow(v, EVENT_SOURCES, 'event source')

const COMMENT_KINDS: readonly CommentKind[] = ['comment', 'resolve']
export const narrowCommentKind = (v: string): CommentKind => narrow(v, COMMENT_KINDS, 'comment kind')

export function rowToComment(row: { id: string; author: string; body: string; kind: string; created_at: string }): StoredComment {
  return { id: row.id, author: row.author, body: row.body, kind: narrowCommentKind(row.kind), createdAt: row.created_at }
}

export function rowToStatusEvent(row: { id: string; from_status: string; to_status: string; actor: string | null; created_at: string }): StatusEvent {
  return { id: row.id, from: row.from_status, to: row.to_status, actor: row.actor, createdAt: row.created_at }
}

const CATEGORIES: readonly DiagnosisCategory[] = ['env', 'app']

export function rowToAiTriage(row: IssueRow): IssueAiTriage | null {
  // ai_judged_at 是「有判過（含失敗）」的唯一標記
  if (row.ai_judged_at === null) return null
  return {
    severity: row.ai_severity === null ? null : narrowSeverity(row.ai_severity),
    category: row.ai_category === null ? null : narrow(row.ai_category, CATEGORIES, 'ai category'),
    reason: row.ai_reason,
    suggestion: row.ai_suggestion,
    model: row.ai_model,
    judgedAt: row.ai_judged_at,
    error: row.ai_error,
  }
}

export function rowToAiFix(row: IssueRow): IssueAiFix | null {
  // ai_fix_reported_at 是「有回報過」的唯一標記
  if (row.ai_fix_reported_at === null) return null
  if (row.ai_fix_status === null) throw new Error('invalid ai fix status: null')
  return {
    status: narrow(row.ai_fix_status, AI_FIX_STATUSES, 'ai fix status'),
    prUrl: row.ai_fix_pr_url,
    summary: row.ai_fix_summary,
    reportedAt: row.ai_fix_reported_at,
  }
}

export function rowToIssue(row: IssueRow): StoredIssue {
  return {
    id: row.id,
    serviceId: row.service_id,
    fingerprint: row.fingerprint,
    severity: narrowSeverity(row.severity),
    status: narrowIssueStatus(row.status),
    count: row.count,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    level: row.level,
    errorType: row.error_type,
    message: row.message,
    tags: row.tags,
    ai: rowToAiTriage(row),
    aiFix: rowToAiFix(row),
    acknowledgedAt: row.acknowledged_at,
    acknowledgedBy: row.acknowledged_by,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    reopenCount: row.reopen_count,
    incidentFirstSeen: row.incident_first_seen,
    incidentCount: row.incident_count,
  }
}

export function rowToService(row: ServiceRow): ServiceRecord {
  return {
    id: row.id,
    name: row.name,
    healthWindowMinutes: row.health_window_minutes,
    healthFailureThreshold: row.health_failure_threshold,
    healthStatus: narrowHealthStatus(row.health_status),
    discordWebhookUrl: row.discord_webhook_url,
    description: row.description,
    ownerDiscordIds: row.owner_discord_ids,
    poll:
      row.poll_health_url === null
        ? null
        : {
            lastPollAt: row.last_poll_at,
            healthy: row.last_poll_healthy,
            consecutiveFailures: row.poll_consecutive_failures,
          },
  }
}

const MATCH_STRING_KEYS = ['level', 'errorType', 'messageIncludes'] as const
const MATCH_NUMBER_KEYS = ['minCountInWindow', 'windowMinutes'] as const

export function ruleRowToTriageRule(row: RuleRow): TriageRule {
  const raw = row.match
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`triage_rules.match must be a JSON object (rule ${row.id})`)
  }
  const source = raw as Record<string, unknown>
  const match: RuleMatch = {}
  for (const key of MATCH_STRING_KEYS) {
    const value = source[key]
    if (value !== undefined) {
      if (typeof value !== 'string') throw new Error(`match.${key} must be a string (rule ${row.id})`)
      match[key] = value
    }
  }
  for (const key of MATCH_NUMBER_KEYS) {
    const value = source[key]
    if (value !== undefined) {
      if (typeof value !== 'number') throw new Error(`match.${key} must be a number (rule ${row.id})`)
      match[key] = value
    }
  }
  // serviceId 的權威是 triage_rules.service_id 欄位（載入時查詢端過濾）；
  // jsonb 內出現 serviceId 一律忽略，避免雙重來源（Plan 2 review 驗收條件 #2）。
  return {
    id: row.id,
    priority: row.priority,
    severity: narrowSeverity(row.severity),
    tags: row.tags,
    match,
  }
}

export function rowToPollConfig(row: ServiceRow): PollConfig {
  return {
    healthUrl: row.poll_health_url,
    errorUrl: row.poll_error_url,
    intervalSeconds: row.poll_interval_seconds,
    timeoutMs: row.poll_timeout_ms,
    expectedStatus: row.poll_expected_status,
    cursor: row.poll_cursor,
  }
}

const RUN_STATUSES: readonly HeartbeatRunStatus[] = ['pass', 'fail']

export function rowToHeartbeat(row: HeartbeatRow): StoredHeartbeat {
  return {
    id: row.id,
    serviceId: row.service_id,
    name: row.name,
    intervalSeconds: row.interval_seconds,
    graceSeconds: row.grace_seconds,
    enabled: row.enabled,
    lastRunAt: row.last_run_at,
    lastSuccessAt: row.last_success_at,
    lastRunStatus:
      row.last_run_status === null
        ? null
        : narrow(row.last_run_status, RUN_STATUSES, 'heartbeat run status'),
    lastRunUrl: row.last_run_url,
    lastRunSummary: row.last_run_summary,
    createdAt: row.created_at,
  }
}

const AI_JUDGMENT_SOURCES: readonly AiJudgmentSource[] = ['server', 'ci']
const AI_USAGE_SOURCES: readonly AiUsageSource[] = ['server_triage', 'ci_diagnosis', 'ci_pr', 'ci_security', 'ci_docs']
const VERDICTS: readonly Verdict[] = ['correct', 'wrong']

export const narrowAiJudgmentSource = (v: string): AiJudgmentSource => narrow(v, AI_JUDGMENT_SOURCES, 'ai judgment source')
export const narrowAiUsageSource = (v: string): AiUsageSource => narrow(v, AI_USAGE_SOURCES, 'ai usage source')

export function rowToAiJudgment(row: AiJudgmentRow): StoredAiJudgment {
  return {
    id: row.id,
    issueId: row.issue_id,
    serviceId: row.service_id,
    source: narrowAiJudgmentSource(row.source),
    severity: narrowSeverity(row.severity),
    category: narrow(row.category, CATEGORIES, 'ai category'),
    model: row.model,
    judgedAt: row.judged_at,
    lastJudgedAt: row.last_judged_at,
    mergeCount: row.merge_count,
    label: {
      severityVerdict: row.severity_verdict === null ? null : narrow(row.severity_verdict, VERDICTS, 'severity verdict'),
      severityCorrect: row.severity_correct === null ? null : narrowSeverity(row.severity_correct),
      categoryVerdict: row.category_verdict === null ? null : narrow(row.category_verdict, VERDICTS, 'category verdict'),
      categoryCorrect: row.category_correct === null ? null : narrow(row.category_correct, CATEGORIES, 'ai category'),
    },
    labeledBy: row.labeled_by,
    labeledAt: row.labeled_at,
  }
}

const SCAN_KINDS: readonly StoredSecurityScan['kind'][] = ['vm', 'hosted']

/** jsonb 欄位由 /api/security-scan 寫入前驗證過，這裡只做型別收斂 */
export function rowToSecurityScan(row: SecurityScanRow): StoredSecurityScan {
  return {
    id: row.id,
    serviceId: row.service_id,
    scannedAt: row.scanned_at,
    kind: narrow(row.kind, SCAN_KINDS, 'scan kind'),
    // 舊快照沒有 deps 檢查項：補 na
    checks: {
      ...({ deps: { status: 'na', summary: '' } } as Partial<StoredSecurityScan['checks']>),
      ...(row.checks as unknown as Partial<StoredSecurityScan['checks']>),
    } as StoredSecurityScan['checks'],
    findings: (row.findings as unknown as Array<Record<string, unknown>>).map((f) =>
      typeof f.key === 'string' ? f : { ...f, key: FALLBACK_KEY, keyFallback: true },
    ) as unknown as StoredSecurityScan['findings'],
    certs: row.certs as unknown as StoredSecurityScan['certs'],
    logVolume: row.log_volume as unknown as StoredSecurityScan['logVolume'],
    exposure: row.exposure as unknown as StoredSecurityScan['exposure'],
    inventory: row.inventory === null ? null : (row.inventory as unknown as StoredSecurityScan['inventory']),
    deps: row.deps === null ? null : (row.deps as unknown as StoredSecurityScan['deps']),
  }
}

const FINDING_STATUSES: readonly SecurityFindingStatus[] = ['open', 'resolved', 'ignored']
const FINDING_SEVERITIES: readonly FindingSeverity[] = ['low', 'medium', 'high']
const CHECK_KEYS: readonly CheckKey[] = ['ports', 'updates', 'logins', 'logVolume', 'exposure', 'changes', 'cert', 'deps']

export function rowToSecurityFinding(row: SecurityFindingRow): SecurityFindingRecord {
  return {
    id: row.id,
    serviceId: row.service_id,
    fingerprint: row.fingerprint,
    check: narrow(row.check, CHECK_KEYS, 'security check'),
    status: narrow(row.status, FINDING_STATUSES, 'security finding status'),
    severity: narrow(row.severity, FINDING_SEVERITIES, 'security finding severity'),
    title: row.title,
    recommendation: row.recommendation,
    keyFallback: row.key_fallback,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    statusChangedAt: row.status_changed_at,
    statusChangedBy: row.status_changed_by,
    reopenCount: row.reopen_count,
    missedCount: row.missed_count,
  }
}

export function securityFindingWriteToRow(w: SecurityFindingWrite): Database['public']['Tables']['security_findings']['Insert'] {
  return {
    service_id: w.serviceId,
    fingerprint: w.fingerprint,
    check: w.check,
    status: w.status,
    severity: w.severity,
    title: w.title,
    recommendation: w.recommendation,
    key_fallback: w.keyFallback,
    first_seen_at: w.firstSeenAt,
    last_seen_at: w.lastSeenAt,
    status_changed_at: w.statusChangedAt,
    status_changed_by: w.statusChangedBy,
    reopen_count: w.reopenCount,
    missed_count: w.missedCount,
  }
}
