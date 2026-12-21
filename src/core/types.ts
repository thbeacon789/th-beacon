import type { DiagnosisCategory } from '@/core/heartbeat'
import type { AiFixStatus } from '@/core/ai-fix'
export type Severity = 'P0' | 'P1' | 'P2'
export type HealthStatus = 'down' | 'degraded' | 'healthy'
export type IssueStatus = 'open' | 'acknowledged' | 'resolved' | 'ignored'
export type EventSource = 'push' | 'poll'

export interface CanonicalEvent {
  serviceId: string
  source: EventSource
  level: string
  errorType: string
  message: string
  fingerprint: string
  occurredAt: string // ISO 8601
  severity?: Severity // 來源已判定的嚴重度（如 AI 診斷），有值時優先於規則引擎
  metadata: Record<string, unknown>
}

export interface Issue {
  fingerprint: string
  serviceId: string
  severity: Severity
  status: IssueStatus
  count: number
  firstSeen: string // ISO 8601
  lastSeen: string // ISO 8601
  level: string
  errorType: string
  message: string
  tags: string[]
}

/** Claude 對 issue 的判定紀錄。成功或失敗都寫，judgedAt 即「上次嘗試」時間。 */
export interface IssueAiTriage {
  severity: Severity | null // 失敗時 null
  category: DiagnosisCategory | null
  reason: string | null
  suggestion: string | null
  model: string | null
  judgedAt: string // ISO 8601
  error: string | null
}

// AI 判定準確率與花費統計
export type AiJudgmentSource = 'server' | 'ci'
export type AiUsageSource = 'server_triage' | 'ci_diagnosis' | 'ci_pr' | 'ci_security' | 'ci_docs'
export type Verdict = 'correct' | 'wrong'
export interface JudgmentLabel {
  severityVerdict: Verdict | null
  severityCorrect: Severity | null // 僅 verdict='wrong' 時非 null
  categoryVerdict: Verdict | null
  categoryCorrect: DiagnosisCategory | null
}
export const EMPTY_LABEL: JudgmentLabel = {
  severityVerdict: null,
  severityCorrect: null,
  categoryVerdict: null,
  categoryCorrect: null,
}

// issue 上的 AI 修復 PR 回報（POST /api/ai-fix）。
export interface IssueAiFix {
  status: AiFixStatus
  prUrl: string | null
  summary: string | null
  reportedAt: string // ISO 8601
}
