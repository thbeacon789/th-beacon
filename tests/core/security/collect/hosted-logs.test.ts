import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  hourlyCounts,
  maskRoute,
  deploymentsInWindow,
  parseRailwayDeployments,
  parseRailwayHttpPage,
  parseSupabaseFailed,
  parseSupabaseHourly,
  parseSupabaseTopSources,
  supabaseAuthQueries,
  summarizeRejected,
  SOURCE_MIN_COUNT,
  TOP_N,
} from '@/core/security/collect/hosted-logs'
import type { HttpRecord } from '@/core/security/collect/hosted-logs'

const load = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8')) as any

const AT = '2026-12-08T01:00:00Z'
const http = (status: number, ip: string | null, path = '/x'): HttpRecord => ({ at: AT, status, ip, path })
const many = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i))

describe('maskRoute', () => {
  it('丟掉 query string 與 fragment', () => {
    expect(maskRoute('/devices/pair?code=123456#x')).toBe('/devices/pair')
  })
  it('含數字或大寫的片段換成 :x', () => {
    expect(maskRoute('/shared-lists/aB3xK9')).toBe('/shared-lists/:x')
    expect(maskRoute('/devices/pair-request/9f8e7d6c')).toBe('/devices/pair-request/:x')
  })
  it('超過 20 字的片段換成 :x（即使全小寫）', () => {
    expect(maskRoute('/shared-lists/abcdefghijklmnopqrstuvwxyz')).toBe('/shared-lists/:x')
  })
  it('第一個 :x 之後的片段一律換成 :x', () => {
    expect(maskRoute('/viewer/9f8e/secretword')).toBe('/viewer/:x/:x')
  })
  it('最多保留 6 段', () => {
    expect(maskRoute('/a/b/c/d/e/f/g/h')).toBe('/a/b/c/d/e/f')
  })
  it('百分比編碼與非 ASCII 片段換成 :x', () => {
    expect(maskRoute('/blog/%E4%B8%AD')).toBe('/blog/:x')
    expect(maskRoute('/blog/中文')).toBe('/blog/:x')
  })
  it('空字串與非路徑輸入回 /', () => {
    expect(maskRoute('')).toBe('/')
    expect(maskRoute('   ')).toBe('/')
    expect(maskRoute('https://example.com/a/b')).toBe('/')
    expect(maskRoute('/?q=1')).toBe('/')
  })
})

describe('hourlyCounts', () => {
  it('以 UTC 整點分桶並依時間排序，只列有紀錄的小時', () => {
    expect(hourlyCounts(['2026-12-08T03:59:59Z', '2026-12-08T03:00:00+00:00', '2026-12-08T01:10:00Z']))
      .toEqual([{ hour: '2026-12-08T01:00:00.000Z', count: 1 }, { hour: '2026-12-08T03:00:00.000Z', count: 2 }])
  })
  it('無法解析的時間略過', () => {
    expect(hourlyCounts(['nope'])).toEqual([])
  })
})

