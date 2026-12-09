// 注意：本檔以 Node 直接執行（type stripping）。只用相對路徑加 .ts 副檔名與 Node 內建模組、全域 fetch。
// hosted 目標的 log 收集（I/O 層）：Railway HTTP log 與 Supabase auth log，就地算成摘要。
// 原始 log 不落地、不印出；錯誤只帶 HTTP 狀態碼或 e.name，不帶權杖、回應內容、IP、路徑。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HostedLogSource } from '../../../src/core/security/collect/assemble.ts'
import {
  hourlyCounts, parseRailwayDeployments, parseRailwayHttpPage, parseSupabaseFailed,
  parseSupabaseHourly, parseSupabaseTopSources, summarizeRejected, supabaseAuthQueries,
} from '../../../src/core/security/collect/hosted-logs.ts'
import type { AuthAttemptsSummary, HttpRecord, RejectedSummary } from '../../../src/core/security/collect/hosted-logs.ts'
import type { LogSourceVolume } from '../../../src/core/security/types.ts'

export interface HostedLogs {
  logVolume: LogSourceVolume[] // 每個傳入的來源恰好一筆，順序同傳入
  facts: { authAttempts?: AuthAttemptsSummary; rejected?: RejectedSummary; unavailableSources?: string[] }
}

export const MAX_PAGES = 200
export const RAILWAY_PAGE_SIZE = 5000
export const RAILWAY_DEPLOYMENTS_FIRST = 20

const RAILWAY_URL = 'https://backboard.railway.com/graphql/v2'
const SUPABASE_API = 'https://api.supabase.com/v1/projects'
const DEPLOYMENTS_QUERY =
  'query($i: DeploymentListInput!) { deployments(input: $i, first: 20) { edges { node { id status createdAt } } } }'
const HTTP_LOGS_QUERY =
  'query($d: String!, $a: String, $b: Int) { httpLogs(deploymentId: $d, anchorDate: $a, beforeLimit: $b) { timestamp httpStatus srcIp path } }'
const DAY_MS = 24 * 3_600_000

/** 來源讀不到的原因；message 只含固定字樣、HTTP 狀態碼或 e.name */
class SourceError extends Error {}

type Fetch = typeof fetch

/** 送出請求並回傳解析後的 JSON。網路錯誤、429、5xx 重試一次；其他非 200 不重試。 */
async function requestJson(fetchImpl: Fetch, url: string, init: RequestInit): Promise<unknown> {
  let reason = 'error'
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response
    try {
      res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(30_000) })
    } catch (e) {
      reason = e instanceof Error ? e.name : 'error'
      continue
    }
    if (res.status === 429 || res.status >= 500) {
      reason = `HTTP ${res.status}`
      await res.body?.cancel().catch(() => {})
      continue
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {})
      throw new SourceError(`HTTP ${res.status}`)
    }
    try {
      return await res.json()
    } catch (e) {
      throw new SourceError(e instanceof Error ? e.name : 'error')
    }
  }
  throw new SourceError(reason)
}

const bad = (): SourceError => new SourceError('回應格式不符')

async function readDry(dryDir: string, name: string): Promise<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(join(dryDir, `logs-${name}.json`), 'utf8'))
  } catch {
    throw new SourceError('乾跑檔讀不到')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw bad()
  return parsed as Record<string, unknown>
}

// ---- Railway ----

interface RailwayIo {
  now: Date
  deployments(): Promise<unknown>
  page(deploymentId: string, anchor: string): Promise<unknown>
}

