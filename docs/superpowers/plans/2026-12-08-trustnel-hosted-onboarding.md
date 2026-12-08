# Trustnel 接入資安監控 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 讓 Trustnel 以 `hosted` 目標進入每日資安掃描（階段 A），並讓 hosted 目標也有「異常登入」與「log 量」兩項檢查（階段 B）。

**Architecture:** 階段 A 只有登記與設定。階段 B 在掃描器（GitHub Actions runner）新增兩個收集器，每天從 Railway HTTP log 與 Supabase auth log 拉近 24 小時，就地算成摘要後丟棄原始資料；摘要沿用現有的 `logVolume` 欄位與 `logins` 判讀，不新增端點、表或畫面。Trustnel 的程式不改。

**Tech Stack:** Node 直接執行的 TypeScript（type stripping）、全域 `fetch`、Vitest、GitHub Actions。`scripts/security` 維持零第三方依賴。

**Spec:** `docs/superpowers/specs/2026-12-08-trustnel-hosted-onboarding-design.md`

## Global Constraints

- `src/core/**` 是純函式：禁 I/O、禁 `Date.now`，時鐘由參數注入。
- `src/core/security/**` 與 `scripts/security/**` 的 import 只能用相對路徑加 `.ts` 副檔名，只用 Node 內建模組與全域 `fetch`。不新增依賴。
- `.github/workflows/security-scan.yml`：不加 `pull_request`／`push` 觸發；所有 `${{ }}` 經 `env` 傳入；不新增第三方 action。
- 送出 runner 的資料（payload 與給判讀的 facts）**不得包含** email 或任何使用者識別、query string、路徑中的動態片段。
- 來源 IP 只有在 24 小時內次數 **≥20** 才列出，列出時保留完整 IP，最多 **10** 筆。
- 原始 log 不落地、不上傳 artifact、不印進 workflow log。workflow log 只印各來源的狀態與筆數。
- 來源讀不到（權杖失效、API 錯誤、被限流、超過分頁上限）一律回 `{ source, error: true }`，不可回部分筆數，不可讓整次掃描失敗。每個請求最多重試一次。
- 沒有設定 `logSources` 的 hosted 目標，payload 必須**省略** `logVolume` 欄位（不是空陣列），`logins` 維持 `na`。
- log 量門檻沿用 `src/core/security/constants.ts`（`LOG_SPIKE_RATIO=5`、`LOG_SPIKE_MIN_EXCESS=500`、`LOG_BASELINE_MIN_SCANS=3`），不為 hosted 另設。
- 若 Supabase 權杖無法限縮成只讀 log，**不做** `supabase-auth` 來源（見 Task 2 的閘門）。
- 驗證指令：`pnpm vitest run <測試檔>`、`pnpm test`、`pnpm typecheck`。本專案沒有 lint。勿跑 `pnpm dev`。
- commit 用明確路徑 `git add`，不開新 branch，不 push。

## Review Focus

1. **路徑片段長得像一般單字的祕密**（例如全小寫的分享碼）→ 不得出現在 `topRoutes`。Task 3 的 `maskRoute` 測試。
2. **來源分頁拉到一半失敗或被限流** → 該來源整個標 `error: true`，不可送出半天的筆數（會被當成流量正常）。Task 5 的測試。
3. **單日流量超過分頁上限** → 標 `error: true`，不可靜默截斷。Task 5 的測試。
4. **權杖出現在錯誤訊息或 CLI 輸出** → 不得出現。Task 5 與 Task 8 的測試。
5. **log 紀錄缺來源 IP 或 IP 格式異常** → 仍計入總數，只是不進 `topSources`。Task 3 的測試。

---

## 檔案結構

