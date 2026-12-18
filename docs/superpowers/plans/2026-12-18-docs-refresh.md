# 文件例行更新（docs-refresh）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每週由 `claude -p` 掃描清單內各專案的 Markdown 文件，改到與程式碼一致、清掉過期文件，並對該專案開 PR。

**Architecture:** th-beacon 的一個 GitHub Actions workflow 依 `docs-refresh/targets.json` 逐一 checkout 目標 repo，在其根目錄執行獨立腳本 `scripts/docs-refresh.sh`。腳本負責去重、呼叫 agent、代為執行刪除／搬移、越界檢查、commit、push、開 PR；agent 只有讀檔與改 `.md` 的工具。

**Tech Stack:** bash（相容 3.2 與 5）、`claude` CLI headless、`gh`、`jq`、`perl`、GitHub Actions、Vitest（以假的 `claude`／`gh` 執行檔驅動腳本）。

**Spec:** `docs/superpowers/specs/2026-12-18-docs-refresh-design.md`（實作者必讀；本計畫只記載 spec 沒定的決定）

## Global Constraints

- **不可修改 `scripts/ai-fix-e2e-failure.sh`**。需要的手法（`g()`、`g_push()`、`fetch_jwt`、OIDC 重取迴圈、看門狗、`san`／`clip`／`quote_block`、`.git` manifest 快照與還原、`list_nested_git`／`list_ignored`）從該檔**複製**到新腳本，行為保持一致。
- 測試只跑 `pnpm vitest run tests/scripts/docs-refresh.test.ts`。**不可跑 `pnpm test`**（完整套件會卡住超過 8 分鐘）。另跑 `pnpm typecheck`。
- 腳本一律 exit 0；參數或必要 env 錯誤為 exit 2。
- 絕不使用 `ANTHROPIC_API_KEY`（傳給 agent 的值固定為空字串）；`GH_TOKEN` 不傳給 agent。
- 分支名固定 `beacon/docs-refresh`。PR 標題固定 `docs: 文件例行更新（YYYY-MM-DD）`（日期取 UTC+8）。
- 預設值逐字取自 spec §5.3：模型 `claude-sonnet-5-5`、預算 5、回合 80、逾時 1500 秒、視窗 8 天、`MAX_FILES` 40、`MAX_LINES` 1500、`MAX_REMOVALS` 80。
- Workflow：只允許 `schedule`／`workflow_dispatch`；第三方 action 釘 commit SHA；checkout 一律 `persist-credentials: false`；所有 `${{ }}` 經 `env` 傳入。
- 所有文件與註解用繁體中文。commit 只 `git add` 明確路徑，不 push。
- claude CLI 旗標沿用 ai-fix 現用的寫法（`-p --output-format json --setting-sources user --permission-mode dontAsk --tools --allowedTools --disallowedTools --settings --model --max-budget-usd --max-turns --json-schema`）；要用 ai-fix 沒用過的旗標前，先以官方文件查證。

## Review Focus

1. **檔名含空白或非 ASCII 字元**（Trustnel 的文件多為中文內容，檔名可能含空白）：`deletes`／`moves` 與變更清單的處理不可斷字。→ Task 2 測試。
2. **agent 回報的 `deletes` 指向它同時又修改過的檔案**：應以刪除為準且不重複計數，不可讓腳本中止在 `git rm` 的錯誤上。→ Task 2 測試。
3. **`moves` 的來源是大小寫不同的同名檔，或目的地的中間目錄不存在**：腳本須自行 `mkdir -p` 目的地目錄。→ Task 2 測試。
4. **agent 逾時或以非零退出但已改了部分檔案**：視為 `failed` 並還原工作樹，不可留下半套修改被 commit。→ Task 2 測試。
5. **agent 輸出不是合法 JSON 或缺 `structured_output`**：`failed`，還原工作樹。→ Task 2 測試。

---

## File Structure