async function railwayIo(
  s: Extract<HostedLogSource, { type: 'railway-http' }>, token: string | undefined, dryDir: string | undefined, now: Date, fetchImpl: Fetch,
): Promise<RailwayIo> {
  if (dryDir !== undefined) {
    const file = await readDry(dryDir, s.name)
    let at = now
    if (file.now !== undefined) {
      at = new Date(typeof file.now === 'string' ? file.now : NaN)
      if (Number.isNaN(at.getTime())) throw bad()
    }
    const pages = typeof file.pages === 'object' && file.pages !== null ? (file.pages as Record<string, unknown>) : {}
    const cursor = new Map<string, number>()
    return {
      now: at,
      deployments: async () => file.deployments,
      page: async (id) => {
        const list = Array.isArray(pages[id]) ? (pages[id] as unknown[]) : []
        const i = cursor.get(id) ?? 0
        cursor.set(id, i + 1)
        return i < list.length ? list[i] : { data: { httpLogs: [] } } // 取完視為沒有更多資料
      },
    }
  }
  if (!token) throw new SourceError('未設定權杖')
  const gql = (query: string, variables: unknown): Promise<unknown> =>
    requestJson(fetchImpl, RAILWAY_URL, {
      method: 'POST',
      headers: { 'Project-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
  return {
    now,
    deployments: () => gql(DEPLOYMENTS_QUERY, { i: { projectId: s.projectId, environmentId: s.environmentId, serviceId: s.serviceId } }),
    page: (d, a) => gql(HTTP_LOGS_QUERY, { d, a, b: RAILWAY_PAGE_SIZE }),
  }
}

async function collectRailway(
  s: Extract<HostedLogSource, { type: 'railway-http' }>, token: string | undefined, dryDir: string | undefined, now: Date, fetchImpl: Fetch,
): Promise<{ records: HttpRecord[] }> {
  const io = await railwayIo(s, token, dryDir, now, fetchImpl)
  const nowMs = io.now.getTime()
  const startMs = nowMs - DAY_MS
  const deps = parseRailwayDeployments(await io.deployments())
  if (deps === null) throw bad()

  // 由新到舊逐一查詢每個 deployment（不依賴 status），直到某個 deployment 讀到早於視窗起點的紀錄為止
  const records: HttpRecord[] = []
  let pages = 0
  let covered = false
  for (const dep of deps) {
    const id = dep.id
    let reachedAny = false
    let anchor = io.now.toISOString()
    let anchorCount = 0 // 上一頁中 at 等於錨點的筆數：下一頁尾端會重複出現這麼多筆
    for (;;) {
      if (pages >= MAX_PAGES) throw new SourceError('分頁超過上限')
      pages += 1
      const rows = parseRailwayHttpPage(await io.page(id, anchor))
      if (rows === null) throw bad()
      // 丟掉與上一頁重複的錨點列（同一 timestamp 可能有多筆，最多丟 anchorCount 筆）
      for (let k = 0; k < anchorCount && rows.length > 0 && rows[rows.length - 1].at === anchor; k++) rows.pop()
      if (rows.length === 0) break
      let oldest: HttpRecord | undefined
      let oldestMs = Infinity
      let reachedStart = false
      const kept: HttpRecord[] = []
      for (const r of rows) {
        const t = Date.parse(r.at)
        if (Number.isNaN(t)) continue // 無法解析的時間不計入、不當錨點
        if (t < oldestMs) { oldestMs = t; oldest = r }
        if (t < startMs) reachedStart = true
        else if (t <= nowMs) kept.push(r) // 晚於 now 的紀錄不計入
      }
      // 有列卻完全無法解析：無法判斷是否讀完，不可回部分筆數
      if (oldest === undefined) throw bad()
      records.push(...kept)
      if (reachedStart) { reachedAny = true; break }
      // 去重後仍停在錨點：同一 timestamp 的列多到一頁放不完，無法往前推進
      if (oldest.at === anchor) throw new SourceError('分頁無法推進')
      anchor = oldest.at
      anchorCount = rows.filter((r) => r.at === anchor).length
    }
    if (reachedAny) { covered = true; break }
  }
  // 清單用完仍沒有任何 deployment 涵蓋視窗起點（含清單為空）：不可回部分筆數
  if (!covered) throw new SourceError('deployment 清單無法涵蓋視窗')
  // 24 小時零請求本身就是異常（也擋住清單排序改變造成的靜默 0 筆）
  if (records.length === 0) throw new SourceError('視窗內沒有任何紀錄')
  return { records }
}

// ---- Supabase ----

async function collectSupabase(
  s: Extract<HostedLogSource, { type: 'supabase-auth' }>, token: string | undefined, dryDir: string | undefined, now: Date, fetchImpl: Fetch,
): Promise<{ hourly: NonNullable<LogSourceVolume['hourly']>; auth: AuthAttemptsSummary }> {
  const queries = supabaseAuthQueries()
  let raw: (k: 'hourly' | 'failed' | 'topSources') => Promise<unknown>
  if (dryDir !== undefined) {
    const file = await readDry(dryDir, s.name)
    raw = async (k) => file[k]
  } else {
    if (!token) throw new SourceError('未設定權杖')
    const fmt = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const end = fmt(now.getTime())
    const start = fmt(now.getTime() - DAY_MS)
    raw = (k) => {
      const qs = new URLSearchParams({ sql: queries[k], iso_timestamp_start: start, iso_timestamp_end: end })
      return requestJson(fetchImpl, `${SUPABASE_API}/${encodeURIComponent(s.projectRef)}/analytics/endpoints/logs?${qs}`, {
        method: 'GET', headers: { Authorization: `Bearer ${token}` },
      })
    }
  }
  const hourly = parseSupabaseHourly(await raw('hourly'))
  if (hourly === null) throw bad()
  const failed = parseSupabaseFailed(await raw('failed'))
  if (failed === null) throw bad()
  const topSources = parseSupabaseTopSources(await raw('topSources'))
  if (topSources === null) throw bad()
  return { hourly, auth: { failed, topSources } }
}

// ---- 入口 ----

export async function collectHostedLogs(
  sources: HostedLogSource[],
  env: { RAILWAY_LOG_TOKEN?: string; SUPABASE_LOG_TOKEN?: string },
  dryDir: string | undefined,
  now: Date,
  fetchImpl: typeof fetch = fetch,
): Promise<HostedLogs> {
  const logVolume: LogSourceVolume[] = []
  const facts: HostedLogs['facts'] = {}
  for (const s of sources) {
    try {
      if (s.type === 'railway-http') {
        const { records } = await collectRailway(s, env.RAILWAY_LOG_TOKEN, dryDir, now, fetchImpl)
        const hourly = hourlyCounts(records.map((r) => r.at))
        logVolume.push({ source: s.name, hourly })
        // 同種來源有多個時，facts 以第一個成功者為準（實務上每種只設一個）
        facts.rejected ??= summarizeRejected(records)
        console.log(`log 來源 ${s.name}：${records.length} 筆`)
      } else {
        const { hourly, auth } = await collectSupabase(s, env.SUPABASE_LOG_TOKEN, dryDir, now, fetchImpl)
        logVolume.push({ source: s.name, hourly })
        facts.authAttempts ??= auth
        console.log(`log 來源 ${s.name}：${hourly.reduce((n, h) => n + h.count, 0)} 筆`)
      }
    } catch (e) {
      // 只輸出固定字樣、HTTP 狀態碼或 e.name；非預期例外只帶 name
      const reason = e instanceof SourceError ? e.message : e instanceof Error ? e.name : 'error'
      logVolume.push({ source: s.name, error: true })
      console.log(`log 來源 ${s.name}：讀不到（${reason}）`)
    }
  }
  // 有設定但讀不到的來源：只在有時才放這個 key（沒設定的來源不會出現）
  const unavailable = logVolume.filter((v) => v.error === true).map((v) => v.source)
  if (unavailable.length > 0) facts.unavailableSources = unavailable
  return { logVolume, facts }
}