| 檔案 | 責任 | 動作 |
|---|---|---|
| `security/targets.json` | 新增 `trustnel-site` 目標 | 修改（Task 1、9） |
| `src/core/security/collect/hosted-logs.ts` | 純函式：路徑去識別、每小時計數、兩種摘要、原始回應解析 | 新增（Task 3、4） |
| `scripts/security/lib/hosted-logs.ts` | I/O：呼叫 Railway 與 Supabase、分頁、乾跑讀檔 | 新增（Task 5） |
| `src/core/security/collect/assemble.ts` | `TargetConfig` 擴充、hosted 帶 `logVolume`、`unknownJudgment` | 修改（Task 6） |
| `src/core/security/log-volume.ts` | 移除 hosted 一律 `na` | 修改（Task 6） |
| `scripts/security/lib/judge.ts` | hosted 可判讀 `logins` | 修改（Task 7） |
| `scripts/security/scan.mts` | hosted 分支接上收集與判讀 | 修改（Task 8） |
| `.github/workflows/security-scan.yml` | matrix 與 env 帶出權杖欄位 | 修改（Task 9） |
| `docs/api.md`、`security/targets.example.json`、`skills/onboarding-th-beacon/SKILL.md` | 文件 | 修改（Task 9） |

---

## 階段 A

### Task 1: 把 Trustnel 接上 hosted 掃描

本 task 沒有程式改動。標「使用者」的步驟需要使用者在瀏覽器或以特定帳號操作，執行者列出指令與要填的值後等待使用者完成。

**Files:**
- Modify: `security/targets.json`

- [ ] **Step 1（使用者）: 登記服務**

在 dashboard `/services` 登記服務，名稱 `trustnel-site`，取得金鑰（只顯示一次）。

- [ ] **Step 2（使用者）: 設定兩個 secret**

以 th-beacon 的 push 帳號執行：

```bash
gh secret set BEACON_SECRET_TRUSTNEL_SITE --repo thbeacon789/th-beacon
```

在 `trustnel/trustnel` 新增一把唯讀 deploy key，私鑰存進 th-beacon repo 的 `SECURITY_TARGET_REPO_KEY`。執行前先確認該 secret 目前是否已有值；已有值代表另一個 hosted 目標在用，此時停下回報（一個 secret 只能放一把 key）。

- [ ] **Step 3: 新增目標**

在 `security/targets.json` 陣列末端加入：

```json
{
  "service": "trustnel-site",
  "secretEnv": "BEACON_SECRET_TRUSTNEL_SITE",
  "kind": "hosted",
  "domains": ["trustnel.com", "www.trustnel.com", "admin.trustnel.com", "api.trustnel.com"],
  "repo": "trustnel/trustnel"
}
```

- [ ] **Step 4: 本機驗證設定檔**

Run: `pnpm test && pnpm typecheck`
Expected: 全部通過。

- [ ] **Step 5: Commit**

```bash
git add security/targets.json
git commit -m "feat(security): 新增 trustnel-site hosted 掃描目標"
```

- [ ] **Step 6（使用者）: push 並手動觸發掃描**

push 後執行 `gh workflow run security-scan.yml --repo thbeacon789/th-beacon`。

- [ ] **Step 7: 驗收**

Expected：`trustnel-site` 的 job 成功；dashboard 上 `updates`、`cert`、`exposure` 有結果，`ports`、`logins`、`logVolume` 顯示「不適用」。

`updates` 為 `unknown` 時：看 workflow log 的「相依套件稽核失敗」原因。lockfile 版本不相容就調整 workflow 釘的 pnpm 版本（`.github/workflows/security-scan.yml` 的 `corepack prepare`）；其他原因當成 bug 修。修好前不算完成。

`api.trustnel.com` 若因沒有 HTML 而產生安全標頭的雜訊發現，回報使用者決定是否把它移出 `domains`。

---

## 階段 B

### Task 2: 實測兩個資料來源（閘門）

本 task 的產出是樣本檔與寫回 spec 的事實，後續 task 依賴它。腳本用完即丟，不進 repo。

**Files:**
- Create: `tests/core/security/collect/fixtures/railway-http.json`
- Create: `tests/core/security/collect/fixtures/supabase-auth.json`
- Modify: `docs/superpowers/specs/2026-12-08-trustnel-hosted-onboarding-design.md`（「限制」表）

**Interfaces:**
- Produces: 兩個 fixture 檔。格式為「API 原始回應的陣列，一頁一個元素」，已去識別。Task 4 的解析函式以它為輸入。

- [ ] **Step 1（使用者）: 提供唯讀權杖**

Railway：Trustnel 專案的專案權杖（project token），以及 `projectId`、`environmentId`、api 服務的 `serviceId`。Supabase：建立權杖時確認能否限縮為只有 `analytics_logs_read`。權杖以環境變數交給腳本，不寫進任何檔案。

