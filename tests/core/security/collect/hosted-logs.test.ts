import { describe, it, expect } from 'vitest'
import {
  hourlyCounts,
  maskRoute,
  summarizeAuthAttempts,
  summarizeRejected,
  SOURCE_MIN_COUNT,
  TOP_N,
} from '@/core/security/collect/hosted-logs'
import type { AuthRecord, HttpRecord } from '@/core/security/collect/hosted-logs'

const AT = '2026-12-08T01:00:00Z'
const http = (status: number, ip: string | null, path = '/x'): HttpRecord => ({ at: AT, status, ip, path })
const auth = (ip: string | null, failed: boolean): AuthRecord => ({ at: AT, ip, failed })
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

describe('summarizeAuthAttempts', () => {
  it('failed 只計 failed 為 true 的紀錄', () => {
    const s = summarizeAuthAttempts([auth('1.1.1.1', true), auth('1.1.1.1', false), auth(null, true), auth('bad ip', true)])
    expect(s.failed).toBe(3)
    expect(s.topSources).toEqual([])
  })
  it('來源門檻與上限同 summarizeRejected', () => {
    const s = summarizeAuthAttempts([
      ...many(19, () => auth('203.0.113.1', true)),
      ...many(20, () => auth('203.0.113.2', true)),
      ...many(30, () => auth('203.0.113.3', false)),
    ])
    expect(s.failed).toBe(39)
    expect(s.topSources).toEqual([{ ip: '203.0.113.2', count: 20 }])

    const wide = summarizeAuthAttempts(many(12, (i) => many(20, () => auth(`10.0.0.${i}`, true))).flat())
    expect(wide.topSources).toHaveLength(10)
  })
})
