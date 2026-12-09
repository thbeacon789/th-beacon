# Trustnel 接入資安監控（hosted 掃描＋每日 log 摘要）設計

日期：2026-12-08
狀態：已核准（2026-12-08）

## 意圖與動機

資安監控目前只接了 altinvest（GCP VM）。要把 Trustnel 也接上。Trustnel 沒有 VM：

- `apps/web`、`apps/admin`：Next.js，部署在 Vercel **Hobby**（免費）方案
- `apps/api`：Fastify，部署在 Railway；`apps/worker`：Railway cron
- DB 與 Auth：Supabase（登入／註冊由前端直連 Supabase Auth）

原本擔心的卡點是「Vercel 免費方案沒有 log 匯出」。調查後的結論是**這個卡點可以繞開，不必解決**：

1. th-beacon 的資安監控本來就不收 log。它是每日一次的掃描器，把近 24 小時的 log 在來源端算成摘要（登入失敗統計、每小時行數），只把摘要推到 `/api/security-scan`。
2. Trustnel 的資安敏感面不在 Vercel：配對碼、安全鎖 PIN、webhook、權限檢查都在 Railway 的 API；登入在 Supabase。Vercel 上只有頁面與 4 支 Route Handler。
3. Vercel Hobby 的 Log Drains 不可用（限 Pro，Pro Trial 也不行），runtime log 只保留 1 小時，每日掃描拿不到。

## 目標

- **階段 A**：Trustnel 以 `hosted` 目標出現在每日資安掃描，得到相依套件漏洞、憑證到期、敏感路徑暴露、安全標頭四項檢查。
- **階段 B**：hosted 目標也能有「異常登入」與「log 量」兩項檢查（目前對 hosted 一律是 `na`），資料每日從 Railway 與 Supabase 拉取，在掃描器內算成摘要。

## 非目標

- 不做即時（分鐘級）偵測或告警。
- 不取 Vercel 的 log；不升級 Vercel Pro。
- 不新增「收原始 log」的端點、表或逐請求規則。
- 不改變「資安發現不發 Discord」的現行行為。
- 不在 Trustnel 的應用程式內加任何轉送程式碼（兩階段都是由掃描器從平台拉）。

## 反目標（即使功能正常也算失敗）

- **把個資或祕密送出 Trustnel 的平台邊界**。Trustnel 的使用者是一般家長，log 內有 email、裝置 token，路徑裡還可能帶祕密（例如 `/shared-lists/:shareToken`、配對碼）。送到 th-beacon 與送給 Claude 判讀的摘要**不得包含**：email 或任何使用者識別、完整 URL 的 query string、路徑中的動態片段。來源 IP 可以保留（altinvest 已如此，且是判讀的必要資訊）。
- 掃描把 Trustnel 的平台 API 額度用完，或讓平台帳號被限流。
- 來源讀不到時顯示「正常」。讀不到一律是 `unknown`（沿用現行 `error: true` 語意）。

## 限制（已查證的事實）

來源皆為官方文件，查證日 2026-12-08。標「未確認」者須在階段 B 的實測步驟釐清。

| 項目 | 事實 |
|---|---|
| Vercel Hobby runtime log | 保留 1 小時；Log Drains 不可用 |
| Railway log 保留 | Hobby 7 天、Pro 30 天 |
| Railway HTTP log 欄位 | `requestId`、`timestamp`、`method`、`path`、`host`、`httpStatus`、`srcIp`、`clientUa` 等 |
| Railway 取 log 的 API | GraphQL `https://backboard.railway.com/graphql/v2`；Hobby 1,000 次/小時。**查 HTTP log 的 query 名稱與參數官方文件未列，未確認** |
| Supabase log 保留 | Free 1 天、Pro 7 天 |
| Supabase 取 log 的 API | `GET /v1/projects/{ref}/analytics/endpoints/logs`，帶 `sql` 與 `iso_timestamp_start/end`，單次最多 24 小時，token 需 `analytics_logs_read`。速率限制未確認 |
| Supabase 登入失敗事件 | Password Verification Attempt hook 限 Teams 以上，拿不到；只能從 auth log 或 `auth.audit_log_entries`（需在 Dashboard 開啟寫入）取得 |
| Trustnel 的 Supabase 方案 | **Pro**（2026-12-08 以 Supabase 管理介面查得），log 保留 7 天，每日掃描的 24 小時視窗足夠 |
| Trustnel 的 Railway 方案 | 未確認；Railway 各方案保留期最短 3 天，都足以支撐每日掃描 |

th-beacon 現況（本 repo）：

