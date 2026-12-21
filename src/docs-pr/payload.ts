import { isSafePrUrl } from '@/core/ai-fix'

export interface DocsPrReport {
  prUrl: string
  runUrl: string | null
}

// 這則訊息會 tag 負責人，連結只放行 GitHub Actions 的 run 頁面（共用的 isSafeRunUrl 允許任意網域，在此不夠嚴）
const ACTIONS_RUN_URL = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/actions\/runs\/\d+$/

type ParseResult = { ok: true; value: DocsPrReport } | { ok: false; errors: string[] }

/** 文件更新 PR 的審核請求。刻意不收任何自由文字（agent 產生的內容不可進 Discord）。 */
export function parseDocsPrPayload(input: unknown): ParseResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, errors: ['payload 必須是 JSON 物件'] }
  }
  const obj = input as Record<string, unknown>
  if (!isSafePrUrl(obj.prUrl)) {
    return { ok: false, errors: ['prUrl 必須是 https://github.com/<owner>/<repo>/pull/<number>'] }
  }
  // runUrl 不符時只丟棄該欄位，不擋整包回報（同 heartbeat／ai-fix）
  const runUrl = typeof obj.runUrl === 'string' && ACTIONS_RUN_URL.test(obj.runUrl) ? obj.runUrl : null
  return { ok: true, value: { prUrl: obj.prUrl, runUrl } }
}