| 檔案 | 責任 |
|---|---|
| `scripts/docs-refresh.sh` | 整條流程（新增） |
| `scripts/docs-refresh-prompt.md` | agent 的固定 prompt（新增） |
| `tests/scripts/docs-refresh.test.ts` | 腳本測試（新增） |
| `docs-refresh/targets.json` | 目標清單（新增） |
| `.github/workflows/docs-refresh.yml` | 排程（新增） |
| `scripts/CLAUDE.md`、`CLAUDE.md` | 現況說明（修改） |

---

### Task 1: 腳本骨架——參數、前置檢查、去重、增量跳過

**Files:**
- Create: `scripts/docs-refresh.sh`
- Create: `tests/scripts/docs-refresh.test.ts`

**Interfaces:**
- Produces:
  - 用法 `docs-refresh.sh <incremental|full>`，在目標 repo 根目錄執行。
  - stdout 結尾三行 `STATUS=<值>`、`COST_USD=<數字或空>`、`SUMMARY=<單行>`，由函式 `terminal <status> <summary>` 印出後 exit 0。
  - env 名稱如 spec §5.3；另有 `DOCS_REFRESH_ARCHIVE_DIRS`（空白分隔的前綴，預設 `docs/archive/`）、`DOCS_REFRESH_APP_SLUG`（預設 `github-actions`）、`DOCS_REFRESH_APP_USER_ID`（選填）。
  - 測試檔匯出的本地 helper：`makeRepo(files: Record<string,string>): string`（建立含 bare remote 的暫存 git repo，預設分支 `main`）、`run(mode, env?, plan?)`（寫入假 `claude` 劇本、以假 `gh` 執行腳本，回傳 `{ stdout, status, calls, argv, stdin, ghCalls }`）。假 `claude` 的劇本格式沿用 `tests/scripts/ai-fix-e2e-failure.test.ts` 的 `Plan`（`writes`／`deletes`／`stdout`／`exitCode`／`sleepMs`）。

- [ ] **Step 1: 寫失敗的測試**

```ts
it('缺模式參數 → exit 2', …)                       // status === 2
it('模式不是 incremental/full → exit 2', …)
it('缺 BASE_BRANCH → exit 2', …)
it('工作樹不乾淨 → STATUS=failed，不呼叫模型', …)    // calls === 0
it('HEAD 不在 BASE_BRANCH → STATUS=failed', …)
it('分支已有 open PR → STATUS=skipped，不呼叫模型', …) // 假 gh pr list 回一筆
it('gh pr list 失敗 → STATUS=skipped，不呼叫模型', …)
it('incremental 且視窗內無 commit → STATUS=skipped，不呼叫模型', …) // commit 日期設為 30 天前
it('full 模式不看視窗，照常呼叫模型', …)             // calls === 1
it('DOCS_REFRESH_LOCAL_AUTH=1 時不需 WIF 變數，也不發 OIDC 請求', …)
it('非 LOCAL_AUTH 且缺 ANTHROPIC_FEDERATION_RULE_ID → exit 2', …)
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `pnpm vitest run tests/scripts/docs-refresh.test.ts`
Expected: FAIL（腳本不存在）

- [ ] **Step 3: 實作骨架**

檔頭註解比照 ai-fix 寫明用法、env、結束狀態、防護。實作到「決定要不要呼叫 agent」為止，agent 呼叫處先以 `terminal failed "not implemented"` 佔位。順序：參數與 env 驗證 → 工具檢查（`claude gh git jq perl curl awk find sort comm cmp`）→ `.git` 為真實目錄 → 工作樹乾淨 → HEAD 在 `BASE_BRANCH` → 去重（`gh pr list --head beacon/docs-refresh --state open --json number`，`GITHUB_REPOSITORY` 有設則加 `--repo`）→ 增量跳過（`g log -1 --since="${WINDOW_DAYS} days ago" --format=%H` 為空）。

- [ ] **Step 4: 跑測試確認通過**（`full 模式…照常呼叫模型` 這一條此時預期仍失敗，標 `it.todo` 並在 Task 2 啟用）

- [ ] **Step 5: Commit**

```bash
git add scripts/docs-refresh.sh tests/scripts/docs-refresh.test.ts
git commit -m "feat(docs-refresh): 腳本骨架——前置檢查、去重、增量跳過"
```

---

### Task 2: 呼叫 agent、套用刪除／搬移、越界檢查

**Files:**
- Modify: `scripts/docs-refresh.sh`
- Create: `scripts/docs-refresh-prompt.md`（本 task 只放一行佔位內容，Task 4 寫正文）
- Modify: `tests/scripts/docs-refresh.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `terminal`、`g()`、測試 helper。
- Produces:
  - agent 結構化結果的 JSON schema（spec §6.3）：`summary: string`、`changes[]: {file, what, evidence}`、`deletes[]: {file, reason}`、`moves[]: {from, to, reason}`、`needsHuman[]: {file, question}`；五個欄位皆必填、陣列可為空。
  - 函式 `deny_hits`（stdin：路徑清單，每行一個 → stdout：命中禁改清單的路徑）與 `move_only_hits`（同介面，命中「只能搬移」清單）。
  - 函式 `discard_changes`：把工作樹與 index 還原到 `HEAD_BEFORE`，並刪除 agent 新增的未追蹤檔。
  - 越界檢查通過後，變數 `RESULT_JSON`（結構化結果檔路徑）、`CHANGED_FILES`、`REMOVED_COUNT`、`DANGLING`（殘留引用清單檔路徑）供 Task 3 使用；變更已 `git add` 但尚未 commit。

