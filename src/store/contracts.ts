import type { AiJudgmentSource, AiUsageSource, CanonicalEvent, HealthStatus, Issue, IssueAiFix, IssueAiTriage, IssueStatus, JudgmentLabel, Severity } from '@/core/types'
import type { TriageRule } from '@/core/rules'
import type { OpenIssue, PollState } from '@/core/health'
import type { DiscordMessage } from '@/notify/message'
import type { DiagnosisCategory, HeartbeatDefinition, HeartbeatRunStatus } from '@/core/heartbeat'
import type { StoredSecurityScan } from '@/core/security/view'
import type { CommentKind, StoredComment } from '@/core/comments'
import type { StatusEvent } from '@/core/status-history'
import type { SecurityFindingRecord, SecurityFindingStatus, SecurityFindingWrite } from '@/core/security/findings'

export type { IssueAiTriage, IssueAiFix }

export type NewSecurityScan = Omit<StoredSecurityScan, 'id'>

export interface StoredIssue extends Issue {
  id: string
  ai: IssueAiTriage | null
  aiFix: IssueAiFix | null
  acknowledgedAt: string | null
  acknowledgedBy: string | null
  resolvedAt: string | null
  resolvedBy: string | null
  reopenCount: number
  incidentFirstSeen: string
  incidentCount: number
}

export interface ServiceRecord {
  id: string
  name: string
  healthWindowMinutes: number
  healthFailureThreshold: number
  healthStatus: HealthStatus
  poll: PollState | null
  discordWebhookUrl: string | null
  description: string | null
  ownerDiscordIds: string[]
}

export interface ServiceAuth {
  service: ServiceRecord
  webhookSecret: string | null
}

export interface UpsertOutcome {
  issue: StoredIssue
  created: boolean
  duplicate: boolean
  reopened: boolean
}

export interface PollConfig {
  healthUrl: string | null
  errorUrl: string | null
  intervalSeconds: number | null
  timeoutMs: number
  expectedStatus: number
  cursor: string | null
}

export interface PollableService {
  service: ServiceRecord
  config: PollConfig
  lastPollAt: string | null
}

export interface PollStateUpdate {
  lastPollAt: string
  healthy: boolean | null
  consecutiveFailures: number
  cursor?: string
}

export interface LatestNotification {
  severity: Severity
  sentAt: string
}

export type NotificationKind = 'alert' | 'count_edit' | 'resolve_reply'

export interface NotificationRecord {
  issueId: string
  serviceId: string
  fingerprint: string
  severity: Severity
  status: 'sent' | 'failed'
  countAtSend: number
  sentAt: string
  kind: NotificationKind
  incidentSeq: number
  discordChannelId: string | null
  discordMessageId: string | null
  payload: DiscordMessage | null
}

export interface IncidentRoot {
  channelId: string
  messageId: string
  payload: DiscordMessage
}

export interface StoredHeartbeat extends HeartbeatDefinition {
  id: string
  serviceId: string
  enabled: boolean
  lastSuccessAt: string | null
  lastRunStatus: HeartbeatRunStatus | null
  lastRunUrl: string | null
  lastRunSummary: string | null
}

export interface HeartbeatRun {
  status: HeartbeatRunStatus
  runUrl: string | null
  // pass 與 fail 都存——成功摘要（含耗時）是效能退化的早期信號
  summary: string | null
  at: string // ISO 8601
}

/** 後台登記頁的服務檢視。不含 webhook_secret 明文——金鑰只在產生的當下回傳一次。 */
export interface RegisteredService {
  id: string
  name: string
  hasWebhookSecret: boolean
  description: string | null
  ownerDiscordIds: string[]
  createdAt: string
  heartbeats: StoredHeartbeat[]
}

export interface NewHeartbeat {
  name: string
  intervalSeconds: number
  graceSeconds: number
}

export interface NewAiJudgment {
  issueId: string
  serviceId: string
  source: AiJudgmentSource
  severity: Severity
  category: DiagnosisCategory
  model: string | null
  judgedAt: string // ISO
}

export interface StoredAiJudgment extends NewAiJudgment {
  id: string
  lastJudgedAt: string
  mergeCount: number
  label: JudgmentLabel
  labeledBy: string | null
  labeledAt: string | null
}

export interface NewAiUsage {
  serviceId: string
  source: AiUsageSource
  model: string | null
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
  occurredAt: string
}