- [ ] **Step 2: 查出 Railway 取 HTTP log 的查詢**

對 `https://backboard.railway.com/graphql/v2` 做 introspection，找出回傳 HTTP log 的 query（欄位應含 `timestamp`、`httpStatus`、`srcIp`、`path`）、它的時間範圍參數與分頁方式。用專案權杖實際拉最近 1 小時。

- [ ] **Step 3: 查出 Supabase auth log 的形狀**

呼叫 `GET https://api.supabase.com/v1/projects/{ref}/analytics/endpoints/logs`，帶 `iso_timestamp_start`／`iso_timestamp_end`（1 小時）與查 auth log 的 `sql`。確認：登入失敗事件怎麼辨識、來源 IP 在哪個欄位、單次回傳筆數上限與分頁方式。

- [ ] **Step 4: 量測呼叫次數**

估算拉滿 24 小時各需幾次呼叫，對照額度（Railway Hobby 1,000 次/小時）。

- [ ] **Step 5: 存成去識別的 fixture**

各取至少兩頁真實回應存檔，存檔前把 email、使用者 id、token、路徑中的動態片段、IP 換成假值（IP 用 `203.0.113.0/24` 與 `2001:db8::/32`），保留欄位結構與型別不變。fixture 內至少要有：一個失敗達 20 次以上的來源、一個只失敗幾次的來源、一筆沒有 IP 的紀錄、401／403／429 各至少一筆。

- [ ] **Step 6: 把結果寫回 spec 的「限制」表**

把「未確認」的列改成實測結果：query 名稱與參數、分頁方式、權杖種類與範圍、每日呼叫次數。

- [ ] **Step 7: 閘門判定**

- Supabase 權杖無法限縮成只讀 log → **不做** `supabase-auth`。後續 task 中所有 Supabase 相關的步驟跳過，並在 spec 記錄。
- Railway HTTP log 取不到 → 停下回報使用者（spec 的退路是改拉應用程式 log，沒有來源 IP，需使用者確認是否值得做）。
- 兩者都取不到 → 階段 B 終止，回報使用者。

- [ ] **Step 8: Commit**

```bash
git add tests/core/security/collect/fixtures/railway-http.json tests/core/security/collect/fixtures/supabase-auth.json docs/superpowers/specs/2026-12-08-trustnel-hosted-onboarding-design.md
git commit -m "test(security): hosted log 來源的實測樣本與查證結果"
```

### Task 3: 摘要與去識別的純函式

**Files:**
- Create: `src/core/security/collect/hosted-logs.ts`
- Test: `tests/core/security/collect/hosted-logs.test.ts`

**Interfaces:**
- Produces:

```ts
export interface HttpRecord { at: string; status: number; ip: string | null; path: string }
export interface AuthRecord { at: string; ip: string | null; failed: boolean }
export interface RejectedSummary {
  total: number
  byStatus: { '401': number; '403': number; '429': number }
  topSources: Array<{ ip: string; count: number }>
  topRoutes: Array<{ route: string; count: number }>
}
export interface AuthAttemptsSummary { failed: number; topSources: Array<{ ip: string; count: number }> }
export const SOURCE_MIN_COUNT = 20
export const TOP_N = 10
export function maskRoute(path: string): string
export function hourlyCounts(ats: string[]): HourCount[]   // HourCount 來自 ../types.ts
export function summarizeRejected(records: HttpRecord[]): RejectedSummary
export function summarizeAuthAttempts(records: AuthRecord[]): AuthAttemptsSummary
```

- [ ] **Step 1: 寫失敗的測試**

