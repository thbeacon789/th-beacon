// 狀態歷程（issue／資安發現每次狀態變更一列）的型別與顯示文字。純函式，無 I/O、無時鐘。

export interface StatusEvent {
  id: string
  from: string
  to: string
  /** null＝系統自動轉換；`discord:<id>`＝Discord 按鈕；其餘為 dashboard 登入者 email */
  actor: string | null
  createdAt: string
}

export type StatusSubject = 'issue' | 'finding'

const DISCORD_PREFIX = 'discord:'

// 系統轉換沒有操作者，改說明是哪一種自動轉換：兩種主體各只有「重開」與「解決」兩條自動路徑。
const SYSTEM_REASON: Record<StatusSubject, Record<string, string>> = {
  issue: { open: '錯誤復發', resolved: '自動恢復' },
  finding: { open: '掃描再次發現', resolved: '掃描未再出現' },
}

export function describeStatusActor(subject: StatusSubject, event: Pick<StatusEvent, 'actor' | 'to'>): string {
  const { actor, to } = event
  // security_findings.status_changed_by 以字串 'system' 表示系統
  if (actor === null || actor === 'system') {
    const reason = SYSTEM_REASON[subject][to]
    return reason === undefined ? '系統' : `系統（${reason}）`
  }
  if (actor.startsWith(DISCORD_PREFIX)) return `Discord 使用者 ${actor.slice(DISCORD_PREFIX.length)}`
  return actor
}
