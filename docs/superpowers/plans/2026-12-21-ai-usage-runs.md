# AI Stats 每次花費明細 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/ai-stats` 新增「每次花費」明細表，並讓 docs-refresh 的花費回報進 `ai_usage`。

**Architecture:** 新增來源 `ci_docs`（DB 約束、型別、API、workflow 回報 step）；任務名稱與頻率標示集中在純函式模組 `src/core/ai-task.ts`；明細由 `computeAiStats` 的既有輸入產生，頁面以 `?page=` 在 server component 切頁。

**Tech Stack:** Next.js App Router、Supabase、Vitest、bash、GitHub Actions

**Spec:** `docs/superpowers/specs/2026-12-21-ai-usage-runs-design.md`

## Global Constraints

- 溝通、註解、文案一律繁體中文；`src/core/**` 為純函式（禁 I/O、禁 Date.now）。
- 標示逐字：伺服器判級／收到錯誤時、CI 診斷／E2E 失敗時、AI 修復 PR／E2E 失敗時、資安判讀／每日、更新文件／每週。
- 不可 `git add -A`、不開 branch、不 push、不跑 `pnpm dev`、不跑 `supabase db push`（由主 session 執行）、不跑整合測試、不跑完整 `pnpm test`（會卡），只跑列出的檔案。
- 服務金鑰（`BEACON_SECRET`）不可出現在 workflow 的 agent step（`id: refresh`）。
- commit 訊息結尾加 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

- 金額大於 0 但小於 0.00005：顯示 `<$0.0001`，不可顯示 `$0.0000`（Task 2）。
- `?page=` 為 `abc`、`0`、`-1`、`1.5`、超過末頁、重複參數（陣列）：夾到合法頁，不報錯（Task 2）。
- agent 未執行就失敗（`COST_USD` 空字串）：不發請求且 exit 0（Task 1）。
- beacon 回錯誤或連不上：腳本 exit 0，job 結果不受影響（Task 1）。
- 服務已不在清單：明細顯示 `(unknown)`，不丟列（Task 2）。

---

### Task 1: 新來源 `ci_docs` 與 docs-refresh 花費回報

**Files:**
- Create: `supabase/migrations/20261221110000_ai_usage_ci_docs.sql`、`scripts/ai-usage-to-beacon.sh`（可執行）、`src/core/ai-task.ts`
- Modify: `src/core/types.ts`、`src/core/ai-stats.ts`（SOURCE_SET）、`src/store/mapping.ts`、`src/ai-usage/payload.ts`、`app/ai-stats/page.tsx`（移除 SOURCE_LABEL，改用 AI_TASK）、`.github/workflows/docs-refresh.yml`、`docs/api.md` §7、`src/web/generated/api-doc.ts`（以 `pnpm docs:build` 重生）、`scripts/CLAUDE.md`、`docs/superpowers/specs/2026-12-18-docs-refresh-design.md:25`（註記已由本 spec 取代）
- Test: `tests/core/ai-task.test.ts`、`tests/scripts/ai-usage-to-beacon.test.ts`、`tests/core/ai-stats.test.ts`、`tests/ai-usage/payload.test.ts`、`tests/store/mapping.test.ts`、`tests/scripts/docs-refresh.test.ts`（workflow 區段，約 1608 行起）、`tests/integration/security-scans-store.test.ts`（比照 ci_security 加一則，不執行）

**Interfaces:**
- Produces: `AiUsageSource` 含 `'ci_docs'`；`export const AI_TASK: Record<AiUsageSource, { label: string; frequency: string }>`（`src/core/ai-task.ts`）；`scripts/ai-usage-to-beacon.sh <source> <costUsd>`，env `BEACON_URL`（完整端點）、`BEACON_SERVICE`、`BEACON_SECRET`

- [ ] **Step 1: 寫失敗測試**
  - `ai-task.test.ts`：`AI_TASK` 的五組 label／frequency 等於 Global Constraints 的值；讀 `.github/workflows/security-scan.yml` 與 `docs-refresh.yml` 的 `- cron: '...'`，各恰一條；五欄中日與月皆 `*`，前者 day-of-week 為 `*`（每日），後者為單一數字（每週）。
  - `payload.test.ts`：`parseAiUsagePayload({ source: 'ci_docs', costUsd: 0.95 }).ok` 為 true。
  - `ai-stats.test.ts`：`costBySource` 的 key 清單加入 `ci_docs`，無用量時為零。
  - `mapping.test.ts`：`narrowAiUsageSource('ci_docs')` 回 `'ci_docs'`。
  - `ai-usage-to-beacon.test.ts`（用 `./helpers` 的 `startServer`／`runBash`）：`ci_docs 0.95` → 送出 body 恰為 `{source:'ci_docs', costUsd:0.95}` 且通過 `verifyIngestSignature`；cost 為 `''`、`abc`、`-1` → 零請求、exit 0；server 回 500 → exit 0；server 已關閉 → exit 0；缺 `BEACON_SECRET` → 零請求、exit 0。
  - `docs-refresh.test.ts`：新 step `回報花費` 存在、`if` 含 `always()`、位於 `文件更新` 之後與 `依結果判定 job` 之前、呼叫 `beacon/scripts/ai-usage-to-beacon.sh ci_docs`；`文件更新` step 不含 `BEACON_SECRET`。
