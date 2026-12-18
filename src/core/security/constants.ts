// 資安監控的數值常數（集中於此，不在他處寫死）
export const LOG_SPIKE_RATIO = 5
// 暴增除了倍數，還要比基準多出至少這麼多筆；依掃描種類分開，因為兩者的「一筆」意義不同。
// vm：計的是 log 行數而非事件數，一次帶 stack trace 的錯誤可印數十行，門檻過低會讓十幾次錯誤就被判成暴增。
// hosted：來源（Railway HTTP log、Supabase auth log）一筆就是一個請求或事件，沒有多行放大；
// 沿用 2000 會讓平常每小時幾十筆的小服務要暴增上百倍才被標記。
export const LOG_SPIKE_MIN_EXCESS = { vm: 2000, hosted: 500 } as const
export const LOG_BASELINE_MIN_SCANS = 3
export const BASELINE_WINDOW_DAYS = 7
// 憑證門檻刻意低於自動續期的時間點（Let's Encrypt 90 天憑證約在剩 30 天時續期）：
// 只有續期逾期才報，避免每個網域每 90 天固定誤報一次。改用手動更新的長效憑證時需另設門檻。
export const CERT_WARN_DAYS = 14
export const CERT_BAD_DAYS = 7
export const STALE_AFTER_HOURS = 30
export const RETENTION_DAYS = 90
export const MAX_SCAN_AGE_HOURS = 2
export const MAX_FINDINGS = 30
// LLM 判讀（ports／updates／logins）發現筆數上限，judge prompt 引用此值
export const JUDGE_MAX_FINDINGS = 15
export const MAX_SUMMARY = 80
export const MAX_TITLE = 120
export const MAX_RECOMMENDATION = 300
export const AUTO_RESOLVE_MISSES_JUDGED = 2
export const AUTO_RESOLVE_MISSES_COMPUTED = 1
export const CHANGES_REOPEN_GAP_DAYS = BASELINE_WINDOW_DAYS + 1
export const RESOLVED_LIST_LIMIT = 100
export const FALLBACK_KEY = '_fallback'
