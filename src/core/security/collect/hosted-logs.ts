// 注意：本檔會被 Node 直接執行（type stripping），import 只能用相對路徑加 .ts 副檔名。
// 純函式：不做 I/O、不取現在時間。輸入為不可信資料，輸出不得含使用者識別、query string、路徑動態片段。
import type { HourCount } from '../types.ts'
import { IP_RE } from './logins.ts'

export interface HttpRecord { at: string; status: number; ip: string | null; path: string }
export interface AuthRecord { at: string; ip: string | null; failed: boolean }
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

export function summarizeAuthAttempts(records: AuthRecord[]): AuthAttemptsSummary {
  const sources = new Map<string, number>()
  let failed = 0
  for (const r of records) {
    if (!r.failed) continue
    failed += 1
    if (r.ip !== null && IP_RE.test(r.ip)) bump(sources, r.ip)
  }
  return { failed, topSources: topSources(sources) }
}
