import { randomUUID } from 'node:crypto'
import type { CanonicalEvent, HealthStatus, IssueStatus, JudgmentLabel, Severity } from '@/core/types'
import { EMPTY_LABEL } from '@/core/types'
import { isSameJudgment } from '@/core/ai-judgment'
import type { TriageRule } from '@/core/rules'
import type { OpenIssue } from '@/core/health'
import type { ServiceRecord, ServiceAuth, Store, StoredIssue, UpsertOutcome, PollConfig, PollableService, PollStateUpdate, LatestNotification, NotificationRecord, StoredHeartbeat, HeartbeatRun, RegisteredService, NewHeartbeat, IssueAiTriage, IssueAiFix, IncidentRoot, NewAiJudgment, StoredAiJudgment, NewAiUsage, NewSecurityScan } from '@/store/contracts'
import type { StoredSecurityScan } from '@/core/security/view'
import type { CommentKind, StoredComment } from '@/core/comments'
import type { StatusEvent } from '@/core/status-history'
import type { SecurityFindingRecord, SecurityFindingStatus, SecurityFindingWrite } from '@/core/security/findings'

interface SeededRule {
  serviceId: string | null
  rule: TriageRule
}

export class InMemoryStore implements Store {
  private services = new Map<string, ServiceRecord>()
  private issues = new Map<string, StoredIssue>() // key: `${serviceId}:${fingerprint}`
  private dedup = new Map<string, string>() // key: `${serviceId}:${externalId}` → issueId
  private rules: SeededRule[] = []
  private secrets = new Map<string, string | null>() // serviceId → webhookSecret
  private pollConfigs = new Map<string, PollConfig>()
  private lastPollAts = new Map<string, string>()
  private notifications: NotificationRecord[] = []
  private heartbeats: StoredHeartbeat[] = []
  private createdAts = new Map<string, string>() // serviceId → created_at（僅登記頁需要）
  private aiJudgments: StoredAiJudgment[] = []
  private aiUsages: Array<NewAiUsage & { id: string }> = []
  private securityScans: StoredSecurityScan[] = []
  private securityFindings: SecurityFindingRecord[] = []
  private issueComments: Array<StoredComment & { issueId: string }> = []
  private findingComments: Array<StoredComment & { findingId: string }> = []
  // 鏡像 DB trigger（migration status_events）：狀態實際變更時各記一列
  private issueStatusEvents: Array<StatusEvent & { issueId: string }> = []
  private findingStatusEvents: Array<StatusEvent & { findingId: string }> = []
  private nextId = 1

  seedHeartbeat(serviceId: string, hb: Omit<StoredHeartbeat, 'serviceId'>): void {
    this.heartbeats.push({ ...hb, serviceId })
  }

  seedService(service: ServiceRecord, webhookSecret: string | null = null): void {
    this.services.set(service.id, service)
    this.secrets.set(service.id, webhookSecret)
  }

  seedRule(serviceId: string | null, rule: TriageRule): void {
    this.rules.push({ serviceId, rule })
  }

  seedPollConfig(serviceId: string, config: PollConfig): void {
    this.pollConfigs.set(serviceId, { ...config })
  }

  setIssueStatus(issueId: string, status: IssueStatus): void {
    for (const [key, issue] of this.issues) {
      if (issue.id === issueId) {
        this.issues.set(key, { ...issue, status })
        return
      }
    }
    throw new Error(`unknown issue: ${issueId}`)
  }

  async getService(serviceId: string): Promise<ServiceRecord | null> {
    const service = this.services.get(serviceId)
    if (service === undefined) return null
    return { ...service, poll: service.poll ? { ...service.poll } : null }
  }

  async getServiceByName(name: string): Promise<ServiceAuth | null> {
    for (const service of this.services.values()) {
      if (service.name === name) {
        return {
          service: { ...service, poll: service.poll ? { ...service.poll } : null },
          webhookSecret: this.secrets.get(service.id) ?? null,
        }
      }
    }
    return null
  }