```ts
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
  })
  it('空字串與非路徑輸入回 /', () => {
    expect(maskRoute('')).toBe('/')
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
  it('只計 401／403／429，其他狀態碼不計', () => { /* total 與 byStatus */ })
  it('來源未達 20 次不列入 topSources，達 20 次列入完整 IP', () => { /* 19 次與 20 次各一個來源 */ })
  it('ip 為 null 或格式異常仍計入 total，但不進 topSources', () => {})
  it('topSources 與 topRoutes 各最多 10 筆，依次數由大到小', () => {})
  it('topRoutes 的 route 經過 maskRoute', () => {
    const r = summarizeRejected([{ at: '2026-12-08T01:00:00Z', status: 401, ip: null, path: '/shared-lists/aB3xK9?t=1' }])
    expect(JSON.stringify(r)).not.toContain('aB3xK9')
    expect(r.topRoutes).toEqual([{ route: '/shared-lists/:x', count: 1 }])
  })
})

describe('summarizeAuthAttempts', () => {
  it('failed 只計 failed 為 true 的紀錄', () => {})
  it('來源門檻與上限同 summarizeRejected', () => {})
})
```

- [ ] **Step 2: 確認測試失敗**

Run: `pnpm vitest run tests/core/security/collect/hosted-logs.test.ts`
Expected: FAIL（模組不存在）。

- [ ] **Step 3: 實作**

`maskRoute` 的規則：先去掉 `?` 與 `#` 之後的部分；以 `/` 切段、丟掉空段；一段只有在符合 `/^[a-z][a-z-]{0,19}$/` 且前面沒有出現過 `:x` 時保留，否則換成 `:x`；最多 6 段；沒有任何段回 `/`。

IP 格式檢查沿用 `collect/logins.ts` 的 `IP_RE`（`/^[0-9a-fA-F:.]{2,45}$/`）；該常數目前未 export，改成 export 後 import，不要複製。

- [ ] **Step 4: 確認測試通過**

Run: `pnpm vitest run tests/core/security/collect/hosted-logs.test.ts tests/core/security/collect/logins.test.ts && pnpm typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/core/security/collect/hosted-logs.ts src/core/security/collect/logins.ts tests/core/security/collect/hosted-logs.test.ts
git commit -m "feat(security): hosted log 的摘要與路徑去識別"
```

### Task 4: 原始回應解析

**Files:**
- Modify: `src/core/security/collect/hosted-logs.ts`
- Test: `tests/core/security/collect/hosted-logs.test.ts`

**Interfaces:**
- Consumes: Task 2 的兩個 fixture；Task 3 的 `HttpRecord`、`AuthRecord`。
- Produces:

```ts
/** 輸入為單頁原始回應；形狀不符回 null（呼叫端視為來源讀不到） */
export function parseRailwayHttpPage(raw: unknown): HttpRecord[] | null
export function parseSupabaseAuthPage(raw: unknown): AuthRecord[] | null
```

- [ ] **Step 1: 寫失敗的測試**

對每個解析函式：
- 以 fixture 的每一頁為輸入，斷言回傳筆數等於該頁的紀錄數，並對第一筆逐欄斷言（值取自 fixture）。
- `null`、字串、缺少資料陣列的物件 → 回 `null`。
- 資料陣列中單筆缺欄位或型別不對 → 該筆略過，其餘照常回傳。
- `parseSupabaseAuthPage`：fixture 中的登入失敗事件 `failed` 為 `true`、成功登入為 `false`、與登入無關的 auth 事件不產生紀錄。
- 兩者的輸出序列化後不含 `@`（沒有 email 流入紀錄）。

- [ ] **Step 2: 確認測試失敗**

Run: `pnpm vitest run tests/core/security/collect/hosted-logs.test.ts`
Expected: FAIL。

- [ ] **Step 3: 實作兩個解析函式**

欄位對應依 Task 2 寫回 spec 的實測結果。輸入是不可信資料，只取白名單欄位，不把原始物件展開進紀錄。

- [ ] **Step 4: 確認測試通過**

Run: `pnpm vitest run tests/core/security/collect/hosted-logs.test.ts && pnpm typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/core/security/collect/hosted-logs.ts tests/core/security/collect/hosted-logs.test.ts
git commit -m "feat(security): 解析 Railway 與 Supabase 的 log 回應"
```

### Task 5: 收集器（I/O 與乾跑）

**Files:**
- Create: `scripts/security/lib/hosted-logs.ts`
- Modify: `src/core/security/collect/assemble.ts`（只加型別）
- Test: `tests/scripts/security-hosted-logs.test.ts`
- Create: `tests/scripts/fixtures/security/hosted-logs/`（複製 `hosted/` 的三個檔，再加 `logs-api-http.json`、`logs-auth.json`）

