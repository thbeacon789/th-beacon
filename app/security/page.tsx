import { requireUser } from '@/web/supabase-server'
import { createServerStore } from '@/store/server'
import Link from 'next/link'
import { getSecurityView, getSecurityFindings, type FindingListItem } from '@/web/security-queries'
import { isUuid } from '@/web/queries'
import { LogSparkline } from '@/web/security-sparkline'
import { formatDateTime } from '@/web/format'
import { CHECK_LABEL, CHECK_ORDER, depFixedLabel, type OverallStatus } from '@/core/security/view'
import type { FindingSeverity } from '@/core/security/types'
import { MANUAL_TRANSITIONS, type SecurityFindingStatus } from '@/core/security/findings'
import { BASELINE_WINDOW_DAYS } from '@/core/security/constants'
import { FindingActions } from './finding-actions'
import { CommentThread } from '@/web/comment-thread'
import { CommentForm } from '@/web/comment-form'
import { addFindingCommentAction } from './actions'
import type { StoredComment } from '@/core/comments'
import { StatusHistory } from '@/web/status-history'
import { describeStatusActor, type StatusEvent } from '@/core/status-history'

export const dynamic = 'force-dynamic'

const SEVERITY_LABEL: Record<FindingSeverity, string> = { high: '高', medium: '中', low: '低' }
const OVERALL_LABEL: Record<OverallStatus, string> = { bad: '需處理', warn: '留意', ok: '正常', unknown: '未知' }

const TABS: readonly SecurityFindingStatus[] = ['open', 'resolved', 'ignored']
const TAB_LABEL: Record<SecurityFindingStatus, string> = { open: 'Open', resolved: 'Resolved', ignored: 'Ignored' }
const EMPTY_TEXT: Record<SecurityFindingStatus, string> = {
  open: '沒有待處理的資安發現',
  resolved: '尚無已解決紀錄',
  ignored: '沒有已忽略的項目',
}
const DAY_MS = 86_400_000

/** 狀態與服務兩組分頁互相保留對方的選擇 */
function securityHref(tab: SecurityFindingStatus, serviceId: string | null): string {
  const params = new URLSearchParams()
  if (tab !== 'open') params.set('tab', tab)
  if (serviceId !== null) params.set('service', serviceId)
  const query = params.toString()
  return query === '' ? '/security' : `/security?${query}`
}

/** 預設折疊的等級；「高」預設全部展開 */
const COLLAPSED_SEVERITIES: readonly FindingSeverity[] = ['medium', 'low']

function SeverityHead({ severity, count }: { severity: FindingSeverity; count: number }) {
  return (
    <>
      <span className={`badge security-sev-${severity}`}>{SEVERITY_LABEL[severity]}</span>
      <span>{count} 項</span>
    </>
  )
}

function FindingItem({ finding: f, comments, statusEvents, scanStale, outOfWindow }: {
  finding: FindingListItem
  comments: readonly StoredComment[]
  statusEvents: readonly StatusEvent[]
  scanStale: boolean
  outOfWindow: boolean
}) {
  return (
    <li className="security-todo">
      <div className="security-todo-body">
        <p className="security-todo-title">{f.title}</p>
        {f.recommendation !== '' && <div className="security-todo-rec">{f.recommendation}</div>}
        <div className="security-todo-meta">
          <span className="security-todo-service">{f.serviceName}</span>
          <span className="security-todo-check">{CHECK_LABEL[f.check]}</span>
          首次 {formatDateTime(f.firstSeenAt)} · 最後 {formatDateTime(f.lastSeenAt)}
          {f.reopenCount > 0 && ` · 復發 ${f.reopenCount} 次`}
          {f.keyFallback && <span className="security-stale">未分類</span>}
          {scanStale && <span className="security-stale">掃描停擺，狀態可能過期</span>}
          {outOfWindow && <span className="security-stale">已不在變動比對窗內</span>}
        </div>
        {/* 取發現本身的欄位而非歷程：歷程功能上線前就關閉／忽略的項目也看得到是誰按的 */}
        {f.status !== 'open' && (
          <div className="security-todo-meta">
            {TAB_LABEL[f.status]}：{describeStatusActor('finding', { actor: f.statusChangedBy, to: f.status })} ·{' '}
            {formatDateTime(f.statusChangedAt)}
          </div>
        )}
      </div>
      <FindingActions id={f.id} status={f.status} transitions={MANUAL_TRANSITIONS[f.status]} />
      <details className="security-comments">
        <summary>留言 ({comments.length})</summary>
        <CommentThread comments={comments} />
        <CommentForm action={addFindingCommentAction.bind(null, f.id)} />
      </details>
      <details className="security-comments">
        <summary>狀態歷程 ({statusEvents.length})</summary>
        <StatusHistory subject="finding" events={statusEvents} labels={TAB_LABEL} />
      </details>
    </li>
  )
}

