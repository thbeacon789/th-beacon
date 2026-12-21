import { describe, it, expect } from 'vitest'
import {
  narrowSeverity,
  narrowIssueStatus,
  narrowHealthStatus,
  narrowEventSource,
  rowToIssue,
  rowToAiFix,
  rowToAiJudgment,
  narrowAiUsageSource,
  rowToService,
  ruleRowToTriageRule,
  rowToSecurityScan,
} from '@/store/mapping'
import type { Database } from '@/db/database.types'

type IssueRow = Database['public']['Tables']['issues']['Row']
type ServiceRow = Database['public']['Tables']['services']['Row']
type RuleRow = Database['public']['Tables']['triage_rules']['Row']

const issueRow: IssueRow = {
  id: 'i-1',
  service_id: 's-1',
  fingerprint: 'fp',
  severity: 'P1',
  status: 'acknowledged',
  count: 3,
  first_seen: '2026-07-27T10:00:00+00:00',
  last_seen: '2026-07-27T10:05:00+00:00',
  level: 'error',
  error_type: 'TypeError',
  message: 'boom',
  tags: ['db'],
  ai_severity: null,
  ai_category: null,
  ai_reason: null,
  ai_suggestion: null,
  ai_model: null,
  ai_judged_at: null,
  ai_error: null,
  ai_fix_status: null,
  ai_fix_pr_url: null,
  ai_fix_summary: null,
  ai_fix_reported_at: null,
  acknowledged_at: null,
  acknowledged_by: null,
  resolved_at: null,
  resolved_by: null,
  status_changed_by: null,
  reopen_count: 0,
  incident_first_seen: '2026-07-27T10:00:00+00:00',
  incident_count: 3,
  created_at: '2026-07-27T10:00:00+00:00',
  updated_at: '2026-07-27T10:05:00+00:00',
}

const serviceRow: ServiceRow = {
  id: 's-1',
  name: 'svc-a',
  webhook_secret: null,
  description: null,
  owner_discord_ids: [],
  owner_discord_id: null, // 舊欄位待 migration 刪除；database.types.ts 重生後移除此行
  discord_webhook_url: null,
  health_window_minutes: 15,
  health_failure_threshold: 2,
  poll_health_url: 'https://a/health',
  poll_error_url: null,
  poll_interval_seconds: 60,
  poll_timeout_ms: 5000,
  poll_expected_status: 200,
  poll_cursor: null,
  poll_consecutive_failures: 1,
  last_poll_at: '2026-07-27T10:04:00+00:00',
  last_poll_healthy: false,
  health_status: 'degraded',
  created_at: '2026-07-27T09:00:00+00:00',
  updated_at: '2026-07-27T10:04:00+00:00',
}

const ruleRow: RuleRow = {
  id: 'r-1',
  service_id: 's-1',
  priority: 10,
  severity: 'P0',
  tags: ['db'],
  match: { errorType: 'TypeError', minCountInWindow: 5, serviceId: 'SHOULD-BE-IGNORED' },
  enabled: true,
  created_at: '2026-07-27T09:00:00+00:00',
}

describe('narrow validators', () => {
  it('pass through valid values and throw on invalid', () => {
    expect(narrowSeverity('P0')).toBe('P0')
    expect(narrowIssueStatus('resolved')).toBe('resolved')
    expect(narrowHealthStatus('down')).toBe('down')
    expect(narrowEventSource('poll')).toBe('poll')
    expect(() => narrowSeverity('P9')).toThrow(/invalid severity/)
    expect(() => narrowIssueStatus('closed')).toThrow(/invalid issue status/)
    expect(() => narrowHealthStatus('ok')).toThrow(/invalid health status/)
    expect(() => narrowEventSource('sentry')).toThrow(/invalid event source/)
  })
})

