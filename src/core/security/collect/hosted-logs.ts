// 注意：本檔會被 Node 直接執行（type stripping），import 只能用相對路徑加 .ts 副檔名。
// 純函式：不做 I/O、不取現在時間。輸入為不可信資料，輸出不得含使用者識別、query string、路徑動態片段。
import type { HourCount } from '../types.ts'
import { IP_RE } from './logins.ts'

export interface HttpRecord { at: string; status: number; ip: string | null; path: string }
export interface RejectedSummary {
  total: number
  byStatus: { '401': number; '403': number; '429': number }
  topSources: Array<{ ip: string; count: number }>
  topRoutes: Array<{ route: string; count: number }>
}
export interface AuthAttemptsSummary { failed: number; topSources: Array<{ ip: string; count: number }> }

export const SOURCE_MIN_COUNT = 20
export const TOP_N = 10
const MAX_SEGMENTS = 6
const STATIC_SEGMENT_RE = /^[a-z][a-z-]{0,19}$/

/** 路徑去識別：丟 query／fragment，只保留看起來是固定名稱的片段，其餘（含其後所有片段）換成 :x。 */
export function maskRoute(path: string): string {
  if (!path.startsWith('/')) return '/'
  const bare = path.split(/[?#]/, 1)[0]
  const segments = bare.split('/').filter((s) => s !== '')
  let masked = false
  const out: string[] = []
  for (const seg of segments.slice(0, MAX_SEGMENTS)) {
    if (!masked && STATIC_SEGMENT_RE.test(seg)) {
      out.push(seg)
    } else {
      masked = true
      out.push(':x')
    }
  }
  return out.length === 0 ? '/' : `/${out.join('/')}`
}

export function hourlyCounts(ats: string[]): HourCount[] {
  const buckets = new Map<number, number>()
  for (const at of ats) {
    const t = Date.parse(at)
    if (Number.isNaN(t)) continue
    const hour = t - (((t % 3_600_000) + 3_600_000) % 3_600_000)
    buckets.set(hour, (buckets.get(hour) ?? 0) + 1)
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([hour, count]) => ({ hour: new Date(hour).toISOString(), count }))
}

// 次數由大到小；次數相同以字串升冪為次序鍵，輸出確定
function rank(m: Map<string, number>, minCount: number): Array<[string, number]> {
  return [...m.entries()]
    .filter(([, count]) => count >= minCount)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, TOP_N)
}

function bump(m: Map<string, number>, key: string): void {
  m.set(key, (m.get(key) ?? 0) + 1)
}

function topSources(sources: Map<string, number>): Array<{ ip: string; count: number }> {
  return rank(sources, SOURCE_MIN_COUNT).map(([ip, count]) => ({ ip, count }))
}

export function summarizeRejected(records: HttpRecord[]): RejectedSummary {
  const byStatus = { '401': 0, '403': 0, '429': 0 }
  const sources = new Map<string, number>()
  const routes = new Map<string, number>()
  let total = 0
  for (const r of records) {
    if (r.status !== 401 && r.status !== 403 && r.status !== 429) continue
    total += 1
    byStatus[String(r.status) as '401' | '403' | '429'] += 1
    if (r.ip !== null && IP_RE.test(r.ip)) bump(sources, r.ip)
    bump(routes, maskRoute(r.path))
  }
  return {
    total,
    byStatus,
    topSources: topSources(sources),
    topRoutes: rank(routes, 1).map(([route, count]) => ({ route, count })),
  }
}

// ---- 原始回應解析（輸入不可信：只取白名單欄位，不展開原始物件） ----

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v !== ''
}

function nonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

/** Railway httpLogs 單頁回應 → 紀錄（at 保留原始 timestamp 字串）；形狀不符或帶 errors 回 null */
export function parseRailwayHttpPage(raw: unknown): HttpRecord[] | null {
  if (!isRecord(raw) || 'errors' in raw) return null
  const data = raw.data
  if (!isRecord(data) || !Array.isArray(data.httpLogs)) return null
  const out: HttpRecord[] = []
  for (const row of data.httpLogs) {
    if (!isRecord(row)) continue
    const { timestamp, httpStatus, path, srcIp } = row
    if (!nonEmptyString(timestamp) || typeof httpStatus !== 'number' || !Number.isInteger(httpStatus)) continue
    if (typeof path !== 'string') continue
    out.push({ at: timestamp, status: httpStatus, ip: nonEmptyString(srcIp) ? srcIp : null, path })
  }
  return out
}