- [ ] **Step 2: 跑測試確認失敗**：`pnpm vitest run tests/core/ai-task.test.ts tests/core/ai-stats.test.ts tests/ai-usage tests/store/mapping.test.ts tests/scripts/ai-usage-to-beacon.test.ts`
- [ ] **Step 3: 實作**
  - migration：`alter table public.ai_usage drop constraint ai_usage_source_check;` 後重建同名約束，允許值為原四種加 `ci_docs`。
  - 腳本：簽章與 header 比照 `scripts/heartbeat-to-beacon.sh`，金鑰不得進 argv（用 `ai-fix-e2e-failure.sh` 的 perl＋環境變數寫法）；cost 須為 `0 <= x < 1000000` 的數字；`curl --max-time 10`；失敗只印一行說明，除參數個數錯誤（exit 2）外一律 exit 0。
  - workflow：`文件更新` step 另外輸出 `cost`（取 stdout 最後一個 `COST_USD=`）；新增 `回報花費` step，條件 `always() && matrix.target.service != '' && steps.refresh.outputs.cost != ''`，值一律經 env 傳入，結尾 `|| true`。乾跑與失敗同樣回報。
  - 文件：api.md §7 的 source 清單加 `"ci_docs"`；`scripts/CLAUDE.md` 記載新腳本與回報行為。
- [ ] **Step 4: 驗證**：`pnpm docs:build`、`pnpm typecheck`、Step 2 指令、`pnpm vitest run tests/scripts/docs-refresh.test.ts -t workflow`（名稱依實際 describe 調整）全過
- [ ] **Step 5: Commit**（明確路徑）：`feat(ai-usage): 新增 ci_docs 來源，docs-refresh 回報花費`

### Task 2: 「每次花費」明細表

**Files:**
- Create: `src/web/ai-runs-view.ts`
- Modify: `src/core/ai-stats.ts`、`app/ai-stats/page.tsx`、`app/globals.css`
- Test: `tests/core/ai-stats.test.ts`、`tests/web/ai-runs-view.test.ts`

**Interfaces:**
- Consumes: `AI_TASK`（Task 1）、`formatDateTime`（`src/web/format.ts`）
- Produces: `AiStatsView.runs: UsageRun[]`，`interface UsageRun { serviceName: string; source: AiUsageSource; costUsd: number | null; occurredAt: string }`；`RUNS_PAGE_SIZE = 50`；`paginateRuns<T>(rows: T[], rawPage: string | string[] | undefined): { rows: T[]; page: number; totalPages: number }`；`formatRunCost(costUsd: number | null): string`

- [ ] **Step 1: 寫失敗測試**
  - `runs`：依 `occurredAt` 新到舊（以時間值比較，不比字串）；視窗外的列不出現；未知服務為 `(unknown)`；`costUsd: null` 保留 null。
  - `paginateRuns`（120 列）：undefined → 第 1 頁 50 列、totalPages 3；`'3'` → 20 列；`'abc'`、`'0'`、`'-1'`、`'1.5'` → 第 1 頁；`'99'` → 第 3 頁；`['2','3']` → 第 2 頁；空陣列 → page 1、totalPages 1。
  - `formatRunCost`：`0.95`→`$0.9500`、`0`→`$0.0000`、`0.00001`→`<$0.0001`、`null`→`未定價`。
- [ ] **Step 2: 跑測試確認失敗**：`pnpm vitest run tests/core/ai-stats.test.ts tests/web/ai-runs-view.test.ts`
- [ ] **Step 3: 實作**
  - 頁面在「各服務」之後加 `<section className="ai-stats-section" id="runs">`，標題「每次花費」；欄位依序：時間、服務、任務類型、執行頻率、花費；沿用 `.table-wrap`／`.ai-stats-table`。
  - 超過一頁才顯示分頁列：`next/link` 的「較新」「較舊」（href `?page=N#runs`，到底時不渲染該連結）與「第 N／M 頁，共 K 筆」；以 `<nav aria-label="每次花費分頁">` 包住，樣式用既有 token。
  - 無任何用量時表格改顯示 `<p className="hint">尚無花費紀錄</p>`。
  - 區塊下方 hint：「執行頻率為該任務的排程設定，手動觸發的也依此標示」。
- [ ] **Step 4: 驗證**：Step 2 指令、`pnpm typecheck`、`pnpm build` 全過
- [ ] **Step 5: Commit**（明確路徑）：`feat(ai-stats): 新增每次花費明細表`

### Task 3: 套用線上 migration 與驗證（主 session）

- [ ] `supabase db push --dry-run --remote` 確認只有這一個 migration → 正式 push → 查線上約束含 `ci_docs` → `supabase db advisors --remote --type security`
- [ ] 更新 `CLAUDE.md` 文件例行更新段落，commit