- hosted 目標的掃描流程：`scripts/security/scan.mts:250-258` 只跑 `collectAudit`，`facts = { audit }`。
- `evaluateLogVolume` 對 hosted 直接回 `na`：`src/core/security/log-volume.ts:28`。
- `LoginSummary` 與 `summarizeLogins` 綁定 sshd 行格式：`src/core/security/collect/logins.ts:4-55`。
- workflow 以 matrix 跑多個 target，hosted 需 `SECURITY_TARGET_REPO_KEY` deploy key：`.github/workflows/security-scan.yml:93-100`。
- `security/targets.example.json:14-20` 已有 `trustnel-web` 的 hosted 範例。
- 已知限制（不在本案處理）：資安快照與 ingest 共用同一把服務金鑰，持有者可偽造「全部正常」的快照。

## 考慮過的做法

| | 做法 | 得到什麼 | 代價 | 結果 |
|---|---|---|---|---|
| A | 只接 hosted 掃描 | 相依套件、憑證、暴露面、安全標頭 | 最小，Trustnel 不改程式 | **採用（階段 A）** |
| B | A ＋ 每日從 Railway 與 Supabase 拉 log 算摘要 | 再加登入失敗統計、被拒請求的來源排行、log 量暴增偵測 | 中，沿用現有摘要欄位，不開新端點或新表 | **採用（階段 B）** |
| C | 應用程式即時轉送事件到新端點 | 分鐘級偵測 | 大：新端點、表、規則；web 每個請求吃 Vercel 免費額度，超額會被停機 | 不採用：th-beacon 的資安發現沒有即時出口，即時送進來沒有用 |
| D | 升 Vercel Pro 開 Log Drains | 完整請求 log | 每月付費；C 的工仍要全做 | 不採用 |

使用者於 2026-12-08 選定 A → B 分兩階段。

## 設計

### 階段 A：接上 hosted 掃描

不需要改 th-beacon 的程式，只有設定與登記。

1. 在 dashboard `/services` 登記服務，取得金鑰。
2. th-beacon repo 新增 secret `BEACON_SECRET_TRUSTNEL_WEB`。
3. 在 Trustnel monorepo（`trustnel/trustnel`）加一把唯讀 deploy key，私鑰放進 th-beacon repo 的 `SECURITY_TARGET_REPO_KEY`。
4. `security/targets.json` 加入 hosted 目標：

```json
{
  "service": "trustnel-web",
  "secretEnv": "BEACON_SECRET_TRUSTNEL_WEB",
  "kind": "hosted",
  "domains": ["trustnel.com", "www.trustnel.com", "admin.trustnel.com", "api.trustnel.com"],
  "repo": "trustnel/trustnel"
}
```

5. 手動觸發一次 `security-scan` workflow，確認 dashboard 上 Trustnel 的四項檢查有結果，且 `pnpm audit` 讀得到 monorepo 根目錄的 lockfile。`ports`、`logins`、`logVolume` 在階段 A 顯示 `na` 屬預期。

若稽核失敗（Trustnel 用 pnpm 10.7，workflow 釘的是 pnpm 10.32.1；現行流程在稽核失敗時 `updates` 會是 `unknown` 且略過判讀，`scripts/security/scan.mts:258-265`）：先看 workflow log 的失敗原因。lockfile 版本不相容就調整 workflow 釘的 pnpm 版本；其他原因當成 th-beacon 的 bug 修，不算階段 A 完成。

我的決定（可改）：

- **服務名用 `trustnel-web`**，沿用範例檔既有命名；一個服務涵蓋 web、admin、api 三個網域，不拆成三個服務（它們共用同一個 repo 與 lockfile）。
- **四個網域都列進 `domains`**（取自 Trustnel repo 內實際使用的網址），讓憑證與安全標頭檢查涵蓋 API。API 網域沒有 HTML 頁面，CSP 之類的標頭缺少屬預期；若因此產生雜訊，在階段 A 驗收時再決定是否把 API 網域移出暴露面檢查。

### 階段 B：hosted 的每日 log 摘要

#### 0. 先實測（結果會改變後面的做法）

在動手前用一次性腳本確認三件事，結果寫回本文件的「限制」表：

1. Railway GraphQL 查 HTTP log 的 query 名稱、參數、分頁方式，以及專案權杖（project token）能否呼叫。
2. Supabase Management API 查 auth log 的實際欄位：登入失敗事件長什麼樣、有沒有來源 IP。
3. 以 Trustnel 一天的實際流量，拉完 24 小時需要幾次 API 呼叫。

分支：

- 若 Railway 的 HTTP log 無法用 API 取得：`api-http` 來源退而求其次改拉應用程式 log（Fastify 的 pino JSON，已含 4xx/5xx 的 warn／error），只算行數與狀態碼，不含來源 IP。
- 若任一來源完全取不到：該來源不做，對應的檢查維持 `na`，並在本文件記錄原因。