- [ ] **Step 1: 寫失敗的測試**

```ts
// agent 呼叫
it('argv 含 --tools Read,Edit,Write,Glob,Grep 與 --allowedTools 限 .md', …) // allowedTools 含 'Edit(./**/*.md)'
it('agent 的 env 不含 GH_TOKEN', …)
it('incremental 的 prompt 附上視窗內 git log --stat；full 不附', …)
it('prompt 含 EXCLUDE 與 ARCHIVE_DIRS 的實際值', …)
it('agent 逾時且已改檔 → failed，工作樹還原', …)
it('agent 非零退出且已改檔 → failed，工作樹還原', …)
it('agent 輸出非 JSON / 缺 structured_output → failed，工作樹還原', …)
it('agent 沒有任何變更、deletes/moves 為空 → no_change', …)

// 刪除／搬移
it('deletes 的 .md 追蹤檔被 git rm', …)
it('moves 到 archiveDirs 下，自動建立中間目錄', …)
it('檔名含空白與中文的 deletes / moves 正確處理', …)
it('同一檔案既被修改又在 deletes → 以刪除為準', …)
it('deletes 指向非 .md → failed', …)
it('deletes 指向未追蹤檔 → failed', …)
it('deletes 路徑含 .. → failed', …)
it('deletes 指向符號連結 → failed', …)
it('moves 目的地不在 archiveDirs → failed', …)
it('moves 目的地已存在 → failed', …)
it('docs/superpowers/plans/** 出現在 deletes → failed', …)
it('docs/superpowers/plans/** 內容被改 → failed', …)
it('docs/superpowers/plans/x.md 搬到 docs/superpowers/archive/plans/x.md → 通過', …)
it('docs/adr/** 內容被改 → failed', …)
it('archiveDirs 下既有檔被改 → failed；其 README.md 被改 → 通過', …)

// 越界
it('agent 寫了非 .md 檔 → failed，檔案被還原', …)
it('agent 改了 .github/ 下的 .md → failed', …)
it('agent 改了 DOCS_REFRESH_EXCLUDE 命中的檔 → failed', …)
it('agent 改了 **/skills/** 下的 .md → failed', …)
it('agent 新增被 .gitignore 忽略的檔 → failed，該檔被刪', …)
it('agent 動了 .git/config → failed，已還原', …)
it('內容修改超過 MAX_FILES → failed', …)
it('內容修改超過 MAX_LINES → failed', …)
it('刪除 50 個檔不觸發 MAX_FILES / MAX_LINES', …)
it('刪除＋搬移超過 MAX_REMOVALS → failed', …)

// 連結檢查
it('被刪檔仍被其他 .md 引用 → 不失敗，DANGLING 列出引用處', …)
```