**Interfaces:**
- Consumes: Task 3、4 的全部匯出。
- Produces:

```ts
// assemble.ts
export type HostedLogSource =
  | { name: string; type: 'railway-http'; projectId: string; environmentId: string; serviceId: string }
  | { name: string; type: 'supabase-auth'; projectRef: string }
// TargetConfig.logSources 的元素型別改為「既有 vm 型別 | HostedLogSource」
// TargetConfig 新增 railwayTokenEnv?: string、supabaseTokenEnv?: string

// scripts/security/lib/hosted-logs.ts
export interface HostedLogs {
  logVolume: LogSourceVolume[]                       // 每個設定的來源恰好一筆
  facts: { authAttempts?: AuthAttemptsSummary; rejected?: RejectedSummary }
}
export const MAX_PAGES = 200
export async function collectHostedLogs(
  sources: HostedLogSource[],
  env: { RAILWAY_LOG_TOKEN?: string; SUPABASE_LOG_TOKEN?: string },
  dryDir: string | undefined,
  now: Date,
  fetchImpl?: typeof fetch,
): Promise<HostedLogs>
```

乾跑：`dryDir` 有值時不發任何請求，改讀 `logs-<來源 name>.json`（格式同 Task 2 的 fixture：原始回應頁的陣列）；檔案不存在視為來源讀不到。

- [ ] **Step 1: 寫失敗的測試**（以注入的 `fetchImpl` 模擬回應，不打真實 API）

- 兩個來源都成功 → `logVolume` 各一筆且有 `hourly`；`facts.rejected` 與 `facts.authAttempts` 都存在。
- 查詢視窗為 `now` 往前 24 小時（斷言送出的請求參數）。
- 第二頁回 500，重試一次仍失敗 → 該來源為 `{ source, error: true }`，沒有 `hourly`，且對應的 `facts` 欄位不存在；另一個來源不受影響。
- 第一次回 429、重試成功 → 該來源正常。
- 分頁超過 `MAX_PAGES` → 該來源為 `error: true`。
- 解析函式回 `null` → 該來源為 `error: true`。
- 權杖為空字串或未設定 → 該來源為 `error: true`，且沒有發出請求。
- 任何失敗情境下，丟出或回傳的內容與 `console` 輸出都不含權杖字串。
- 乾跑：讀 fixture 目錄得到與「兩個來源都成功」相同形狀的結果；缺檔的來源為 `error: true`。

- [ ] **Step 2: 確認測試失敗**

Run: `pnpm vitest run tests/scripts/security-hosted-logs.test.ts`
Expected: FAIL。

- [ ] **Step 3: 實作**

慣例比照 `scripts/security/lib/beacon.ts` 與 `external.ts`：全域 `fetch`、`signal: AbortSignal.timeout(30_000)`、`redirect: 'manual'`、錯誤只帶 `e.name` 或 HTTP 狀態碼。每頁拉回來立刻解析成紀錄，不保留原始回應。只印一行摘要，例如 `log 來源 api-http：12345 筆`。

- [ ] **Step 4: 確認測試通過**

Run: `pnpm vitest run tests/scripts/security-hosted-logs.test.ts && pnpm typecheck`
Expected: PASS。`tests/scripts/security-gcp.test.ts` 也要仍然通過（`logSources` 型別放寬後 `buildRemoteCommand` 對未知 type 仍丟錯）。

- [ ] **Step 5: Commit**

```bash
git add scripts/security/lib/hosted-logs.ts src/core/security/collect/assemble.ts tests/scripts/security-hosted-logs.test.ts tests/scripts/fixtures/security/hosted-logs
git commit -m "feat(security): hosted log 收集器"
```

### Task 6: hosted 快照可帶 log 量

**Files:**
- Modify: `src/core/security/log-volume.ts:28`
- Modify: `src/core/security/collect/assemble.ts:32-39,46-74`
- Test: `tests/core/security/log-volume.test.ts`、`tests/core/security/collect/assemble.test.ts`、`tests/core/security/payload.test.ts`、`tests/security-scan/handle-security-scan.test.ts`

**Interfaces:**
- Produces:

