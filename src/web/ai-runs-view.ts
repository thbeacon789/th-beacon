export const RUNS_PAGE_SIZE = 50

/** 依 ?page= 切頁；非正整數一律當第 1 頁，超出範圍夾到最後一頁，陣列取第一個值 */
export function paginateRuns<T>(
  rows: T[],
  rawPage: string | string[] | undefined,
): { rows: T[]; page: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(rows.length / RUNS_PAGE_SIZE))
  const raw = Array.isArray(rawPage) ? rawPage[0] : rawPage
  const n = raw !== undefined && /^[1-9]\d*$/.test(raw) ? Number(raw) : 1
  const page = Math.min(n, totalPages)
  const start = (page - 1) * RUNS_PAGE_SIZE
  return { rows: rows.slice(start, start + RUNS_PAGE_SIZE), page, totalPages }
}

/** 單次花費：null＝未定價；非零但小於 0.0001 以「<$0.0001」顯示，避免看起來像 0 */
export function formatRunCost(costUsd: number | null): string {
  if (costUsd === null) return '未定價'
  if (costUsd > 0 && costUsd < 0.0001) return '<$0.0001'
  return `$${costUsd.toFixed(4)}`
}
