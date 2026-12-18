import { formatDateTime } from '@/web/format'
import { describeStatusActor, type StatusEvent, type StatusSubject } from '@/core/status-history'

/** 狀態歷程時間軸（issue／資安發現共用）：每次變更一列——從什麼到什麼、誰、何時。 */
export function StatusHistory({ subject, events, labels }: {
  subject: StatusSubject
  events: readonly StatusEvent[]
  /** 狀態的顯示文字；沒列到的直接顯示原值 */
  labels?: Readonly<Record<string, string>>
}) {
  if (events.length === 0) {
    return <p className="hint">尚無狀態變更紀錄（歷程功能上線前的變更不在此列）</p>
  }
  const label = (status: string) => labels?.[status] ?? status
  return (
    <ol className="status-history">
      {events.map((e) => (
        <li key={e.id} className="status-history-item">
          <span className="status-history-change">
            {label(e.from)} <span aria-hidden="true">→</span>
            <span className="sr-only">變更為</span> <strong>{label(e.to)}</strong>
          </span>
          <span className="status-history-actor">{describeStatusActor(subject, e)}</span>
          <time className="hint" dateTime={e.createdAt}>{formatDateTime(e.createdAt)}</time>
        </li>
      ))}
    </ol>
  )
}