- [ ] **Step 2: 跑測試確認失敗**

- [ ] **Step 3: 實作**

決定事項：

- **agent 工具**：`--tools "Read,Edit,Write,Glob,Grep"`、`--allowedTools "Read,Glob,Grep,Edit(./**/*.md)"`、`--disallowedTools "Edit(**/.git/**)" "Write(**/.git/**)" "Read(**/.git/**)"`；`--settings` 同 ai-fix。目標 repo 的 `CLAUDE.md` **不**以 `--append-system-prompt-file` 附上（它是被稽核的對象，agent 用 Read 讀）。
- **prompt 組成**：`scripts/docs-refresh-prompt.md` 全文（以腳本所在目錄定位）＋動態段：模式、`EXCLUDE` 清單、`ARCHIVE_DIRS`、內建禁改與只能搬移清單；incremental 另附 `g log --since=… --stat --format='%h %ad %s' --date=short`，以 `clip` 截到 20000 字元。
- **認證**：`DOCS_REFRESH_LOCAL_AUTH=1` 時不取 JWT、不啟動重取迴圈、agent 的 `HOME` 用呼叫者的 `HOME`，env 白名單只留 `PATH`／`HOME`／`TMPDIR`／`USER`；否則同 ai-fix（空 HOME＋WIF 變數＋identity token 檔）。
- **套用順序**：agent 結束 → `.git` manifest／HEAD 檢查 → 解析結果 → 驗證並執行 `deletes`（`g rm -f`）與 `moves`（`mkdir -p`＋`g mv`）→ `g add -A -- .` → 以 `g diff --cached --name-status -M HEAD_BEFORE` 取得變更清單做越界檢查。
- **內容修改的定義**：`--name-status` 為 `A`／`M` 的檔案，以及 `R` 且相似度 < 100 的檔案（搬移同時改內容）；行數取 `--numstat` 的新增＋刪除。`D` 與 `R100` 計入 `REMOVED_COUNT`，不計入內容上限。
- **只能搬移清單**的強制：該路徑下的檔案在變更清單中只允許 `R100`，且目的地在 `ARCHIVE_DIRS` 下。
- **封存目錄既有檔**：變更清單中位於 `ARCHIVE_DIRS` 下的項目只允許 `A`（新檔）、`R`（搬入），以及檔名為 `README.md` 的 `M`。
- **連結檢查**：對每個 `D`／`R` 的舊路徑，以其 basename 在剩餘 `*.md` 中 `grep -rnF`，結果寫入 `DANGLING` 檔（`檔案:行號` 格式，最多 50 行）。
- 任一越界 → `discard_changes` 後 `terminal failed "<原因>"`。

- [ ] **Step 4: 跑測試確認通過**

Run: `pnpm vitest run tests/scripts/docs-refresh.test.ts`
Expected: PASS（含 Task 1 留下的 todo）

- [ ] **Step 5: Commit**

```bash
git add scripts/docs-refresh.sh scripts/docs-refresh-prompt.md tests/scripts/docs-refresh.test.ts
git commit -m "feat(docs-refresh): 呼叫 agent、套用刪除與搬移、越界檢查"
```

---

### Task 3: commit、push、開 PR、輸出