describe('rowToIssue', () => {
  it('maps snake_case row to StoredIssue with narrowed unions', () => {
    expect(rowToIssue(issueRow)).toEqual({
      id: 'i-1',
      serviceId: 's-1',
      fingerprint: 'fp',
      severity: 'P1',
      status: 'acknowledged',
      count: 3,
      firstSeen: '2026-07-27T10:00:00+00:00',
      lastSeen: '2026-07-27T10:05:00+00:00',
      level: 'error',
      errorType: 'TypeError',
      message: 'boom',
      tags: ['db'],
      ai: null,
      aiFix: null,
      acknowledgedAt: null,
      acknowledgedBy: null,
      resolvedAt: null,
      resolvedBy: null,
      reopenCount: 0,
      incidentFirstSeen: '2026-07-27T10:00:00+00:00',
      incidentCount: 3,
    })
  })

  it('maps ai_* 欄位；ai_judged_at 為 null 時 ai 為 null，失敗紀錄 severity 為 null', () => {
    const judged = rowToIssue({
      ...issueRow,
      ai_severity: 'P0',
      ai_category: 'env',
      ai_reason: 'r',
      ai_suggestion: 's',
      ai_model: 'm',
      ai_judged_at: '2026-10-27T00:00:00+00:00',
    })
    expect(judged.ai).toEqual({
      severity: 'P0',
      category: 'env',
      reason: 'r',
      suggestion: 's',
      model: 'm',
      judgedAt: '2026-10-27T00:00:00+00:00',
      error: null,
    })
    const failed = rowToIssue({ ...issueRow, ai_judged_at: '2026-10-27T00:00:00+00:00', ai_error: 'timeout' })
    expect(failed.ai).toMatchObject({ severity: null, category: null, error: 'timeout' })
  })

  it('throws on invalid severity in row', () => {
    expect(() => rowToIssue({ ...issueRow, severity: 'P9' })).toThrow(/invalid severity/)
  })
})

describe('rowToService', () => {
  it('maps poll state when poll_health_url is configured', () => {
    expect(rowToService(serviceRow)).toEqual({
      id: 's-1',
      name: 'svc-a',
      healthWindowMinutes: 15,
      healthFailureThreshold: 2,
      healthStatus: 'degraded',
      discordWebhookUrl: null,
      description: null,
      ownerDiscordIds: [],
      poll: { lastPollAt: '2026-07-27T10:04:00+00:00', healthy: false, consecutiveFailures: 1 },
    })
  })

  it('maps poll to null when health polling is not configured', () => {
    expect(rowToService({ ...serviceRow, poll_health_url: null }).poll).toBeNull()
  })
})

describe('ruleRowToTriageRule', () => {
  it('maps columns and validated match, ignoring any serviceId inside jsonb', () => {
    const rule = ruleRowToTriageRule(ruleRow)
    expect(rule).toEqual({
      id: 'r-1',
      priority: 10,
      severity: 'P0',
      tags: ['db'],
      match: { errorType: 'TypeError', minCountInWindow: 5 },
    })
    expect('serviceId' in rule.match).toBe(false)
  })

  it('rejects non-object match', () => {
    expect(() => ruleRowToTriageRule({ ...ruleRow, match: 'nope' })).toThrow(/must be a JSON object/)
    expect(() => ruleRowToTriageRule({ ...ruleRow, match: [1] })).toThrow(/must be a JSON object/)
  })

  it('rejects wrongly-typed match fields', () => {
    expect(() => ruleRowToTriageRule({ ...ruleRow, match: { errorType: 7 } })).toThrow(/match\.errorType/)
    expect(() => ruleRowToTriageRule({ ...ruleRow, match: { windowMinutes: 'x' } })).toThrow(/match\.windowMinutes/)
  })
})