#### 1. 目標設定

hosted 目標新增選填的 `logSources`，型別與 vm 的分開：

```json
"logSources": [
  { "name": "api-http", "type": "railway-http", "projectId": "…", "environmentId": "…", "serviceId": "…" },
  { "name": "auth", "type": "supabase-auth", "projectRef": "…" }
]
```

權杖放 th-beacon repo secrets，只在掃描 step 注入。**這需要改 workflow**：現行 matrix 只帶 `{service, kind, secretEnv, repo}`（`.github/workflows/security-scan.yml:33`），掃描 step 只注入 `secrets[matrix.target.secretEnv]`（`:115`）。做法是 target 新增選填欄位（例如 `railwayTokenEnv`、`supabaseTokenEnv`，值為 secret 名稱），matrix 一併帶出，掃描 step 以 `secrets[matrix.target.<欄位>]` 注入成固定的環境變數名；未設定時為空字串，收集器視為「該來源未設定」。權杖只需唯讀：Railway 用專案權杖；Supabase 用僅有 `analytics_logs_read` 的權杖（無法限縮範圍時的處理見「使用者已定案」第 2 點）。

#### 2. 收集（在 GitHub Actions runner 上執行）

`scripts/security/lib/` 新增兩個收集器，各自拉近 24 小時的資料，**在 runner 上就地摘要後丟棄原始資料**，原始 log 不落地、不上傳成 artifact、不印進 workflow log。

每個來源產出兩種東西：

- **每小時筆數**：`{ source, hourly: [{ hour, count }] }`，即現有的 `LogSourceVolume`，直接進 payload 的 `logVolume`。
- **給判讀的事實**（進 `facts`，不進 payload）：

```ts
// 來自 supabase-auth
authAttempts: {
  failed: number                                  // 登入失敗總數
  topSources: Array<{ ip: string; count: number }>  // 前 10
  // 刻意不含使用者識別（email）
}

// 來自 railway-http
rejected: {
  total: number                                   // 401／403／429 總數
  byStatus: { '401': number; '403': number; '429': number }
  topSources: Array<{ ip: string; count: number }>  // 前 10
  topRoutes: Array<{ route: string; count: number }> // 前 10，已去識別
}
```

**路徑去識別**（反目標的落實）：query string 與 fragment 整個丟掉；路徑逐段檢查，只有「全小寫英文字母與連字號、20 字以內」的片段保留，其餘換成 `:x`；出現第一個 `:x` 之後的片段一律換成 `:x`；最多保留 6 段。例如 `/shared-lists/aB3xK9?x=1` → `/shared-lists/:x`、`/devices/pair-request/9f8e…` → `/devices/pair-request/:x`。這是純函式，要有測試覆蓋「看起來像祕密的片段不會出現在輸出」。已知殘留風險：20 字以內、全小寫且不含數字的祕密會被當成固定路徑保留；Trustnel 目前的 token 與配對碼都不是這種形狀。

來源讀不到（權杖失效、API 錯誤、被限流）：該來源回 `{ source, error: true }`，不重試超過一次，不讓整次掃描失敗。

每個收集器都要支援現有的 `dryDir` 乾跑機制（從目錄讀固定的樣本回應），測試與本機驗證不打真實 API。

#### 3. 評估與判讀

- **log 量**：`evaluateLogVolume` 移除「hosted 一律 `na`」的判斷，改為「沒有來源才 `na`」。門檻（7 天中位數 ×5 且超出 ≥500）與基準建立期（≥3 次掃描）沿用，不為 hosted 另設。
- **異常登入**：hosted 的 `facts` 從 `{ audit }` 擴充為 `{ audit, authAttempts?, rejected? }`。判讀的提示詞為 hosted 增加一段，說明這兩個欄位的意義，以及面向大眾的服務「每天有登入失敗是常態，要看的是集中在少數來源的大量失敗、或針對配對與 PIN 驗證路徑的大量被拒」。兩個欄位都沒有時 `logins` 維持 `na`。
- **稽核失敗不拖累登入判讀**：現行流程在 `pnpm audit` 失敗時整個跳過判讀（`scan.mts:262-265`）。改為稽核失敗時 `updates` 填 `unknown`，但只要有登入事實仍送判讀。

#### 4. 推送與顯示