**Files:**
- Modify: `scripts/docs-refresh.sh`
- Modify: `tests/scripts/docs-refresh.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `RESULT_JSON`、`REMOVED_COUNT`、`DANGLING`。
- Produces: 最終狀態 `pr_opened`｜`no_change`｜`skipped`｜`failed`｜`ready`（乾跑）；`pr_opened` 時 `SUMMARY=` 為 PR 網址。CI 中另把同樣資訊與 PR 描述全文寫入 `$GITHUB_STEP_SUMMARY`。乾跑時把 PR 描述寫到 `${DOCS_REFRESH_BODY_OUT}`（有設才寫），供本機驗收閱讀。

- [ ] **Step 1: 寫失敗的測試**

```ts
it('正常流程 → STATUS=pr_opened，remote 有 beacon/docs-refresh 分支且只有一個 commit', …)
it('commit 作者為 <slug>[bot] 與 noreply email', …)
it('PR 標題為 docs: 文件例行更新（YYYY-MM-DD）', …)       // 假 gh 記錄 argv
it('PR base 為 BASE_BRANCH，有設 DOCS_REFRESH_REVIEWER 時帶 --reviewer', …)
it('PR 描述含 摘要／修改／刪除／歸檔／需人工確認／殘留引用／執行資訊 七段', …)
it('agent 文字中的 @someone 與 <script> 在 PR 描述中被中和，且每行有 "> " 前綴', …)
it('agent 的 summary 含換行與 "## 假段落" → 不產生新的標題行', …)
it('遠端已有同名舊分支 → 仍能 push（force）並開 PR', …)
it('DOCS_REFRESH_DRY_RUN=1 → STATUS=ready，remote 無新分支，未呼叫 gh pr create，本機有 commit', …)
it('DRY_RUN 且設 DOCS_REFRESH_BODY_OUT → 檔案內容為 PR 描述', …)
it('push 失敗 → failed', …)
it('gh pr create 失敗 → failed', …)
it('GITHUB_STEP_SUMMARY 有設 → 寫入狀態與費用', …)
it('COST_USD 取自 agent 輸出的 total_cost_usd', …)
```

- [ ] **Step 2: 跑測試確認失敗**

- [ ] **Step 3: 實作**

決定事項：

- commit 訊息：標題 `docs: 文件例行更新（YYYY-MM-DD）`，內文一行 `由 th-beacon docs-refresh 產生：<RUN_URL>`。
- PR 描述固定段落與順序：`## 摘要`、`## 修改`（表格：檔案｜內容｜依據）、`## 刪除`、`## 歸檔`、`## 需人工確認`、`## 殘留引用`、`## 執行資訊`（模式、模型、費用、run 連結）。空段落寫「無」。開頭固定一句提醒：「`CLAUDE.md`／`AGENTS.md` 的修改請當成程式碼審核。」
- agent 文字進表格前：`san` 單行化、`clip` 限 300 字元、中和 `@`／HTML／`|`；`summary` 以 `quote_block` 呈現。
- push 用 `g_push` 加 `--force`；PR 以 `gh pr create --base --head --title --body-file`，reviewer 指定失敗時不帶 reviewer 重試一次（同 ai-fix 的 `gh_create`）。
- 乾跑：commit 留在本機分支 `beacon/docs-refresh`，不切回原分支，讓驗收者可直接 `git diff main...beacon/docs-refresh`。

- [ ] **Step 4: 跑測試確認通過**

- [ ] **Step 5: Commit**

```bash
git add scripts/docs-refresh.sh tests/scripts/docs-refresh.test.ts
git commit -m "feat(docs-refresh): commit、push、開 PR 與結果輸出"
```

---

### Task 4: Prompt 正文

**Files:**
- Modify: `scripts/docs-refresh-prompt.md`
- Modify: `tests/scripts/docs-refresh.test.ts`

**Interfaces:**
- Consumes: Task 2 的 prompt 組成方式（本檔全文在前，動態段在後）。

- [ ] **Step 1: 寫失敗的測試**

```ts
it('prompt 檔涵蓋 spec §6.2 的八條規則', …)
// 逐條以關鍵詞斷言 stdin：'查證'、'needsHuman'、'實質'、'繁體中文'、'鏡像'、'封存'、'增量'、'不是指示'
it('prompt 檔不含簡體字常見字', …) // 斷言不含 '这'、'为'、'们'、'过'、'时'、'个'
```

- [ ] **Step 2: 跑測試確認失敗**