```ts
export function unknownJudgment(kind: ScanKind, opts?: { loginFacts?: boolean }): Judgment
// hosted 且 opts.loginFacts 為 true 時 logins 為 unknown（判讀失敗，無法評估），否則維持 na

export function assemblePayload(args: {
  /* 既有欄位不變 */
  hostedLogVolume?: LogSourceVolume[]
}): SecurityScanPayload
```

- [ ] **Step 1: 寫失敗的測試**

- `log-volume.test.ts`：把既有的「hosted 回 na」案例改成「hosted 沒有來源回 na」；新增「hosted 帶來源時與 vm 走同一套評估」（基準不足 → `unknown`／基準建立中；暴增 → `bad`）。
- `assemble.test.ts`：
  - hosted、target 沒有 `logSources` → payload 沒有 `logVolume` 這個 key。
  - hosted、target 有兩個 `logSources`、`hostedLogVolume` 只給一個 → payload 的 `logVolume` 有兩筆，缺的那筆為 `{ source, error: true }`。
  - hosted 的 payload 仍沒有 `inventory` 與 `deps`。
  - `unknownJudgment('hosted')` 的 `logins` 為 `na`；`unknownJudgment('hosted', { loginFacts: true })` 的 `logins` 為 `unknown`；兩者的 `ports` 都是 `na`。
- `payload.test.ts`：新增「hosted 帶 `logVolume` 且 `logins` 為 `warn` 的 payload 通過驗證」（解析器本身沒有這項限制，此測試是把行為釘住）。
- `handle-security-scan.test.ts`：hosted 連續送 4 次帶 `logVolume` 的快照，第 4 次某小時筆數為前 3 次中位數的 6 倍且多出 500 以上 → 回應的 `logVolume` 檢查為 `bad`。

- [ ] **Step 2: 確認測試失敗**

Run: `pnpm vitest run tests/core/security/log-volume.test.ts tests/core/security/collect/assemble.test.ts tests/security-scan/handle-security-scan.test.ts`
Expected: FAIL。

- [ ] **Step 3: 實作**

`log-volume.ts:28` 的條件拿掉 `kind === 'hosted'`，函式簽章不變。`assemble.ts` 的 `stripVolume` 與「補上缺席來源」的邏輯讓 vm 與 hosted 共用。

- [ ] **Step 4: 確認測試通過**

Run: `pnpm test && pnpm typecheck`
Expected: PASS（含 `tests/scripts/security-scan.test.ts` 既有的 hosted 案例，不得修改它們）。

- [ ] **Step 5: Commit**

```bash
git add src/core/security/log-volume.ts src/core/security/collect/assemble.ts tests/core/security/log-volume.test.ts tests/core/security/collect/assemble.test.ts tests/core/security/payload.test.ts tests/security-scan/handle-security-scan.test.ts
git commit -m "feat(security): hosted 快照可帶 log 量"
```

### Task 7: hosted 可判讀異常登入

**Files:**
- Modify: `scripts/security/lib/judge.ts:13-31,40-41,129,158-168`
- Modify（視需要）: `src/core/security/finding-key.ts:26`
- Test: `tests/scripts/security-judge.test.ts`、`tests/core/security/finding-key.test.ts`（若存在）

**Interfaces:**
- Consumes: Task 3 的 `RejectedSummary`、`AuthAttemptsSummary`（只用於提示詞說明，不 import）。
- Produces:

```ts
export async function judge(
  facts: unknown, kind: ScanKind, env: NodeJS.ProcessEnv,
  opts?: { judgeLogins?: boolean; judgeUpdates?: boolean },   // 兩者預設：vm 皆 true；hosted 為 judgeLogins=false、judgeUpdates=true
): Promise<JudgeResult>
```

hosted 的行為矩陣：

| `judgeUpdates` | `judgeLogins` | schema 的 keys | 未判讀項目的結果 |
|---|---|---|---|
| true | false | `updates` | `ports`、`logins` 為 `na`（現況） |
| true | true | `updates`、`logins` | `ports` 為 `na` |
| false | true | `logins` | `ports` 為 `na`；`updates` 由呼叫端填 |

hosted 的 `logins` 發現只允許兩個 key：`failed-spike`（登入失敗集中於少數來源）與 `rejected-spike`（被拒請求集中於少數來源或集中於配對／PIN 驗證路徑）。