/** Railway deployments 回應 → 依 createdAt 由新到舊；形狀不符或帶 errors 回 null */
export function parseRailwayDeployments(raw: unknown): Array<{ id: string; createdAt: string }> | null {
  if (!isRecord(raw) || 'errors' in raw) return null
  const data = raw.data
  if (!isRecord(data) || !isRecord(data.deployments) || !Array.isArray(data.deployments.edges)) return null
  const out: Array<{ id: string; createdAt: string }> = []
  for (const edge of data.deployments.edges) {
    if (!isRecord(edge) || !isRecord(edge.node)) continue
    const { id, createdAt } = edge.node
    if (!nonEmptyString(id) || !nonEmptyString(createdAt)) continue
    out.push({ id, createdAt })
  }
  // 無法解析的時間值視為最舊（NaN 不可進比較器）
  const t = (iso: string): number => {
    const v = Date.parse(iso)
    return Number.isNaN(v) ? Number.NEGATIVE_INFINITY : v
  }
  return out.sort((a, b) => {
    const ta = t(a.createdAt)
    const tb = t(b.createdAt)
    return ta === tb ? 0 : tb > ta ? 1 : -1
  })
}

/** 視窗內要查的 deployment id：由新到舊取到第一個 createdAt <= windowStartIso 的為止（含該筆）。
 *  清單用完仍沒有任何一筆 createdAt <= windowStartIso 時回 null（無法確定涵蓋整個視窗）。 */
export function deploymentsInWindow(deps: Array<{ id: string; createdAt: string }>, windowStartIso: string): string[] | null {
  const start = Date.parse(windowStartIso)
  if (Number.isNaN(start)) return null
  const ids: string[] = []
  for (const d of deps) {
    const created = Date.parse(d.createdAt)
    if (Number.isNaN(created)) return null
    ids.push(d.id)
    if (created <= start) return ids
  }
  return null
}

// 與實測成功的 SQL 逐字相同（tests 以 fixture 釘住）
const AUTH_FAILURE_FILTER =
  "source = 'auth_logs' and log_attributes['msg'] = 'request completed' and toInt32OrZero(log_attributes['status']) between 400 and 499 and (JSONExtractString(event_message, 'path') in ('/verify', '/otp', '/recover', '/signup') or (JSONExtractString(event_message, 'path') = '/token' and JSONExtractString(event_message, 'grant_type') != 'refresh_token'))"

/** 三條固定的彙總 SQL；門檻與上限取自 SOURCE_MIN_COUNT、TOP_N */
export function supabaseAuthQueries(): { hourly: string; failed: string; topSources: string } {
  return {
    hourly: "select toStartOfHour(timestamp) as hour, count(*) as n from logs where source = 'auth_logs' group by hour order by hour",
    failed: `select count(*) as failed from logs where ${AUTH_FAILURE_FILTER}`,
    topSources: `select log_attributes['remote_addr'] as ip, count(*) as n from logs where ${AUTH_FAILURE_FILTER} group by ip having n >= ${SOURCE_MIN_COUNT} order by n desc, ip asc limit ${TOP_N}`,
  }
}

function supabaseRows(raw: unknown): Record<string, unknown>[] | null {
  if (!isRecord(raw) || 'error' in raw || !Array.isArray(raw.result)) return null
  return raw.result.filter(isRecord)
}

const HAS_TZ_RE = /(Z|[+-]\d{2}(:?\d{2})?)$/i

export function parseSupabaseHourly(raw: unknown): HourCount[] | null {
  const rows = supabaseRows(raw)
  if (rows === null || rows.length !== (raw as { result: unknown[] }).result.length) return null
  const out: HourCount[] = []
  for (const row of rows) {
    const { hour, n } = row
    if (typeof hour !== 'string' || !nonNegInt(n)) return null
    // Supabase 回的 hour 沒有時區，實為 UTC
    const t = Date.parse(HAS_TZ_RE.test(hour) ? hour : `${hour}Z`)
    if (Number.isNaN(t)) return null
    out.push({ hour: new Date(t).toISOString(), count: n })
  }
  return out
}

export function parseSupabaseFailed(raw: unknown): number | null {
  const rows = supabaseRows(raw)
  if (rows === null || rows.length !== 1) return null
  const failed = rows[0].failed
  return nonNegInt(failed) ? failed : null
}

export function parseSupabaseTopSources(raw: unknown): Array<{ ip: string; count: number }> | null {
  const rows = supabaseRows(raw)
  if (rows === null) return null
  const out: Array<{ ip: string; count: number }> = []
  for (const row of rows) {
    const { ip, n } = row
    if (typeof ip !== 'string' || !IP_RE.test(ip) || !nonNegInt(n) || n < SOURCE_MIN_COUNT) continue
    out.push({ ip, count: n })
  }
  return out.sort((a, b) => b.count - a.count || (a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0)).slice(0, TOP_N)
}