  async upsertIssueWithEvent(event: CanonicalEvent): Promise<UpsertOutcome> {
    const externalId =
      typeof event.metadata.externalId === 'string' ? event.metadata.externalId : null

    if (externalId !== null) {
      const issueId = this.dedup.get(`${event.serviceId}:${externalId}`)
      if (issueId !== undefined) {
        const issue = this.findIssueById(issueId)
        return { issue: this.defensiveCopy(issue), created: false, duplicate: true, reopened: false }
      }
    }

    const key = `${event.serviceId}:${event.fingerprint}`
    const existing = this.issues.get(key)
    let issue: StoredIssue
    let created = false

    if (existing === undefined) {
      issue = {
        id: randomUUID(),
        serviceId: event.serviceId,
        fingerprint: event.fingerprint,
        severity: 'P2',
        status: 'open',
        count: 1,
        firstSeen: event.occurredAt,
        lastSeen: event.occurredAt,
        level: event.level,
        errorType: event.errorType,
        message: event.message,
        tags: [],
        ai: null,
        aiFix: null,
        acknowledgedAt: null,
        acknowledgedBy: null,
        resolvedAt: null,
        resolvedBy: null,
        reopenCount: 0,
        incidentFirstSeen: event.occurredAt,
        incidentCount: 1,
      }
      created = true
    } else {
      const reopening = existing.status === 'resolved'
      issue = {
        ...existing,
        count: existing.count + 1,
        lastSeen:
          new Date(existing.lastSeen) >= new Date(event.occurredAt)
            ? existing.lastSeen
            : event.occurredAt,
        // 取最後到達（與 SQL upsert 的 excluded.level 一致）
        level: event.level,
        status: reopening ? 'open' : existing.status,
        // 鏡像 rpc：resolved→open 開新事故並清空確認／解決紀錄
        ...(reopening
          ? {
              reopenCount: existing.reopenCount + 1,
              incidentFirstSeen: event.occurredAt,
              incidentCount: 1,
              acknowledgedAt: null,
              acknowledgedBy: null,
              resolvedAt: null,
              resolvedBy: null,
            }
          : { incidentCount: existing.incidentCount + 1 }),
      }
    }

    this.issues.set(key, issue)
    if (existing?.status === 'resolved') {
      // 復發重開不經 transitionIssueStatus：操作者一律為系統（null）
      this.issueStatusEvents.push({ id: randomUUID(), issueId: issue.id, from: 'resolved', to: 'open', actor: null, createdAt: new Date().toISOString() })
    }
    if (externalId !== null) this.dedup.set(`${event.serviceId}:${externalId}`, issue.id)
    return {
      issue: this.defensiveCopy(issue),
      created,
      duplicate: false,
      reopened: existing?.status === 'resolved',
    }
  }

  async loadRules(serviceId: string): Promise<TriageRule[]> {
    return this.rules
      .filter((r) => r.serviceId === null || r.serviceId === serviceId)
      .map((r) => r.rule)
  }

  async updateIssueTriage(issueId: string, severity: Severity, tags: string[]): Promise<void> {
    for (const [key, issue] of this.issues) {
      if (issue.id === issueId) {
        this.issues.set(key, { ...issue, severity, tags })
        return
      }
    }
    throw new Error(`unknown issue: ${issueId}`)
  }

  async listOpenIssues(serviceId: string): Promise<OpenIssue[]> {
    return [...this.issues.values()]
      .filter(
        (i) =>
          i.serviceId === serviceId && (i.status === 'open' || i.status === 'acknowledged'),
      )
      .map((i) => ({
        severity: i.severity,
        status: i.status,
        lastSeen: i.lastSeen,
        errorType: i.errorType,
      }))
  }

  async listRecentIssues(
    serviceId: string,
    sinceIso: string,
  ): Promise<Array<{ severity: Severity; status: IssueStatus; firstSeen: string; lastSeen: string }>> {
    const since = new Date(sinceIso).getTime()
    return [...this.issues.values()]
      .filter((i) => i.serviceId === serviceId && new Date(i.lastSeen).getTime() >= since)
      .map((i) => ({ severity: i.severity, status: i.status, firstSeen: i.firstSeen, lastSeen: i.lastSeen }))
  }

  async updateServiceHealth(serviceId: string, health: HealthStatus): Promise<void> {
    const service = this.services.get(serviceId)
    if (service === undefined) throw new Error(`unknown service: ${serviceId}`)
    this.services.set(serviceId, { ...service, healthStatus: health })
  }

  async listPollableServices(): Promise<PollableService[]> {
    const result: PollableService[] = []
    for (const [serviceId, config] of this.pollConfigs) {
      const service = this.services.get(serviceId)
      if (service === undefined) continue
      if (config.healthUrl === null && config.errorUrl === null) continue
      result.push({
        service: { ...service, poll: service.poll ? { ...service.poll } : null },
        config: { ...config },
        lastPollAt: this.lastPollAts.get(serviceId) ?? null,
      })
    }
    return result
  }