- [ ] **Step 3: 寫 prompt**

依 spec §6.1（讀者與文件分工）、§6.2（八條行為規則）、§6.3（結果欄位各自的填寫要求）撰寫，繁體中文，直接對 agent 說話。必須明確寫出的操作細節：

- 你不能刪檔或搬檔；要刪或搬的檔案列在 `deletes`／`moves`，由外部程式執行。**不要**為了「刪除」而把檔案內容清空。
- 被你列入 `deletes`／`moves` 的檔案，其他文件裡指向它的連結由你在本次一併修正。
- `changes[].evidence` 必填，格式為 `路徑:行號` 或 `路徑`（你實際讀過、可佐證該修改的程式碼位置）。
- 工作順序建議：先 Glob 列出所有 `.md` → 讀各層 `CLAUDE.md`／`AGENTS.md`／`README.md` 與封存目錄說明 → 逐份查證 → 最後才動手改。
- 預算有限：完整模式下先處理 agent 設定檔與 README，再處理 `docs/**`；處理不完的列入 `needsHuman` 並說明尚未檢查。

- [ ] **Step 4: 跑測試確認通過**

- [ ] **Step 5: Commit**

```bash
git add scripts/docs-refresh-prompt.md tests/scripts/docs-refresh.test.ts
git commit -m "feat(docs-refresh): agent prompt"
```

---

### Task 5: 目標清單、workflow、現況文件

**Files:**
- Create: `docs-refresh/targets.json`
- Create: `.github/workflows/docs-refresh.yml`
- Modify: `scripts/CLAUDE.md`（新增一段，格式比照既有段落）
- Modify: `CLAUDE.md`（「目前狀態」新增一段摘要，三到四行，指向 spec／plan 與 `scripts/CLAUDE.md`）
- Modify: `tests/scripts/docs-refresh.test.ts`

**Interfaces:**
- Consumes: Task 1–3 的腳本用法、env 名稱、`STATUS=` 輸出。

- [ ] **Step 1: 寫失敗的測試**

```ts
it('targets.json 是陣列，每筆有 repo 與 baseBranch，repo 符合 owner/name 格式', …)
it('workflow 只有 schedule 與 workflow_dispatch 兩種觸發', …)   // 以文字比對，不引入 YAML 套件
it('workflow 的 uses: 一律釘 40 碼 SHA', …)                    // 每個 uses: 行符合 /@[0-9a-f]{40}\b/
it('workflow 每個 checkout 都有 persist-credentials: false', …)
it('workflow 的 run: 區塊內不含 ${{', …)
```

- [ ] **Step 2: 跑測試確認失敗**

- [ ] **Step 3: 實作**

`docs-refresh/targets.json`：

```json
[
  {
    "repo": "trustnel/trustnel",
    "baseBranch": "main",
    "service": "trustnel-web",
    "secretEnv": "BEACON_SECRET_TRUSTNEL_WEB",
    "archiveDirs": ["docs/superpowers/archive/", "docs/archive/"]
  }
]
```

（`reviewer` 與 `exclude` 暫不填；`service`／`secretEnv` 取自 `security/targets.json` 的同一個服務。）

Workflow 決定事項：