describe('summarizeRejected', () => {
  it('只計 401／403／429，其他狀態碼不計', () => {
    const r = summarizeRejected([http(401, null), http(401, null), http(403, null), http(429, null), http(200, null), http(500, null), http(404, null)])
    expect(r.total).toBe(4)
    expect(r.byStatus).toEqual({ '401': 2, '403': 1, '429': 1 })
  })
  it('來源未達 20 次不列入 topSources，達 20 次列入完整 IP', () => {
    expect(SOURCE_MIN_COUNT).toBe(20)
    const r = summarizeRejected([
      ...many(19, () => http(401, '203.0.113.1')),
      ...many(20, () => http(401, '203.0.113.2')),
    ])
    expect(r.total).toBe(39)
    expect(r.topSources).toEqual([{ ip: '203.0.113.2', count: 20 }])
  })
  it('ip 為 null 或格式異常仍計入 total，但不進 topSources', () => {
    const r = summarizeRejected([
      ...many(25, () => http(401, null)),
      ...many(25, () => http(401, 'not an ip!')),
    ])
    expect(r.total).toBe(50)
    expect(r.topSources).toEqual([])
  })
  it('topSources 與 topRoutes 各最多 10 筆，依次數由大到小', () => {
    expect(TOP_N).toBe(10)
    const records = many(12, (i) =>
      // 第 i 個來源／路由出現 20 + i 次
      many(20 + i, () => http(403, `10.0.0.${i}`, `/r${String.fromCharCode(97 + i)}`)),
    ).flat()
    const r = summarizeRejected(records)
    expect(r.topSources).toHaveLength(10)
    expect(r.topRoutes).toHaveLength(10)
    expect(r.topSources[0]).toEqual({ ip: '10.0.0.11', count: 31 })
    expect(r.topSources[9]).toEqual({ ip: '10.0.0.2', count: 22 })
    expect(r.topRoutes[0]).toEqual({ route: '/rl', count: 31 })
    const counts = r.topSources.map((s) => s.count)
    expect(counts).toEqual([...counts].sort((a, b) => b - a))
  })
  it('次數相同時依字串升冪排序，輸出確定', () => {
    const r = summarizeRejected([
      ...many(20, () => http(401, '9.9.9.9', '/zeta')),
      ...many(20, () => http(401, '10.0.0.1', '/alpha')),
      ...many(20, () => http(401, '2.2.2.2', '/mid')),
    ])
    expect(r.topSources.map((s) => s.ip)).toEqual(['10.0.0.1', '2.2.2.2', '9.9.9.9'])
    expect(r.topRoutes.map((s) => s.route)).toEqual(['/alpha', '/mid', '/zeta'])
  })
  it('topRoutes 沒有次數門檻', () => {
    const r = summarizeRejected([http(403, null, '/once')])
    expect(r.topRoutes).toEqual([{ route: '/once', count: 1 }])
  })
  it('topRoutes 的 route 經過 maskRoute', () => {
    const r = summarizeRejected([{ at: '2026-12-08T01:00:00Z', status: 401, ip: null, path: '/shared-lists/aB3xK9?t=1' }])
    expect(JSON.stringify(r)).not.toContain('aB3xK9')
    expect(r.topRoutes).toEqual([{ route: '/shared-lists/:x', count: 1 }])
  })
})

describe('parseRailwayHttpPage', () => {
  const railway = load('railway-http.json')
  const row = (o: Record<string, unknown> = {}) => ({ timestamp: '2026-12-09T06:00:00.123456789Z', requestId: 'r1', method: 'GET', path: '/a', host: 'h', httpStatus: 401, srcIp: '203.0.113.9', clientUa: 'UA', ...o })
  const page = (rows: unknown[]) => ({ data: { httpLogs: rows } })

  it('fixture 第一頁：筆數相符、第一筆逐欄對應，at 保留原始字串', () => {
    const raw = railway.pages[0].data.httpLogs
    const out = parseRailwayHttpPage(railway.pages[0])!
    expect(out).toHaveLength(raw.length)
    expect(out[0]).toEqual({ at: raw[0].timestamp, status: raw[0].httpStatus, ip: raw[0].srcIp, path: raw[0].path })
    expect(out[0].at).toBe('2026-12-09T06:00:48.715529922Z')
  })
  it('過濾查詢頁的每筆 status 都在 401／403／429', () => {
    const out = parseRailwayHttpPage(railway.pages[2])!
    expect(out.length).toBeGreaterThan(0)
    for (const r of out) expect([401, 403, 429]).toContain(r.status)
  })
  it('形狀不符或帶 errors 回 null', () => {
    expect(parseRailwayHttpPage(null)).toBeNull()
    expect(parseRailwayHttpPage('x')).toBeNull()
    expect(parseRailwayHttpPage({ errors: [{ message: 'e' }] })).toBeNull()
    expect(parseRailwayHttpPage({ data: {} })).toBeNull()
    expect(parseRailwayHttpPage({ data: { httpLogs: {} } })).toBeNull()
    expect(parseRailwayHttpPage({ data: { httpLogs: [] }, errors: [{}] })).toBeNull()
  })
  it('單筆缺欄位或型別不對略過，其餘照常', () => {
    const out = parseRailwayHttpPage(page([
      row(), null, 'x', row({ httpStatus: '401' }), row({ httpStatus: 401.5 }), row({ timestamp: '' }),
      row({ timestamp: 5 }), row({ path: undefined }), row({ path: 3 }), row({ path: '/ok', httpStatus: 429 }),
    ]))!
    expect(out.map((r) => r.path)).toEqual(['/a', '/ok'])
  })
  it('srcIp 為空字串、缺席或非字串 → ip null（保留該列）', () => {
    const out = parseRailwayHttpPage(page([row({ srcIp: '' }), row({ srcIp: undefined }), row({ srcIp: 7 })]))!
    expect(out.map((r) => r.ip)).toEqual([null, null, null])
  })
  it('輸出只有 at／status／ip／path 四個 key', () => {
    const out = parseRailwayHttpPage(page([row()]))!
    expect(Object.keys(out[0]).sort()).toEqual(['at', 'ip', 'path', 'status'])
    expect(JSON.stringify(out)).not.toMatch(/UA|r1|"h"/)
  })
})