export interface Store {
  getService(serviceId: string): Promise<ServiceRecord | null>
  getServiceByName(name: string): Promise<ServiceAuth | null>
  upsertIssueWithEvent(event: CanonicalEvent): Promise<UpsertOutcome>
  loadRules(serviceId: string): Promise<TriageRule[]>
  updateIssueTriage(issueId: string, severity: Severity, tags: string[]): Promise<void>
  listOpenIssues(serviceId: string): Promise<OpenIssue[]>
  // 該服務 lastSeen >= sinceIso 的所有 issue（任何狀態），供 AI 判級的統計用。
  listRecentIssues(
    serviceId: string,
    sinceIso: string,
  ): Promise<Array<{ severity: Severity; status: IssueStatus; firstSeen: string; lastSeen: string }>>
  updateServiceHealth(serviceId: string, health: HealthStatus): Promise<void>
  listPollableServices(): Promise<PollableService[]>
  updatePollState(serviceId: string, state: PollStateUpdate): Promise<void>
  getLatestSentNotification(
    serviceId: string,
    fingerprint: string,
    incidentSeq: number,
  ): Promise<LatestNotification | null>
  /** 依 id 取單一 issue；不存在回 null */
  getIssue(issueId: string): Promise<StoredIssue | null>
  /** 該 issue、該事故序號中 sent_at 最早、kind='alert'、status='sent' 且有 messageId 的通知 */
  getIncidentRoot(issueId: string, incidentSeq: number): Promise<IncidentRoot | null>
  /**
   * 單一條件式轉換（where status in allowedFrom）。issue 不存在回 null；
   * 存在但現況不在 allowedFrom 回 { issue: 現況, changed: false }。
   */
  transitionIssueStatus(
    issueId: string,
    to: IssueStatus,
    allowedFrom: readonly IssueStatus[],
    actor: string | null,
    nowIso: string,
    /** 有值時 reopen_count 必須相符才轉換（防止舊事故的按鈕作用到新事故） */
    expectedReopenCount?: number,
  ): Promise<{ issue: StoredIssue; changed: boolean } | null>
  findActiveIssueIds(
    serviceId: string,
    match: { fingerprint: string } | { errorType: 'health_check_failed' },
  ): Promise<string[]>
  recordNotification(record: NotificationRecord): Promise<void>
  listEnabledHeartbeats(): Promise<StoredHeartbeat[]>
  recordHeartbeatRun(serviceId: string, name: string, run: HeartbeatRun): Promise<StoredHeartbeat | null>
  recordIssueAiTriage(issueId: string, triage: IssueAiTriage): Promise<void>
  /** 不論 enabled；找不到回 null */
  getHeartbeat(serviceId: string, name: string): Promise<StoredHeartbeat | null>
  /** 覆寫；issue 不存在 throw `unknown issue: <id>` */
  recordIssueAiFix(issueId: string, fix: IssueAiFix): Promise<void>

  // ---- 後台登記（Plan 9）：唯一寫入路徑是登入後的 server action ----
  /** 名稱已存在時回 null（unique 違反由 DB 判定，不做 check-then-insert 競態） */
  createService(
    name: string,
    webhookSecret: string,
    description: string | null,
    ownerDiscordIds?: string[],
  ): Promise<ServiceRecord | null>
  /** 服務不存在時回 false */
  updateServiceDescription(serviceId: string, description: string | null): Promise<boolean>
  /** 設定／清除（空陣列）負責人。服務不存在時回 false */
  updateServiceOwners(serviceId: string, ownerDiscordIds: string[]): Promise<boolean>
  /** 同服務下名稱已存在時回 null */
  createHeartbeat(serviceId: string, heartbeat: NewHeartbeat): Promise<StoredHeartbeat | null>
  /** 服務不存在時回 false */
  rotateWebhookSecret(serviceId: string, webhookSecret: string): Promise<boolean>
  listRegisteredServices(): Promise<RegisteredService[]>

  // ---- AI 判級準確率與花費統計 ----
  /** 與該 issue 最新一筆判定 severity＋category 皆同 → 併入（last_judged_at 更新、merge_count+1、標記不動）；否則新增。 */
  recordAiJudgment(j: NewAiJudgment): Promise<{ id: string; merged: boolean }>
  getAiJudgment(judgmentId: string): Promise<StoredAiJudgment | null>
  /** 覆寫整組標記；判定不存在回 false */
  labelAiJudgment(judgmentId: string, label: JudgmentLabel, labeledBy: string, nowIso: string): Promise<boolean>
  recordAiUsage(u: NewAiUsage): Promise<{ id: string }>

  // ---- 資安掃描 ----
  /** (serviceId, scannedAt) 重複回 null */
  insertSecurityScan(scan: NewSecurityScan): Promise<{ id: string } | null>
  /** from <= scannedAt < before，依 scannedAt 升冪 */
  listSecurityScansBetween(serviceId: string, fromIso: string, beforeIso: string): Promise<StoredSecurityScan[]>
  /** 回傳刪除筆數。每個服務 scannedAt 最新的一筆一律保留（即使早於界線），服務才會顯示「停擺」而不是從頁面消失 */
  purgeSecurityScansBefore(beforeIso: string): Promise<number>
  /** 該服務最新一筆快照的 scannedAt；沒有則 null */
  getLatestSecurityScanAt(serviceId: string): Promise<string | null>
  listSecurityFindings(serviceId: string): Promise<SecurityFindingRecord[]>
  /** 以 (serviceId, fingerprint) upsert */
  upsertSecurityFindings(rows: SecurityFindingWrite[]): Promise<void>
  /** 僅當目前 status = expectedFrom 才更新（同時 missed_count 歸零）；成功回 true */
  setSecurityFindingStatus(id: string, to: SecurityFindingStatus, expectedFrom: SecurityFindingStatus, by: string, nowIso: string): Promise<boolean>
  addIssueComment(input: { issueId: string; author: string; body: string; kind: CommentKind }): Promise<StoredComment>
  /** created_at 升冪 */
  listIssueComments(issueId: string): Promise<StoredComment[]>
  addSecurityFindingComment(input: { findingId: string; author: string; body: string; kind: CommentKind }): Promise<StoredComment>
  /** 空陣列直接回 []（不查 DB）；created_at 升冪 */
  listSecurityFindingComments(findingIds: readonly string[]): Promise<Array<StoredComment & { findingId: string }>>
  /**
   * 狀態歷程由 DB trigger 在狀態變更的同一筆交易內寫入（見 migration status_events），沒有對應的寫入方法。
   * created_at 升冪。
   */
  listIssueStatusEvents(issueId: string): Promise<StatusEvent[]>
  /** 空陣列直接回 []（不查 DB）；created_at 升冪 */
  listSecurityFindingStatusEvents(findingIds: readonly string[]): Promise<Array<StatusEvent & { findingId: string }>>
}