- payload 格式不變。伺服端的解析器（`src/core/security/payload.ts`）對 hosted 本來就沒有限制 `logVolume` 與 `logins`（只限制 `deps`），不必改；真正要改的是掃描器端：`src/core/security/collect/assemble.ts:64` 只在 vm 寫入 `logVolume`、`assemble.ts:36` 的 `unknownJudgment` 對 hosted 把 `logins` 設成 `na`、`scripts/security/lib/judge.ts:41,160-164` 對 hosted 只判讀 `updates`。`ports` 對 hosted 維持 `na`。
- dashboard 顯示沿用現有的檢查列與 log 量呈現，不新增畫面。來源名稱（`api-http`、`auth`）會顯示在 log 量區塊。

### 測試

- 純邏輯走 TDD：兩個來源的摘要函式、路徑去識別、`evaluateLogVolume` 的 hosted 分支、payload 驗證放寬。
- 樣本資料必須是「長得像正式環境」的回應（實測步驟取得的真實回應去識別後存成 fixture），不要手打簡化版。
- 端到端：用 `dryDir` 跑一次完整的 hosted 掃描，確認 payload 通過伺服端驗證。
- 上線驗收：手動觸發 workflow，確認 Trustnel 的「異常登入」與「log 量」不再是 `na`；log 量前幾天顯示「基準建立中」屬預期。

### 文件

- `docs/api.md` 的資安掃描章節與 `security/targets.example.json` 補上 hosted `logSources`。
- `skills/onboarding-th-beacon/SKILL.md` 補上「hosted 服務接入資安掃描」的步驟。

## 實測結果與後續定案（2026-12-09）

**Railway**

- 權杖：project token（新格式 `rlwy…`），header `Project-Access-Token`，額度每小時 1,000 次。
- `deployments(input: { projectId, environmentId, serviceId }, first: N)` 可用。HTTP log 以 deployment 為單位，24 小時視窗可能跨多個 deployment。
- `httpLogs(deploymentId, anchorDate, beforeLimit, …, filter)`；沒有 `startDate`／`endDate`。以 `anchorDate` 加 `beforeLimit` 往回分頁，回 `beforeLimit + 1` 筆、時間升冪。一天約 1.5 萬筆，3 到 4 次呼叫。
- `path` 欄位實測不含 query string；`srcIp` 沒有空值。
- **權限範圍**：同一把權杖讀得到專案內所有服務的環境變數（未封存者回傳值，封存者回 null），API 上也有改變數、重新部署的操作（未執行）。Railway 沒有唯讀權杖。
- **使用者定案：接受此風險，權杖放進 th-beacon 的 secrets**；同時把祕密類變數在 Railway 設為 sealed。Sealed 只擋直接讀取，擋不住有部署權限者讓程式自行吐出值。

**Supabase**

- 權杖：限縮型（`sbp_fc…`，限單一專案、Logs：Read only），符合第 2 點定案，`supabase-auth` 來源照做。額度每分鐘 10 次。
- 端點支援 ClickHouse SQL 彙總（`GROUP BY`、`HAVING`、`JSONExtractString` 等）。單一資料表 `logs`，以 `source = 'auth_logs'` 篩選；真實路徑與 `grant_type` 在 `event_message` 的 JSON 內。
- **設計變更：改在 Supabase 端彙總**，只取回每小時筆數、登入失敗總數、達門檻的來源 IP 三個結果，個別紀錄不離開 Supabase。
- 「登入失敗」的定義：auth 請求完成且狀態碼 400–499，路徑為 `/verify`、`/otp`、`/recover`、`/signup`，或 `/token` 且 `grant_type` 不是 `refresh_token`（排除 session 過期的常態雜訊）。
- 時間參數須為 `YYYY-MM-DDTHH:MM:SSZ`；錯誤以 HTTP 200 加 `error` 欄位回傳。

## 使用者已定案（2026-12-08）

1. **來源 IP 的處理**。Trustnel 的來源 IP 多半是一般家長的個人 IP。定案：`topSources` 只列出次數達門檻（ 24 小時內 ≥20 次）的來源，打錯幾次密碼的一般使用者不會被送出平台；達門檻的來源保留完整 IP（遮罩後無法拿去封鎖）。
2. **Supabase 權杖的範圍**。若實測發現權杖無法限縮到只讀 log（變成整個帳號的管理權限），定案：不把這種權杖放進 th-beacon 的 secrets，`auth` 來源改為暫不做，只上 Railway 來源，並另開一案評估替代取得方式。

## 留給實作者決定

- 兩個收集器的檔案切分與函式命名。
- Railway 與 Supabase 的分頁與每頁筆數（以不超過額度的十分之一為原則）。
- 判讀提示詞的確切措辭。
- 實測腳本的形式（用完即丟，不進 repo）。

## 選配（不在本案範圍）

Vercel 這側可在 Dashboard 免費開啟 Bot Protection 與 Firewall Alerts（攻擊流量達門檻時打 webhook）。不需寫程式，由使用者自行決定是否開啟。