describe('parseRailwayDeployments', () => {
  const fx = load('railway-deployments.json').response
  const edge = (id: unknown, createdAt: unknown) => ({ node: { id, status: 'SUCCESS', createdAt } })
  const wrap = (edges: unknown[]) => ({ data: { deployments: { edges } } })

  it('fixture：筆數與第一筆', () => {
    const out = parseRailwayDeployments(fx)!
    expect(out).toHaveLength(fx.data.deployments.edges.length)
    expect(out[0]).toEqual({ id: fx.data.deployments.edges[0].node.id, createdAt: fx.data.deployments.edges[0].node.createdAt })
    expect(Object.keys(out[0]).sort()).toEqual(['createdAt', 'id'])
  })
  it('順序打亂後仍由新到舊（以時間值比較）', () => {
    const out = parseRailwayDeployments(wrap([
      edge('a', '2026-12-08T01:00:00.000Z'), edge('c', '2026-12-08T03:00:00Z'), edge('b', '2026-12-08T02:00:00.500Z'),
    ]))!
    expect(out.map((d) => d.id)).toEqual(['c', 'b', 'a'])
  })
  it('id 或 createdAt 不是非空字串的節點略過', () => {
    const out = parseRailwayDeployments(wrap([edge('', 'x'), edge('a', ''), edge(1, 'x'), edge('b', 5), null, { node: null }, edge('ok', '2026-12-08T01:00:00Z')]))!
    expect(out.map((d) => d.id)).toEqual(['ok'])
  })
  it('errors 或形狀不符回 null', () => {
    expect(parseRailwayDeployments({ errors: [{}] })).toBeNull()
    expect(parseRailwayDeployments(null)).toBeNull()
    expect(parseRailwayDeployments({ data: { deployments: {} } })).toBeNull()
  })
})

describe('deploymentsInWindow', () => {
  const W = '2026-12-08T00:00:00.000Z'
  const d = (id: string, createdAt: string) => ({ id, createdAt })
  const base = [d('n1', '2026-12-08T05:00:00Z'), d('n2', '2026-12-08T02:00:00Z'), d('o1', '2026-12-07T20:00:00Z')]
  it('取到第一個 createdAt <= 視窗起點為止（含該筆）', () => {
    expect(deploymentsInWindow(base, W)).toEqual(['n1', 'n2', 'o1'])
    expect(deploymentsInWindow([...base, d('o2', '2026-12-01T00:00:00Z')], W)).toEqual(['n1', 'n2', 'o1'])
  })
  it('恰等於視窗起點算涵蓋（以時間值比較，非字串）', () => {
    expect(deploymentsInWindow([d('a', '2026-12-08T01:00:00Z'), d('b', '2026-12-08T00:00:00Z')], W)).toEqual(['a', 'b'])
    expect(deploymentsInWindow([d('a', '2026-12-08T08:00:00+08:00')], W)).toEqual(['a'])
  })
  it('全部都在視窗內、或空陣列 → null', () => {
    expect(deploymentsInWindow(base.slice(0, 2), W)).toBeNull()
    expect(deploymentsInWindow([], W)).toBeNull()
  })
  it('無法解析的時間 → null', () => {
    expect(deploymentsInWindow(base, 'nope')).toBeNull()
    expect(deploymentsInWindow([d('x', 'bad')], W)).toBeNull()
  })
})