- [ ] **Step 1: 寫失敗的測試**

- `buildSchema('hosted', …)` 在上表三種組合下的 `required` keys。
- `judgeLogins: true` 時，模型回 `check: 'logins'`、`key: 'failed-spike'` 的 finding 被接受；回 `check: 'ports'` 的 finding 丟「判讀輸出的 finding 不合 schema」。
- `judgeLogins: false`（預設）時行為與現況完全相同（既有測試不改）。
- hosted 且 `judgeLogins: true` 時送出的 system prompt 含 hosted 段落；vm 的 system prompt 與修改前逐字相同（以修改前的字串做快照比對）。
- `finding-key.ts` 對 `logins` 的 key 若有列舉檢查：`rejected-spike` 被接受。

- [ ] **Step 2: 確認測試失敗**

Run: `pnpm vitest run tests/scripts/security-judge.test.ts`
Expected: FAIL。

- [ ] **Step 3: 實作**

hosted 段落要讓模型知道的事（措辭自行決定）：`authAttempts` 是登入失敗統計、`rejected` 是 API 回 401／403／429 的統計；`topSources` 只列出 24 小時內達 20 次的來源，空陣列代表沒有來源達門檻；這是面向大眾的服務，每天有零星失敗是常態，要標記的是集中在少數來源的大量失敗，或集中在配對與 PIN 驗證路徑的大量被拒；欄位缺席代表該來源本次讀不到，不可當成「沒有異常」，此時 `logins` 給 `unknown`。

- [ ] **Step 4: 確認測試通過**

Run: `pnpm vitest run tests/scripts/security-judge.test.ts && pnpm typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add scripts/security/lib/judge.ts src/core/security/finding-key.ts tests/scripts/security-judge.test.ts
git commit -m "feat(security): hosted 目標可判讀異常登入"
```

### Task 8: 接進掃描主流程

**Files:**
- Modify: `scripts/security/scan.mts:250-310`
- Test: `tests/scripts/security-scan.test.ts`

**Interfaces:**
- Consumes: `collectHostedLogs`（Task 5）、`assemblePayload` 的 `hostedLogVolume` 與 `unknownJudgment` 的 `loginFacts`（Task 6）、`judge` 的 `opts`（Task 7）。

行為：

- hosted 且 target 有 `logSources` 時呼叫 `collectHostedLogs`，權杖取自 `process.env.RAILWAY_LOG_TOKEN`／`SUPABASE_LOG_TOKEN`。
- `facts` 為 `{ audit?, authAttempts?, rejected? }`；「有登入事實」定義為 `authAttempts` 或 `rejected` 至少一個存在。
- 稽核失敗但有登入事實 → 仍呼叫 `judge`（`judgeUpdates: false, judgeLogins: true`），`updates` 填 `unknown` 與原本的 `auditNote`。
- 設定了 `logSources` 但所有來源都讀不到 → 不為登入呼叫判讀，`logins` 為 `unknown`、summary 為「來源讀不到」。
- 乾跑時 `judgment.json` 照舊提供判讀結果。
- 三處 `assemblePayload` 呼叫都帶 `hostedLogVolume`。
- 判讀失敗的 fallback 用 `unknownJudgment(target.kind, { loginFacts })`。

- [ ] **Step 1: 寫失敗的測試**（沿用檔內的 `execFile` 乾跑做法；`fixture()` 的型別參數加上 `'hosted-logs'`，並新增帶 `logSources` 的 target 常數）

- 帶 `logSources` 的 hosted 乾跑 → 送出的 body 有兩筆 `logVolume`、`checks.logins.status` 不是 `na`、`checks.ports.status` 是 `na`，且 body 通過 `parseSecurityScanPayload`。
- 同上但刪掉 `logs-auth.json` → 該來源為 `error: true`，另一來源正常，CLI 結束碼為 0。
- 同上但兩個 log 檔都刪掉 → `checks.logins` 為 `{ status: 'unknown', summary: '來源讀不到' }`。
- 稽核失敗（比照檔內既有的 audit 失敗案例）且有 log → `checks.updates.status` 為 `unknown`，`checks.logins.status` 不是 `unknown`。
- CLI 的 stdout 與 stderr 不含 `RAILWAY_LOG_TOKEN`、`SUPABASE_LOG_TOKEN` 的值，也不含 fixture 內的任何 IP。
- 既有的 hosted 案例（沒有 `logSources`）不修改且仍通過。

