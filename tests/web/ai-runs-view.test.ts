import { describe, it, expect } from 'vitest'
import { paginateRuns, formatRunCost, RUNS_PAGE_SIZE } from '@/web/ai-runs-view'

const rows = Array.from({ length: 120 }, (_, i) => i)

describe('paginateRuns', () => {
  it('每頁 50 列', () => expect(RUNS_PAGE_SIZE).toBe(50))
  it('undefined → 第 1 頁', () => {
    const p = paginateRuns(rows, undefined)
    expect(p.page).toBe(1)
    expect(p.rows).toHaveLength(50)
    expect(p.totalPages).toBe(3)
  })
  it("'3' → 最後一頁 20 列", () => {
    const p = paginateRuns(rows, '3')
    expect(p.page).toBe(3)
    expect(p.rows).toHaveLength(20)
    expect(p.rows[0]).toBe(100)
  })
  it.each(['abc', '0', '-1', '1.5'])("'%s' → 第 1 頁", (raw) => {
    expect(paginateRuns(rows, raw).page).toBe(1)
  })
  it("'99' → 夾到最後一頁", () => expect(paginateRuns(rows, '99').page).toBe(3))
  it("['2','3'] → 取第一個 → 第 2 頁", () => expect(paginateRuns(rows, ['2', '3']).page).toBe(2))
  it('空陣列 → page 1、totalPages 1', () => {
    expect(paginateRuns([], undefined)).toEqual({ rows: [], page: 1, totalPages: 1 })
  })
})

describe('formatRunCost', () => {
  it('格式', () => {
    expect(formatRunCost(0.95)).toBe('$0.9500')
    expect(formatRunCost(0)).toBe('$0.0000')
    expect(formatRunCost(0.00001)).toBe('<$0.0001')
    expect(formatRunCost(null)).toBe('未定價')
  })
})