describe('rowToAiJudgment', () => {
  type JRow = Database['public']['Tables']['ai_judgments']['Row']
  const jRow: JRow = {
    id: 'j-1',
    issue_id: 'i-1',
    service_id: 's-1',
    source: 'server',
    severity: 'P1',
    category: 'app',
    model: 'claude-sonnet-5-5',
    judged_at: '2026-11-11T01:00:00+00:00',
    last_judged_at: '2026-11-11T02:00:00+00:00',
    merge_count: 2,
    severity_verdict: 'wrong',
    severity_correct: 'P0',
    category_verdict: 'correct',
    category_correct: null,
    labeled_by: 'u-1',
    labeled_at: '2026-11-11T03:00:00+00:00',
    created_at: '2026-11-11T01:00:00+00:00',
  }

  it('轉換欄位並收斂 label', () => {
    expect(rowToAiJudgment(jRow)).toEqual({
      id: 'j-1',
      issueId: 'i-1',
      serviceId: 's-1',
      source: 'server',
      severity: 'P1',
      category: 'app',
      model: 'claude-sonnet-5-5',
      judgedAt: '2026-11-11T01:00:00+00:00',
      lastJudgedAt: '2026-11-11T02:00:00+00:00',
      mergeCount: 2,
      label: { severityVerdict: 'wrong', severityCorrect: 'P0', categoryVerdict: 'correct', categoryCorrect: null },
      labeledBy: 'u-1',
      labeledAt: '2026-11-11T03:00:00+00:00',
    })
  })

  it('遇非法 source 拋錯', () => {
    expect(() => rowToAiJudgment({ ...jRow, source: 'bogus' })).toThrow('invalid ai judgment source')
    expect(() => narrowAiUsageSource('bogus')).toThrow('invalid ai usage source')
    expect(narrowAiUsageSource('ci_pr')).toBe('ci_pr')
    expect(narrowAiUsageSource('ci_docs')).toBe('ci_docs')
  })
})

describe('rowToAiFix', () => {
  it('ai_fix_reported_at 為 null → aiFix null', () => {
    expect(rowToAiFix(issueRow)).toBeNull()
    expect(rowToIssue(issueRow).aiFix).toBeNull()
  })

  it('四欄齊全 → IssueAiFix', () => {
    const row = {
      ...issueRow,
      ai_fix_status: 'pr_opened',
      ai_fix_pr_url: 'https://github.com/o/r/pull/1',
      ai_fix_summary: 'fixed',
      ai_fix_reported_at: '2026-11-13T00:00:00+00:00',
    }
    expect(rowToAiFix(row)).toEqual({
      status: 'pr_opened',
      prUrl: 'https://github.com/o/r/pull/1',
      summary: 'fixed',
      reportedAt: '2026-11-13T00:00:00+00:00',
    })
  })

  it('ai_fix_status 非三值 → throw', () => {
    expect(() =>
      rowToAiFix({ ...issueRow, ai_fix_status: 'bogus', ai_fix_reported_at: '2026-11-13T00:00:00+00:00' }),
    ).toThrow()
  })
})

describe('rowToSecurityScan', () => {
  it('findings 元素無 key 時補 _fallback 與 keyFallback', () => {
    const row = {
      id: 'i', service_id: 's', scanned_at: '2026-11-18T00:00:00.000Z', kind: 'vm',
      checks: {}, certs: [], log_volume: null, exposure: [], inventory: null,
      findings: [
        { check: 'ports', severity: 'high', title: 't', recommendation: 'r' },
        { check: 'ports', key: 'tcp/22', severity: 'high', title: 't', recommendation: 'r' },
      ],
    } as unknown as Parameters<typeof rowToSecurityScan>[0]
    const r = rowToSecurityScan(row)
    expect(r.findings[0]).toMatchObject({ key: '_fallback', keyFallback: true })
    expect(r.findings[1]).toMatchObject({ key: 'tcp/22' })
    expect('keyFallback' in r.findings[1]).toBe(false)
  })

  it('checks 無 deps、row.deps 為 null 時補 na 與 null；有則原樣', () => {
    const base = {
      id: 'i', service_id: 's', scanned_at: '2026-11-18T00:00:00.000Z', kind: 'vm',
      checks: { ports: { status: 'ok', summary: '' } }, certs: [], log_volume: null, exposure: [], inventory: null,
      findings: [], deps: null,
    }
    const old = rowToSecurityScan(base as unknown as Parameters<typeof rowToSecurityScan>[0])
    expect(old.checks.deps).toEqual({ status: 'na', summary: '' })
    expect(old.deps).toBeNull()
    const deps = [{ image: 'app', digest: null, containers: ['web'], error: 'x' }]
    const withDeps = rowToSecurityScan({
      ...base, checks: { ports: { status: 'ok', summary: '' }, deps: { status: 'bad', summary: 's' } }, deps,
    } as unknown as Parameters<typeof rowToSecurityScan>[0])
    expect(withDeps.checks.deps).toEqual({ status: 'bad', summary: 's' })
    expect(withDeps.deps).toEqual(deps)
  })
})