describe('Supabase 解析', () => {
  const fx = load('supabase-auth.json')
  const err = load('supabase-auth-error.json').response

  it('supabaseAuthQueries 與 fixture 的 queries 逐字相同', () => {
    expect(supabaseAuthQueries()).toEqual(fx.queries)
  })
  it('parseSupabaseHourly：fixture 24 筆、第一筆補 UTC', () => {
    const out = parseSupabaseHourly(fx.responses.hourly)!
    expect(out).toHaveLength(24)
    expect(out[0]).toEqual({ hour: `${fx.responses.hourly.result[0].hour}.000Z`, count: fx.responses.hourly.result[0].n })
  })
  it('parseSupabaseHourly：已帶 Z 或位移也能處理；壞值回 null', () => {
    const mk = (hour: unknown, n: unknown = 1) => ({ result: [{ hour, n }] })
    expect(parseSupabaseHourly(mk('2026-12-08T05:00:00Z'))![0].hour).toBe('2026-12-08T05:00:00.000Z')
    expect(parseSupabaseHourly(mk('2026-12-08T13:00:00+08:00'))![0].hour).toBe('2026-12-08T05:00:00.000Z')
    expect(parseSupabaseHourly(mk('nope'))).toBeNull()
    expect(parseSupabaseHourly(mk(5))).toBeNull()
    expect(parseSupabaseHourly(mk('2026-12-08T05:00:00', -1))).toBeNull()
    expect(parseSupabaseHourly(mk('2026-12-08T05:00:00', 1.5))).toBeNull()
    expect(parseSupabaseHourly({ error: 'x' })).toBeNull()
    expect(parseSupabaseHourly({})).toBeNull()
  })
  it('parseSupabaseFailed', () => {
    expect(parseSupabaseFailed(fx.responses.failed)).toBe(0)
    expect(parseSupabaseFailed({ result: [{ failed: 7 }] })).toBe(7)
    expect(parseSupabaseFailed({ result: [] })).toBeNull()
    expect(parseSupabaseFailed({ error: 'x' })).toBeNull()
    expect(parseSupabaseFailed({ result: [{ failed: -1 }] })).toBeNull()
    expect(parseSupabaseFailed({ result: [{ failed: 1.5 }] })).toBeNull()
  })
  it('parseSupabaseTopSources', () => {
    expect(parseSupabaseTopSources(fx.responses.topSources)).toEqual([])
    const rows = [
      { ip: '203.0.113.1', n: 19 },
      { ip: 'not an ip!', n: 99 },
      ...Array.from({ length: 12 }, (_, i) => ({ ip: `10.0.0.${i}`, n: 40 - i })),
    ]
    const out = parseSupabaseTopSources({ result: rows })!
    expect(out).toHaveLength(10)
    expect(out[0]).toEqual({ ip: '10.0.0.0', count: 40 })
    expect(out.some((s) => s.ip === '203.0.113.1' || s.ip === 'not an ip!')).toBe(false)
    expect(parseSupabaseTopSources({ error: 'x' })).toBeNull()
  })
  it('error fixture 餵給三個解析函式都回 null', () => {
    expect(parseSupabaseHourly(err)).toBeNull()
    expect(parseSupabaseFailed(err)).toBeNull()
    expect(parseSupabaseTopSources(err)).toBeNull()
  })
})