- [ ] **Step 2: 確認測試失敗**

Run: `pnpm vitest run tests/scripts/security-scan.test.ts`
Expected: 新案例 FAIL，既有案例 PASS。

- [ ] **Step 3: 實作**

- [ ] **Step 4: 確認測試通過**

Run: `pnpm test && pnpm typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add scripts/security/scan.mts tests/scripts/security-scan.test.ts
git commit -m "feat(security): hosted 掃描接上 log 收集與登入判讀"
```

### Task 9: workflow、目標設定、文件與上線驗收

**Files:**
- Modify: `.github/workflows/security-scan.yml:33,110-125`
- Modify: `security/targets.json`、`security/targets.example.json`
- Modify: `docs/api.md`（資安掃描章節，`:514`、`:518` 附近的「hosted 省略」敘述）、`skills/onboarding-th-beacon/SKILL.md`、`skills/onboarding-th-beacon/api-reference.md`

- [ ] **Step 1: workflow 帶出權杖欄位**

`:33` 的 jq 改為輸出 `{service, kind, secretEnv, repo, railwayTokenEnv, supabaseTokenEnv}`。掃描 step 的 `env` 新增：

```yaml
RAILWAY_LOG_TOKEN: ${{ secrets[matrix.target.railwayTokenEnv] }}
SUPABASE_LOG_TOKEN: ${{ secrets[matrix.target.supabaseTokenEnv] }}
```

欄位未設定時 jq 輸出 `null`。先確認 `secrets[null]` 在 GitHub Actions 求值為空字串而不讓 job 失敗（查官方文件的 expression 語法，或在 altinvest 目標上用 workflow_dispatch 實跑一次）；若會失敗，改用 jq 的 `// "UNSET"` 給預設名稱。

- [ ] **Step 2: 更新目標設定**

`security/targets.json` 的 `trustnel-site` 加上 `logSources`（id 取自 Task 2）與 `railwayTokenEnv: "RAILWAY_LOG_TOKEN_TRUSTNEL_SITE"`、`supabaseTokenEnv: "SUPABASE_LOG_TOKEN_TRUSTNEL_SITE"`。Task 2 判定不做的來源不要加。`security/targets.example.json` 同步加上假值範例。

- [ ] **Step 3: 更新文件**

`docs/api.md`：hosted 快照可帶 `logVolume`、`logins` 可不為 `na` 的條件；hosted `logSources` 的兩種 type 與欄位；兩個權杖欄位。`api-reference.md` 是 `docs/api.md` 的副本，同步。`app/docs` 用的 `src/web/generated/api-doc.ts` 是產物，照 repo 既有的產生方式重生。`SKILL.md` 補「hosted 服務接入資安掃描」的步驟（階段 A 的五步與階段 B 的權杖設定）。

- [ ] **Step 4: 驗證**

Run: `pnpm test && pnpm typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/security-scan.yml security/targets.json security/targets.example.json docs/api.md skills/onboarding-th-beacon/SKILL.md skills/onboarding-th-beacon/api-reference.md src/web/generated/api-doc.ts
git commit -m "feat(security): trustnel-site 啟用 log 摘要；補 hosted logSources 文件"
```

- [ ] **Step 6（使用者）: 設定權杖、push、手動觸發**

```bash
gh secret set RAILWAY_LOG_TOKEN_TRUSTNEL_SITE --repo thbeacon789/th-beacon
gh secret set SUPABASE_LOG_TOKEN_TRUSTNEL_SITE --repo thbeacon789/th-beacon
```

- [ ] **Step 7: 上線驗收**

Expected：
- `trustnel-site` 與 `altinvest` 兩個 job 都成功。
- dashboard 上 `trustnel-site` 的「異常登入」不是「不適用」；「log 量」顯示「基準建立中」（前 3 次掃描屬預期），第 4 次起顯示「正常」或異常。
- workflow log 中只有各來源的筆數摘要，搜尋不到 IP、email 或路徑。
- `altinvest` 的各項結果與前一天相比沒有因本次改動而變化。
