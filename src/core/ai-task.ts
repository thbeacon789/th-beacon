import type { AiUsageSource } from './types'

/**
 * 每種 AI 用量來源的任務類型與執行頻率（排程設定，不是該次的觸發方式）。
 * 以 Record 列舉：新增來源時漏列會在 typecheck 失敗。
 */
export const AI_TASK: Record<AiUsageSource, { label: string; frequency: string }> = {
  server_triage: { label: '伺服器判級', frequency: '收到錯誤時' },
  ci_diagnosis: { label: 'CI 診斷', frequency: 'E2E 失敗時' },
  ci_pr: { label: 'AI 修復 PR', frequency: 'E2E 失敗時' },
  ci_security: { label: '資安判讀', frequency: '每日' },
  ci_docs: { label: '更新文件', frequency: '每週' },
}