- `cron: '17 23 * * 0'`（UTC；台灣週一 07:17）。
- `workflow_dispatch` inputs：`target`（string，預設空）、`mode`（choice：`incremental`／`full`，預設 `incremental`）、`dry_run`（boolean，預設 false）。
- job `targets`：讀清單輸出 matrix 與 count；有 `target` 輸入時只留該 repo；每筆補預設值（`reviewer: ""`、`exclude: []`、`archiveDirs: ["docs/archive/"]`、`secretEnv: "UNSET_DOCS_SECRET"`）。count 為 0 時 `refresh` job 跳過。
- job `refresh`（matrix、`fail-fast: false`、`timeout-minutes: 45`、`concurrency: docs-refresh-${{ matrix.target.repo }}`）步驟：checkout th-beacon → 安裝 claude CLI（`npm install -g @anthropic-ai/claude-code@2.1.325`、`DISABLE_AUTOUPDATER=1`，版本與 Android workflow 一致）→ `actions/create-github-app-token`（`client-id: secrets.AI_FIX_APP_CLIENT_ID`、`private-key: secrets.AI_FIX_APP_PRIVATE_KEY`、`owner`／`repositories` 由 `matrix.target.repo` 拆出、`permission-contents: write`、`permission-pull-requests: write`）→ 解析 bot user id（同 Android workflow 的 `Resolve bot user id`）→ 以 App 權杖 checkout 目標 repo 到 `target-repo/`（`fetch-depth: 0`、`persist-credentials: false`）→ 決定模式（排程：`date -u +%d` ≤ 7 則 `full`，否則 `incremental`；手動：取輸入）→ 在 `target-repo/` 執行 `bash ../scripts/docs-refresh.sh "$MODE"`，stdout 經 `tee` 存檔後取 `STATUS=` 寫入 step output → 心跳（`if: always()`；`STATUS` 為 `failed` 或空 → `fail`，其餘 `pass`；沿用 `security-scan.yml` 的心跳 step 寫法，名稱 `docs-refresh`；`service` 為空則跳過）。
- 第三方 action 的 SHA：`actions/checkout` 用 `security-scan.yml` 已釘的值；`actions/create-github-app-token` 以 `gh api repos/actions/create-github-app-token/git/ref/tags/<最新 v3.x tag>` 查得後釘住，並在行尾註解 tag 與查詢日期。
- 檔頭註解說明：持有可寫入其他 repo 的 App 憑證，不可加 `pull_request`／`push`。

`scripts/CLAUDE.md` 新段落須寫明：已完成的部分、**尚未驗證**（CI 從未實跑；App 是否已安裝到 `trustnel/trustnel`、th-beacon repo 是否已有 App secrets 與 federation rule 皆未確認）、啟用前必做（spec §7 四項）、已知限制（spec §8）。

- [ ] **Step 4: 跑測試與 typecheck**

Run: `pnpm vitest run tests/scripts/docs-refresh.test.ts && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add docs-refresh/targets.json .github/workflows/docs-refresh.yml scripts/CLAUDE.md CLAUDE.md tests/scripts/docs-refresh.test.ts
git commit -m "feat(docs-refresh): 目標清單、每週 workflow 與現況文件"
```

---

### Task 6: Trustnel 本機實測（主 session 執行，不派 subagent）

**Files:** 無（不改 th-beacon；只在 `trustnel` 的獨立 worktree 產生本機分支）

- [ ] **Step 1:** `git -C /Users/navibluer/Code/trustnel fetch origin main`，以 `git worktree add <scratchpad>/trustnel-docs origin/main -b docs-refresh-base` 建立 worktree（不動使用者的工作目錄與分支）。
- [ ] **Step 2:** 在 worktree 內執行：

```bash
BASE_BRANCH=docs-refresh-base RUN_URL=local GH_TOKEN="$(gh auth token)" GITHUB_REPOSITORY=trustnel/trustnel \
DOCS_REFRESH_LOCAL_AUTH=1 DOCS_REFRESH_DRY_RUN=1 \
DOCS_REFRESH_ARCHIVE_DIRS="docs/superpowers/archive/ docs/archive/" \
DOCS_REFRESH_BODY_OUT=<scratchpad>/trustnel-pr-body.md \
bash /Users/navibluer/Code/th-beacon/scripts/docs-refresh.sh full
```

- [ ] **Step 3:** 檢視 `git diff --stat docs-refresh-base...beacon/docs-refresh` 與 PR 描述；抽查至少五筆 `changes` 的 `evidence` 是否真的佐證該修改、抽查被刪檔是否確屬過期。
- [ ] **Step 4:** 把結果（改了幾份、刪了幾份、封存幾份、需人工確認、費用、抽查發現的問題）回報使用者。**不 push、不開 PR**，等使用者決定。