export default async function SecurityPage({ searchParams }: { searchParams: Promise<{ tab?: string | string[]; service?: string | string[] }> }) {
  const { tab: rawTab, service: rawService } = await searchParams
  const tab: SecurityFindingStatus = TABS.find((t) => t === rawTab) ?? 'open'
  // 不受信輸入：格式不對就當作未篩選
  const serviceId = typeof rawService === 'string' && isUuid(rawService) ? rawService : null
  const now = new Date()
  const client = createServerStore().rawClient()
  const [, view, findings] = await Promise.all([
    requireUser(),
    getSecurityView(client, now),
    getSecurityFindings(client, tab, serviceId),
  ])
  const findingIds = findings.items.map((f) => f.id)
  const [commentRows, statusEventRows] = await Promise.all([
    createServerStore().listSecurityFindingComments(findingIds),
    createServerStore().listSecurityFindingStatusEvents(findingIds),
  ])
  const statusEventsByFinding = new Map<string, StatusEvent[]>()
  for (const { findingId, ...e } of statusEventRows) {
    const list = statusEventsByFinding.get(findingId) ?? []
    list.push(e)
    statusEventsByFinding.set(findingId, list)
  }
  const commentsByFinding = new Map<string, StoredComment[]>()
  for (const { findingId, ...c } of commentRows) {
    const list = commentsByFinding.get(findingId) ?? []
    list.push(c)
    commentsByFinding.set(findingId, list)
  }
  const staleServices = new Set(view.staleServices.map((x) => x.serviceName))
  const windowStart = now.getTime() - BASELINE_WINDOW_DAYS * DAY_MS
  // 有掃描資料或此分頁有發現的服務才出分頁；選中的一定保留，換狀態時才不會消失
  const scanned = new Set(view.rows.map((row) => row.serviceId))
  const serviceTabs = findings.services.filter((x) => scanned.has(x.id) || x.count > 0 || x.id === serviceId)
  const serviceTotal = findings.services.reduce((sum, x) => sum + x.count, 0)
  const high = findings.items.filter((f) => f.severity === 'high')
  const renderFinding = (f: FindingListItem) => (
    <FindingItem
      key={f.id}
      finding={f}
      comments={commentsByFinding.get(f.id) ?? []}
      statusEvents={statusEventsByFinding.get(f.id) ?? []}
      scanStale={f.status === 'open' && staleServices.has(f.serviceName)}
      outOfWindow={f.status === 'open' && f.check === 'changes' && Date.parse(f.lastSeenAt) < windowStart}
    />
  )

  return (
    <main>
      <div className="page-head">
        <h1>Security</h1>
        <p className="hint">共 {view.rows.length} 項服務｜每日 06:00 掃描</p>
      </div>

      {view.staleServices.length > 0 && (
        <div className="security-todos" role="alert">
          <ul>
            {view.staleServices.map((x) => (
              <li key={x.serviceName} className="security-alert">
                <span className="badge security-sev-high">高</span>
                <div className="security-todo-body">
                  <div>
                    <span className="security-todo-service">{x.serviceName}</span>
                    <span>資安掃描已停擺 {x.hours} 小時</span>
                  </div>
                  <div className="security-todo-rec">檢查 GitHub Actions 的 security-scan workflow</div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {view.rows.length === 0 ? (
        <p className="hint">尚無掃描資料。資料由每日排程的 security-scan workflow 推送。</p>
      ) : (
        <section className="panel" aria-labelledby="security-matrix-title">
          <div className="panel-head">
            <h2 id="security-matrix-title">各服務檢查結果</h2>
          </div>
          <div className="table-wrap">
            <table className="security-matrix">
              <thead>
                <tr>
                  <th scope="col">服務</th>
                  <th scope="col">整體</th>
                  {CHECK_ORDER.map((k) => (
                    <th key={k} scope="col">{CHECK_LABEL[k]}</th>
                  ))}
                  <th scope="col">上次掃描</th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map((row) => (
                  <tr key={row.serviceId}>
                    <th scope="row">
                      {row.serviceName}
                      {row.stale && <span className="security-stale">資料過期</span>}
                    </th>
                    <td>
                      <span className="security-cell">
                        <span className={`security-dot security-dot-${row.overall}`} aria-hidden />
                        <span className="security-cell-text">{OVERALL_LABEL[row.overall]}</span>
                      </span>
                    </td>
                    {CHECK_ORDER.map((k) => {
                      const c = row.checks[k]
                      const text = c.status === 'na' ? '不適用' : c.status === 'unknown' && c.summary === '' ? '未知' : c.summary
                      // 過期列的結果不可再顯示成綠燈：一律用 unknown 的灰，文字保留但降低對比
                      const dot = row.stale ? 'unknown' : c.status
                      return (
                        <td key={k}>
                          <span className={row.stale ? 'security-cell is-stale' : 'security-cell'}>
                            <span className={`security-dot security-dot-${dot}`} aria-hidden />
                            {k === 'logVolume' && <LogSparkline sources={row.logVolume} />}
                            <span className="security-cell-text">{text}</span>
                          </span>
                        </td>
                      )
                    })}
                    <td className="cell-time">
                      {formatDateTime(row.scannedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="security-todos" aria-labelledby="security-todos-title">
        <h2 id="security-todos-title">資安發現</h2>
        <nav className="security-service-tabs" aria-label="依服務切換">
          {[{ id: null, name: '全部', count: serviceTotal }, ...serviceTabs].map((x) => (
            <Link
              key={x.id ?? 'all'}
              href={securityHref(tab, x.id)}
              scroll={false}
              aria-current={x.id === serviceId ? 'page' : undefined}
            >
              {x.name} <span className="security-service-count">{x.count}</span>
            </Link>
          ))}
        </nav>
        <nav className="security-tabs" aria-label="資安發現狀態">
          {TABS.map((t) => (
            <Link
              key={t}
              href={securityHref(t, serviceId)}
              scroll={false}
              className={t === tab ? 'security-tab is-active' : 'security-tab'}
              aria-current={t === tab ? 'page' : undefined}
            >
              {TAB_LABEL[t]} ({findings.counts[t]})
            </Link>
          ))}
        </nav>
        {findings.items.length === 0 ? (
          <p className="hint">{EMPTY_TEXT[tab]}</p>
        ) : (
          // key：切換分頁時重掛，展開狀態不帶到另一個分頁
          <div key={`${tab}:${serviceId ?? 'all'}`} className="security-groups">
            {/* open 只是初始值：prop 不變，Realtime 重繪不會蓋掉使用者手動的折疊 */}
            <details open className="security-group security-group-high">
              <summary className="security-group-head">
                <SeverityHead severity="high" count={high.length} />
              </summary>
              {high.length === 0 ? (
                <p className="hint">沒有高等級項目</p>
              ) : (
                <ul>{high.map(renderFinding)}</ul>
              )}
            </details>
            {COLLAPSED_SEVERITIES.map((severity) => {
              const items = findings.items.filter((f) => f.severity === severity)
              return items.length === 0 ? null : (
                <details key={severity} className="security-group">
                  <summary className="security-group-head">
                    <SeverityHead severity={severity} count={items.length} />
                  </summary>
                  <ul>{items.map(renderFinding)}</ul>
                </details>
              )
            })}
          </div>
        )}
      </section>

      {/* 舊快照（本功能上線前）沒有套件掃描明細：明說，避免讀成「沒有漏洞」（spec §5.9） */}
      {view.rows.filter((r) => r.kind === 'vm' && r.deps === null).map((row) => (
        <p key={row.serviceId} className="hint">{row.serviceName}：此快照無套件掃描</p>
      ))}

      {view.rows.filter((r) => r.deps !== null && r.deps.length > 0).map((row) => (
        <details key={row.serviceId} className="security-group security-deps">
          <summary className="security-group-head">
            <span>{row.serviceName} 映像檔套件漏洞（比對 OSV.dev 漏洞資料庫）</span>
          </summary>
          {row.deps!.map((d) => (
            <div key={`${d.image}-${d.containers.join(',')}`} className="security-deps-image">
              <div className="security-todo-meta">
                <span className="security-todo-service">{d.image}</span>
                容器：{d.containers.join('、')}
              </div>
              {d.error !== undefined ? (
                <p className="hint">掃描失敗：{d.error}</p>
              ) : (
                <>
                  {d.counts && (
                    <p className="hint">
                      嚴重 {d.counts.critical}｜高 {d.counts.high}｜中 {d.counts.moderate}｜低 {d.counts.low}｜未分級 {d.counts.unscored}
                    </p>
                  )}
                  {d.packages && d.packages.length > 0 && (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">套件</th>
                            <th scope="col">版本</th>
                            <th scope="col">生態系</th>
                            <th scope="col">嚴重度</th>
                            <th scope="col">修正版本</th>
                            <th scope="col">編號</th>
                          </tr>
                        </thead>
                        <tbody>
                          {d.packages.map((pkg) => (
                            <tr key={`${pkg.ecosystem}-${pkg.name}-${pkg.version}`}>
                              <th scope="row">{pkg.name}</th>
                              <td>{pkg.version}</td>
                              <td>{pkg.ecosystem}</td>
                              <td>{pkg.severity}</td>
                              <td>{depFixedLabel(pkg)}</td>
                              <td>{pkg.ids.join('、')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
        </details>
      ))}
    </main>
  )
}
