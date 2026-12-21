const PUBLIC_PREFIXES = [
  '/login',
  '/auth/callback',
  '/api/ingest',
  '/api/poll',
  '/api/heartbeat',
  '/api/ai-usage',
  // CI 回報 AI 修復結果：HMAC 自行驗簽
  '/api/ai-fix',
  // 文件更新 PR 的審核請求：HMAC 自行驗簽
  '/api/docs-pr',
  // 資安掃描快照：HMAC 自行驗簽
  '/api/security-scan',
  // 週報（cron／預覽）：以 CRON_SECRET Bearer 自行驗證
  '/api/report/weekly',
  // Discord 按鈕回呼：以 Ed25519 簽章自行驗證
  '/api/discord/interactions',
]

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
}
