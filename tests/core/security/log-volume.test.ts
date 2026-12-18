import { describe, it, expect } from 'vitest'
import { evaluateLogVolume } from '@/core/security/log-volume'
import type { LogSourceVolume } from '@/core/security/types'

const H = (h: number) => `2026-11-18T${String(h).padStart(2, '0')}:00:00.000Z`
function src(source: string, counts: number[], startHour = 0): LogSourceVolume {
  return { source, hourly: counts.map((count, i) => ({ hour: H(startHour + i), count })) }
}
const hist3 = (counts: number[]) => [0, 1, 2].map(() => [src('nginx', counts)])

describe('evaluateLogVolume', () => {
  it('hosted 沒有來源回 na', () => {
    for (const cur of [undefined, [] as LogSourceVolume[]]) {
      const r = evaluateLogVolume('hosted', cur, [])
      expect(r.check).toEqual({ status: 'na', summary: '' })
      expect(r.findings).toEqual([])
      expect(r.logVolume).toEqual([])
    }
  })
  it('hosted 帶來源時與 vm 走同一套評估：基準建立中', () => {
    const r = evaluateLogVolume('hosted', [src('web', [100])], [[src('web', [100])]])
    expect(r.check).toEqual({ status: 'unknown', summary: '基準建立中' })
  })
  it('hosted 帶來源時與 vm 走同一套評估：暴增為 bad', () => {
    const hist = [0, 1, 2].map(() => [src('web', [100, 100])])
    const cur = [src('web', [100, 3000])]
    const h = evaluateLogVolume('hosted', cur, hist)
    const v = evaluateLogVolume('vm', cur, hist)
    expect(h.check.status).toBe('bad')
    expect(h).toEqual(v)
  })
  it('hosted 來源一行一事件，最低多出筆數為 500：小服務的中等暴增也會被標記', () => {
    // 基準 20、當下 600：超過 5 倍且多 580 筆；vm 門檻 2000 下不算異常
    const hist = [0, 1, 2].map(() => [src('api-http', [20])])
    const cur = [src('api-http', [600])]
    expect(evaluateLogVolume('hosted', cur, hist).check).toEqual({ status: 'bad', summary: '暴增 30 倍' })
    expect(evaluateLogVolume('vm', cur, hist).check).toEqual({ status: 'ok', summary: '正常' })
  })
  it('hosted 超過 5 倍但未多 500 筆不算異常', () => {
    const hist = [0, 1, 2].map(() => [src('api-http', [20])])
    expect(evaluateLogVolume('hosted', [src('api-http', [519])], hist).check.status).toBe('ok')
    expect(evaluateLogVolume('hosted', [src('api-http', [520])], hist).check.status).toBe('bad')
  })
  it('hosted 每日晚間尖峰（基準約 5000）不算異常', () => {
    const hist = [0, 1, 2].map(() => [src('api-http', [300, 300, 5200, 6400, 5800])])
    const r = evaluateLogVolume('hosted', [src('api-http', [300, 300, 5600, 6600, 6000])], hist)
    expect(r.check).toEqual({ status: 'ok', summary: '正常' })
  })
  it('current 為 undefined 或空陣列回 na', () => {
    expect(evaluateLogVolume('vm', undefined, []).check.status).toBe('na')
    expect(evaluateLogVolume('vm', [], []).logVolume).toEqual([])
  })
  it('歷史少於 3 筆回 unknown「基準建立中」', () => {
    const r = evaluateLogVolume('vm', [src('nginx', [100])], [[src('nginx', [100])], [src('nginx', [100])]])
    expect(r.check).toEqual({ status: 'unknown', summary: '基準建立中' })
    expect(r.evaluatedSources).toEqual([])
  })
  it('基準足夠的來源列入 evaluatedSources，error 與基準不足者不列', () => {
    const r = evaluateLogVolume('vm', [src('a', [100]), src('b', [100]), { source: 'c', error: true }], [
      [src('a', [100]), src('b', [100])], [src('a', [100])], [src('a', [100])],
    ])
    expect(r.evaluatedSources).toEqual(['a'])
  })
  it('超過 5 倍且多 2000 行以上判為 bad', () => {
    const r = evaluateLogVolume('vm', [src('nginx', [100, 2500, 100])], hist3([100, 100, 100]))
    expect(r.check).toEqual({ status: 'bad', summary: '暴增 25 倍' })
    expect(r.logVolume[0].anomalousHours).toEqual([H(1)])
    expect(r.findings).toEqual([{
      check: 'logVolume', key: 'nginx', severity: 'high',
      title: 'nginx 在 01:00–02:00 UTC 的 log 量為平日尖峰的 25 倍',
      recommendation: '檢查該時段的存取紀錄與來源 IP，確認是攻擊、爬蟲或程式異常',
    }])
  })
  it('異常時段取最早到最晚異常小時的下一個整點', () => {
    const r = evaluateLogVolume('vm', [src('nginx', [100, 2500, 100, 3000])], hist3([100, 100, 100, 100]))
    expect(r.findings[0].title).toContain('01:00–04:00 UTC')
    expect(r.check.summary).toBe('暴增 30 倍')
  })
  it('超過 5 倍但未多 2000 行不算異常', () => {
    const r = evaluateLogVolume('vm', [src('nginx', [1900])], hist3([100]))
    expect(r.check).toEqual({ status: 'ok', summary: '正常' })
    expect(r.findings).toEqual([])
  })
  it('多 2000 行但未達 5 倍不算異常', () => {
    expect(evaluateLogVolume('vm', [src('nginx', [3100])], hist3([1000])).check.status).toBe('ok')
  })
  it('恰為 5 倍不算異常（需嚴格大於）', () => {
    expect(evaluateLogVolume('vm', [src('nginx', [2500])], hist3([500])).check.status).toBe('ok')
  })
  it('歷史中標 error 的來源不計入基準筆數', () => {
    const history = [[src('nginx', [100])], [src('nginx', [100])], [{ source: 'nginx', error: true as const }]]
    const r = evaluateLogVolume('vm', [src('nginx', [100])], history)
    expect(r.check).toEqual({ status: 'unknown', summary: '基準建立中' })
  })
  it('current 來源標 error 回 unknown「來源讀不到」', () => {
    const r = evaluateLogVolume('vm', [{ source: 'nginx', error: true }], hist3([100]))
    expect(r.check).toEqual({ status: 'unknown', summary: '來源讀不到' })
    expect(r.logVolume[0].anomalousHours).toBeUndefined()
  })
  it('其他來源有異常時仍為 bad', () => {
    const history = [0, 1, 2].map(() => [src('nginx', [100]), src('app', [100])])
    const r = evaluateLogVolume('vm', [{ source: 'nginx', error: true }, src('app', [2500])], history)
    expect(r.check.status).toBe('bad')
    expect(r.findings).toHaveLength(1)
  })
  it('基準取每次掃描最高小時的中位數：平日尖峰不因離峰時段多而被當成暴增', () => {
    // 每筆歷史離峰 10、尖峰 1000 → 基準 1000；3000 未達 5 倍
    const r = evaluateLogVolume('vm', [src('nginx', [10, 10, 3000])], hist3([10, 10, 10, 1000]))
    expect(r.check).toEqual({ status: 'ok', summary: '正常' })
  })
  it('歷史中單次暴增不會墊高基準', () => {
    const history = [[src('nginx', [100])], [src('nginx', [100])], [src('nginx', [9000])]]
    const r = evaluateLogVolume('vm', [src('nginx', [2500])], history)
    expect(r.check).toEqual({ status: 'bad', summary: '暴增 25 倍' })
  })
  it('基準為偶數個數取中間兩數平均', () => {
    // 四筆歷史的尖峰 100,100,300,300 → 中位數 200；2400 > 1000 且多 2200
    const history = [[src('nginx', [100])], [src('nginx', [50, 100])], [src('nginx', [300])], [src('nginx', [300, 20])]]
    const r = evaluateLogVolume('vm', [src('nginx', [2400])], history)
    expect(r.check).toEqual({ status: 'bad', summary: '暴增 12 倍' })
  })
  it('少量多行錯誤（13 次、每次 61 行）不算暴增', () => {
    const r = evaluateLogVolume('vm', [src('api', [9, 802, 9])], [0, 1, 2].map(() => [src('api', [3, 61, 198])]))
    expect(r.check).toEqual({ status: 'ok', summary: '正常' })
  })
  it('歷史來源沒有任何小時資料時不列入尖峰，仍算一次掃描', () => {
    const history = [[src('nginx', [100])], [src('nginx', [100])], [src('nginx', [])]]
    const r = evaluateLogVolume('vm', [src('nginx', [2500])], history)
    expect(r.check).toEqual({ status: 'bad', summary: '暴增 25 倍' })
  })
  it('基準為 0 時 summary 寫「暴增」', () => {
    const r = evaluateLogVolume('vm', [src('nginx', [2000])], hist3([0]))
    expect(r.check).toEqual({ status: 'bad', summary: '暴增' })
  })
  it('基準為 0 的異常：title 為「暴增（平常幾乎為 0）」；與非 0 基準並存時 summary 仍為「暴增」', () => {
    const history = [0, 1, 2].map(() => [src('quiet', [0]), src('busy', [100])])
    const r = evaluateLogVolume('vm', [src('quiet', [2000]), src('busy', [2500])], history)
    expect(r.check).toEqual({ status: 'bad', summary: '暴增' })
    expect(r.findings.map((f) => f.title)).toEqual([
      'quiet 在 00:00–01:00 UTC 的 log 量暴增（平常幾乎為 0）',
      'busy 在 00:00–01:00 UTC 的 log 量為平日尖峰的 25 倍',
    ])
  })
  it('歷史快照內 hour 重複時取最後一筆', () => {
    const dup: LogSourceVolume = { source: 'nginx', hourly: [{ hour: H(0), count: 10 }, { hour: H(0), count: 100 }] }
    const r = evaluateLogVolume('vm', [src('nginx', [2500])], [0, 1, 2].map(() => [dup]))
    expect(r.check).toEqual({ status: 'bad', summary: '暴增 25 倍' })
  })
  it('重複的 hour 取最後一筆', () => {
    const cur: LogSourceVolume = { source: 'nginx', hourly: [{ hour: H(1), count: 9000 }, { hour: H(1), count: 100 }] }
    const r = evaluateLogVolume('vm', [cur], hist3([100]))
    expect(r.check.status).toBe('ok')
  })
  it('某來源基準不足但另一來源足夠時為 unknown', () => {
    const history = [0, 1, 2].map(() => [src('nginx', [100])])
    const r = evaluateLogVolume('vm', [src('nginx', [100]), src('newsrc', [100])], history)
    expect(r.check).toEqual({ status: 'unknown', summary: '基準建立中' })
  })
})