  async updatePollState(serviceId: string, state: PollStateUpdate): Promise<void> {
    const service = this.services.get(serviceId)
    if (service === undefined) throw new Error(`unknown service: ${serviceId}`)
    this.lastPollAts.set(serviceId, state.lastPollAt)
    const config = this.pollConfigs.get(serviceId)
    if (state.cursor !== undefined && config !== undefined) {
      this.pollConfigs.set(serviceId, { ...config, cursor: state.cursor })
    }
    if (config?.healthUrl != null) {
      this.services.set(serviceId, {
        ...service,
        poll: {
          lastPollAt: state.lastPollAt,
          healthy: state.healthy,
          consecutiveFailures: state.consecutiveFailures,
        },
      })
    }
  }

  async getLatestSentNotification(
    serviceId: string,
    fingerprint: string,
    incidentSeq: number,
  ): Promise<LatestNotification | null> {
    const sent = this.notifications
      .filter(
        (n) =>
          n.serviceId === serviceId &&
          n.fingerprint === fingerprint &&
          n.incidentSeq === incidentSeq &&
          (n.kind === 'alert' || n.kind === 'count_edit') &&
          n.status === 'sent',
      )
      .sort((a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime())
    return sent.length === 0 ? null : { severity: sent[0].severity, sentAt: sent[0].sentAt }
  }

  async getIssue(issueId: string): Promise<StoredIssue | null> {
    for (const issue of this.issues.values()) {
      if (issue.id === issueId) return this.defensiveCopy(issue)
    }
    return null
  }

  async getIncidentRoot(issueId: string, incidentSeq: number): Promise<IncidentRoot | null> {
    const roots = this.notifications
      .filter(
        (n) =>
          n.issueId === issueId &&
          n.incidentSeq === incidentSeq &&
          n.kind === 'alert' &&
          n.status === 'sent' &&
          n.discordMessageId !== null,
      )
      .sort((a, b) => new Date(a.sentAt).getTime() - new Date(b.sentAt).getTime())
    const root = roots[0]
    if (root === undefined || root.discordMessageId === null || root.payload === null) return null
    return {
      channelId: root.discordChannelId ?? '',
      messageId: root.discordMessageId,
      payload: root.payload,
    }
  }

  async transitionIssueStatus(
    issueId: string,
    to: IssueStatus,
    allowedFrom: readonly IssueStatus[],
    actor: string | null,
    nowIso: string,
    expectedReopenCount?: number,
  ): Promise<{ issue: StoredIssue; changed: boolean } | null> {
    for (const [key, issue] of this.issues) {
      if (issue.id !== issueId) continue
      if (
        !allowedFrom.includes(issue.status) ||
        (expectedReopenCount !== undefined && issue.reopenCount !== expectedReopenCount)
      ) {
        return { issue: this.defensiveCopy(issue), changed: false }
      }
      const updated: StoredIssue = { ...issue, status: to }
      if (to === 'acknowledged') {
        updated.acknowledgedAt = nowIso
        updated.acknowledgedBy = actor
      } else if (to === 'resolved') {
        updated.resolvedAt = nowIso
        updated.resolvedBy = actor
      } else if (to === 'open') {
        updated.acknowledgedAt = null
        updated.acknowledgedBy = null
        updated.resolvedAt = null
        updated.resolvedBy = null
      }
      this.issues.set(key, updated)
      if (issue.status !== to) {
        this.issueStatusEvents.push({ id: randomUUID(), issueId, from: issue.status, to, actor, createdAt: nowIso })
      }
      return { issue: this.defensiveCopy(updated), changed: true }
    }
    return null
  }

  async findActiveIssueIds(
    serviceId: string,
    match: { fingerprint: string } | { errorType: 'health_check_failed' },
  ): Promise<string[]> {
    return [...this.issues.values()]
      .filter(
        (i) =>
          i.serviceId === serviceId &&
          (i.status === 'open' || i.status === 'acknowledged') &&
          ('fingerprint' in match
            ? i.fingerprint === match.fingerprint
            : i.errorType === match.errorType),
      )
      .map((i) => i.id)
  }

  /** 測試用：目前記錄的全部通知 */
  listNotifications(): NotificationRecord[] {
    return this.notifications.map((n) => ({ ...n }))
  }

  async recordNotification(record: NotificationRecord): Promise<void> {
    this.notifications.push({ ...record })
  }

  async listEnabledHeartbeats(): Promise<StoredHeartbeat[]> {
    return this.heartbeats.filter((h) => h.enabled).map((h) => ({ ...h }))
  }

  async recordHeartbeatRun(
    serviceId: string,
    name: string,
    run: HeartbeatRun,
  ): Promise<StoredHeartbeat | null> {
    const index = this.heartbeats.findIndex((h) => h.serviceId === serviceId && h.name === name)
    if (index === -1) return null
    const current = this.heartbeats[index]
    const updated: StoredHeartbeat = {
      ...current,
      lastRunAt: run.at,
      lastRunStatus: run.status,
      lastRunUrl: run.runUrl,
      lastRunSummary: run.summary,
      // pass 才推進 last_success_at；fail 保留舊值
      lastSuccessAt: run.status === 'pass' ? run.at : current.lastSuccessAt,
    }
    this.heartbeats[index] = updated
    return { ...updated }
  }

  // ---- 後台登記 ----

  async createService(
    name: string,
    webhookSecret: string,
    description: string | null,
    ownerDiscordIds: string[] = [],
  ): Promise<ServiceRecord | null> {
    for (const existing of this.services.values()) {
      if (existing.name === name) return null
    }
    const service: ServiceRecord = {
      id: `service-${this.nextId++}`,
      name,
      healthWindowMinutes: 15,
      healthFailureThreshold: 2,
      healthStatus: 'healthy',
      poll: null,
      discordWebhookUrl: null,
      description,
      ownerDiscordIds,
    }
    this.services.set(service.id, service)
    this.secrets.set(service.id, webhookSecret)
    this.createdAts.set(service.id, new Date(0).toISOString())
    return { ...service }
  }

  async createHeartbeat(
    serviceId: string,
    heartbeat: NewHeartbeat,
  ): Promise<StoredHeartbeat | null> {
    if (this.heartbeats.some((h) => h.serviceId === serviceId && h.name === heartbeat.name)) {
      return null
    }
    const created: StoredHeartbeat = {
      id: `heartbeat-${this.nextId++}`,
      serviceId,
      name: heartbeat.name,
      intervalSeconds: heartbeat.intervalSeconds,
      graceSeconds: heartbeat.graceSeconds,
      enabled: true,
      lastRunAt: null,
      lastSuccessAt: null,
      lastRunStatus: null,
      lastRunUrl: null,
      lastRunSummary: null,
      createdAt: new Date(0).toISOString(),
    }
    this.heartbeats.push(created)
    return { ...created }
  }

  async updateServiceDescription(serviceId: string, description: string | null): Promise<boolean> {
    const service = this.services.get(serviceId)
    if (service === undefined) return false
    this.services.set(serviceId, { ...service, description })
    return true
  }

  async updateServiceOwners(serviceId: string, ownerDiscordIds: string[]): Promise<boolean> {
    const service = this.services.get(serviceId)
    if (service === undefined) return false
    this.services.set(serviceId, { ...service, ownerDiscordIds })
    return true
  }

  async recordIssueAiTriage(issueId: string, triage: IssueAiTriage): Promise<void> {
    for (const [key, issue] of this.issues) {
      if (issue.id === issueId) {
        this.issues.set(key, { ...issue, ai: { ...triage } })
        return
      }
    }
    throw new Error(`unknown issue: ${issueId}`)
  }

  async getHeartbeat(serviceId: string, name: string): Promise<StoredHeartbeat | null> {
    const hb = this.heartbeats.find((h) => h.serviceId === serviceId && h.name === name)
    return hb === undefined ? null : { ...hb }
  }

  async recordIssueAiFix(issueId: string, fix: IssueAiFix): Promise<void> {
    for (const [key, issue] of this.issues) {
      if (issue.id === issueId) {
        this.issues.set(key, { ...issue, aiFix: { ...fix } })
        return
      }
    }
    throw new Error(`unknown issue: ${issueId}`)
  }

  async rotateWebhookSecret(serviceId: string, webhookSecret: string): Promise<boolean> {
    if (!this.services.has(serviceId)) return false
    this.secrets.set(serviceId, webhookSecret)
    return true
  }

  async listRegisteredServices(): Promise<RegisteredService[]> {
    return [...this.services.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((service) => ({
        id: service.id,
        name: service.name,
        hasWebhookSecret: (this.secrets.get(service.id) ?? null) !== null,
        description: service.description,
        ownerDiscordIds: service.ownerDiscordIds,
        createdAt: this.createdAts.get(service.id) ?? new Date(0).toISOString(),
        heartbeats: this.heartbeats
          .filter((h) => h.serviceId === service.id)
          .map((h) => ({ ...h }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }))
  }

  // ---- AI 判級準確率與花費統計 ----

  /** 測試用：目前記錄的全部 AI 判定 */
  listAiJudgments(): StoredAiJudgment[] {
    return this.aiJudgments.map((j) => this.copyJudgment(j))
  }

  /** 測試用：目前記錄的全部 AI 用量 */
  listAiUsage(): Array<NewAiUsage & { id: string }> {
    return this.aiUsages.map((u) => ({ ...u }))
  }

  async recordAiJudgment(j: NewAiJudgment): Promise<{ id: string; merged: boolean }> {
    // 最新一筆 = 該 issue 中 judgedAt 最晚者（同時間取後寫入者）
    let latest: StoredAiJudgment | undefined
    for (const existing of this.aiJudgments) {
      if (existing.issueId !== j.issueId) continue
      if (latest === undefined || existing.judgedAt >= latest.judgedAt) latest = existing
    }
    if (latest !== undefined && isSameJudgment(latest, j)) {
      latest.lastJudgedAt = j.judgedAt
      latest.mergeCount += 1
      return { id: latest.id, merged: true }
    }
    const created: StoredAiJudgment = {
      ...j,
      id: randomUUID(),
      lastJudgedAt: j.judgedAt,
      mergeCount: 1,
      label: { ...EMPTY_LABEL },
      labeledBy: null,
      labeledAt: null,
    }
    this.aiJudgments.push(created)
    return { id: created.id, merged: false }
  }

  async getAiJudgment(judgmentId: string): Promise<StoredAiJudgment | null> {
    const found = this.aiJudgments.find((j) => j.id === judgmentId)
    return found === undefined ? null : this.copyJudgment(found)
  }

  async labelAiJudgment(
    judgmentId: string,
    label: JudgmentLabel,
    labeledBy: string,
    nowIso: string,
  ): Promise<boolean> {
    const found = this.aiJudgments.find((j) => j.id === judgmentId)
    if (found === undefined) return false
    found.label = { ...label }
    found.labeledBy = labeledBy
    found.labeledAt = nowIso
    return true
  }

  async recordAiUsage(u: NewAiUsage): Promise<{ id: string }> {
    const id = randomUUID()
    this.aiUsages.push({ ...u, id })
    return { id }
  }

  async insertSecurityScan(scan: NewSecurityScan): Promise<{ id: string } | null> {
    const dup = this.securityScans.some((s) => s.serviceId === scan.serviceId && s.scannedAt === scan.scannedAt)
    if (dup) return null
    const id = randomUUID()
    this.securityScans.push({ ...scan, id })
    return { id }
  }

  async listSecurityScansBetween(serviceId: string, fromIso: string, beforeIso: string): Promise<StoredSecurityScan[]> {
    const from = Date.parse(fromIso)
    const before = Date.parse(beforeIso)
    return this.securityScans
      .filter((s) => s.serviceId === serviceId && Date.parse(s.scannedAt) >= from && Date.parse(s.scannedAt) < before)
      .sort((a, b) => Date.parse(a.scannedAt) - Date.parse(b.scannedAt))
  }

  async purgeSecurityScansBefore(beforeIso: string): Promise<number> {
    const before = Date.parse(beforeIso)
    // 每個服務最新的一筆一律保留
    const latest = new Map<string, StoredSecurityScan>()
    for (const s of this.securityScans) {
      const cur = latest.get(s.serviceId)
      if (!cur || Date.parse(s.scannedAt) > Date.parse(cur.scannedAt)) latest.set(s.serviceId, s)
    }
    const kept = this.securityScans.filter((s) => Date.parse(s.scannedAt) >= before || latest.get(s.serviceId) === s)
    const removed = this.securityScans.length - kept.length
    this.securityScans = kept
    return removed
  }

  async getLatestSecurityScanAt(serviceId: string): Promise<string | null> {
    let max: string | null = null
    for (const s of this.securityScans) {
      if (s.serviceId === serviceId && (max === null || Date.parse(s.scannedAt) > Date.parse(max))) max = s.scannedAt
    }
    return max
  }

  async listSecurityFindings(serviceId: string): Promise<SecurityFindingRecord[]> {
    return this.securityFindings.filter((f) => f.serviceId === serviceId).map((f) => ({ ...f }))
  }

  async upsertSecurityFindings(rows: SecurityFindingWrite[]): Promise<void> {
    for (const { id, expectedStatus, ...w } of rows) {
      if (id !== undefined) {
        const idx = this.securityFindings.findIndex((f) => f.id === id)
        if (idx >= 0 && this.securityFindings[idx].status === expectedStatus) {
          if (w.status !== expectedStatus) this.recordFindingStatusEvent(id, expectedStatus, w.status, w.statusChangedBy)
          this.securityFindings[idx] = { ...w, id }
        }
        continue
      }
      const exists = this.securityFindings.some((f) => f.serviceId === w.serviceId && f.fingerprint === w.fingerprint)
      if (!exists) this.securityFindings.push({ ...w, id: randomUUID() })
    }
  }

  async setSecurityFindingStatus(id: string, to: SecurityFindingStatus, expectedFrom: SecurityFindingStatus, by: string, nowIso: string): Promise<boolean> {
    const f = this.securityFindings.find((x) => x.id === id)
    if (!f || f.status !== expectedFrom) return false
    if (to !== expectedFrom) this.recordFindingStatusEvent(id, expectedFrom, to, by)
    f.status = to
    f.statusChangedAt = nowIso
    f.statusChangedBy = by
    f.missedCount = 0
    return true
  }

  async addIssueComment(input: { issueId: string; author: string; body: string; kind: CommentKind }): Promise<StoredComment> {
    const row = { id: randomUUID(), issueId: input.issueId, author: input.author, body: input.body, kind: input.kind, createdAt: new Date().toISOString() }
    this.issueComments.push(row)
    return this.toComment(row)
  }

  async listIssueComments(issueId: string): Promise<StoredComment[]> {
    return this.issueComments.filter((c) => c.issueId === issueId).map((c) => this.toComment(c))
  }

  async addSecurityFindingComment(input: { findingId: string; author: string; body: string; kind: CommentKind }): Promise<StoredComment> {
    const row = { id: randomUUID(), findingId: input.findingId, author: input.author, body: input.body, kind: input.kind, createdAt: new Date().toISOString() }
    this.findingComments.push(row)
    return this.toComment(row)
  }

  async listSecurityFindingComments(findingIds: readonly string[]): Promise<Array<StoredComment & { findingId: string }>> {
    if (findingIds.length === 0) return []
    return this.findingComments.filter((c) => findingIds.includes(c.findingId)).map((c) => ({ ...c }))
  }

  // 時間取寫入當下（鏡像 DB 的 created_at 預設值），不取 statusChangedAt（掃描時間）
  private recordFindingStatusEvent(findingId: string, from: string, to: string, by: string | null): void {
    this.findingStatusEvents.push({ id: randomUUID(), findingId, from, to, actor: by === 'system' ? null : by, createdAt: new Date().toISOString() })
  }

  async listIssueStatusEvents(issueId: string): Promise<StatusEvent[]> {
    return this.issueStatusEvents.filter((e) => e.issueId === issueId).map(({ issueId: _issueId, ...e }) => e)
  }

  async listSecurityFindingStatusEvents(findingIds: readonly string[]): Promise<Array<StatusEvent & { findingId: string }>> {
    if (findingIds.length === 0) return []
    return this.findingStatusEvents.filter((e) => findingIds.includes(e.findingId)).map((e) => ({ ...e }))
  }

  private toComment(c: StoredComment): StoredComment {
    return { id: c.id, author: c.author, body: c.body, kind: c.kind, createdAt: c.createdAt }
  }

  /** 測試輔助 */
  listAllSecurityFindings(): SecurityFindingRecord[] {
    return this.securityFindings.map((f) => ({ ...f }))
  }

  /** 測試輔助 */
  listSecurityScans(): StoredSecurityScan[] {
    return [...this.securityScans]
  }

  private copyJudgment(j: StoredAiJudgment): StoredAiJudgment {
    return { ...j, label: { ...j.label } }
  }

  private defensiveCopy(issue: StoredIssue): StoredIssue {
    return { ...issue, tags: [...issue.tags], ai: issue.ai === null ? null : { ...issue.ai },
      aiFix: issue.aiFix === null ? null : { ...issue.aiFix },
    }
  }

  private findIssueById(issueId: string): StoredIssue {
    for (const issue of this.issues.values()) {
      if (issue.id === issueId) return issue
    }
    throw new Error(`inconsistent store: dedup entry without issue ${issueId}`)
  }
}
