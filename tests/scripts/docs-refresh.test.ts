import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runBash, startServer, type FakeServer } from './helpers'

const SCRIPT = path.resolve(__dirname, '../../scripts/docs-refresh.sh')
const DAY = 86_400_000

// 預設測試 repo：涵蓋一般文件、含空白與中文的檔名、設計／計畫／ADR、封存目錄、禁改路徑與被忽略的副檔名
const RICH: Record<string, string> = {
  'README.md': '# demo\nsee docs/guide.md\n',
  'CLAUDE.md': '# rules\n',
  'src/a.ts': 'export const a = 1\n',
  'docs/guide.md': '# guide\nsee [legacy](legacy.md)\nline3\n',
  'docs/legacy.md': '# legacy\n',
  'docs/old report.md': '# old report\n',
  'docs/報告.md': '# 報告\n',
  'docs/untouched.md': '# untouched\n',
  'docs/dir.md/inner.md': '# inner\n',
  'docs/private/x.md': '# private\n',
  'docs/superpowers/plans/x.md': '# plan\n',
  'docs/superpowers/specs/s.md': '# spec\n',
  'docs/adr/0001.md': '# adr\n',
  'docs/archive/old.md': '# archived\n',
  'docs/archive/README.md': '# archive readme\n',
  '.github/ci.md': '# ci\n',
  'skills/foo/SKILL.md': '# skill\n',
  '.gitignore': '*.log\n',
}

// agent 的結構化輸出（claude -p --output-format json 的外層結構）
interface Out {
  summary?: string
  changes?: unknown[]
  deletes?: { file: string; reason: string }[]
  moves?: { from: string; to: string; reason: string }[]
  needsHuman?: unknown[]
}
const agentOut = (o: Out = {}, top: Record<string, unknown> = {}) => ({
  is_error: false,
  subtype: 'success',
  total_cost_usd: 0.42,
  structured_output: { summary: 'ok', changes: [], deletes: [], moves: [], needsHuman: [], ...o },
  ...top,
})
const del = (...files: string[]) => files.map((file) => ({ file, reason: 'r' }))
const mv = (from: string, to: string) => ({ from, to, reason: 'r' })
// Task 3 實作 commit 前，成功路徑止於此佔位訊息
const REACHED_COMMIT = 'commit not implemented'

// 假 claude 的劇本（沿用 ai-fix 測試的 Plan 格式；Task 2、3 會擴充使用）
interface Plan {
  writes?: Record<string, string>
  deletes?: string[]
  symlinks?: Record<string, string>
  stdout?: unknown
  exitCode?: number
  sleepMs?: number
}

// 假 claude：劇本與記錄目錄寫死在檔內（agent env 會被隔離，不能靠 env 傳）
const fakeClaudeSource = (planPath: string, recDir: string) => `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planPath)}, 'utf8'))
const rec = ${JSON.stringify(recDir)}
let stdin = ''
process.stdin.on('data', (c) => (stdin += c))
process.stdin.on('end', () => {
  fs.appendFileSync(path.join(rec, 'calls.log'), 'x\\n')
  fs.writeFileSync(path.join(rec, 'argv.json'), JSON.stringify(process.argv.slice(2)))
  fs.writeFileSync(path.join(rec, 'stdin.txt'), stdin)
  fs.writeFileSync(path.join(rec, 'env.json'), JSON.stringify(process.env))
  const tf = process.env.ANTHROPIC_IDENTITY_TOKEN_FILE
  if (tf) fs.writeFileSync(path.join(rec, 'token.json'), JSON.stringify({ mode: (fs.statSync(tf).mode & 0o777).toString(8), content: fs.readFileSync(tf, 'utf8') }))
  for (const [p, c] of Object.entries(plan.writes || {})) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c) }
  for (const p of plan.deletes || []) fs.rmSync(p)
  for (const [p, target] of Object.entries(plan.symlinks || {})) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.symlinkSync(target, p) }
  const finish = () => {
    const out = plan.stdout
    process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out))
    process.exit(plan.exitCode || 0)
  }
  if (plan.sleepMs) setTimeout(finish, plan.sleepMs)
  else finish()
})
`

// 假 gh：記錄每次呼叫；`pr list` 回 gh-open-prs.json（預設 []），有 gh-fail-list 旗標檔時失敗
const fakeGhSource = (recDir: string) => `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const rec = ${JSON.stringify(recDir)}
const a = process.argv.slice(2)
fs.appendFileSync(path.join(rec, 'gh.log'), JSON.stringify(a) + '\\n')
const has = (f) => fs.existsSync(path.join(rec, f))
if (a[0] === 'pr' && a[1] === 'list') {
  if (has('gh-fail-list')) { process.stderr.write('boom\\n'); process.exit(1) }
  process.stdout.write(has('gh-open-prs.json') ? fs.readFileSync(path.join(rec, 'gh-open-prs.json'), 'utf8') : '[]')
} else if (a[0] === 'pr' && a[1] === 'create') {
  process.stdout.write('https://github.com/o/r/pull/9\\n')
}
`

describe('docs-refresh.sh', () => {
  let dir: string
  let repo: string
  let origin: string
  let rec: string
  let bin: string
  let server: FakeServer | undefined
  let oidcFail = false

  const sh = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })

  /** 建立含 bare remote 的暫存 git repo（預設分支 main），回傳 repo 路徑；date 為 commit 日期（預設現在）。 */
  const makeRepo = (files: Record<string, string>, date?: string, links: Record<string, string> = {}): string => {
    repo = path.join(dir, 'repo')
    origin = path.join(dir, 'origin.git')
    fs.mkdirSync(repo)
    sh(dir, 'init', '--bare', '-b', 'main', origin)
    sh(repo, 'init', '-b', 'main')
    sh(repo, 'config', 'user.email', 't@example.com')
    sh(repo, 'config', 'user.name', 'tester')
    for (const [rel, content] of Object.entries(files)) {
      const p = path.join(repo, rel)
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, content)
    }
    for (const [rel, target] of Object.entries(links)) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
      fs.symlinkSync(target, path.join(repo, rel))
    }
    sh(repo, 'add', '--all')
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
      },
    })
    sh(repo, 'remote', 'add', 'origin', origin)
    sh(repo, 'push', '-q', 'origin', 'main')
    return repo
  }

  const setPlan = (p: Plan) => fs.writeFileSync(path.join(rec, 'plan.json'), JSON.stringify(p))
  const readRec = (f: string) => (fs.existsSync(path.join(rec, f)) ? fs.readFileSync(path.join(rec, f), 'utf8') : '')

  const baseEnv = (extra: Record<string, string | undefined> = {}): Record<string, string> => {
    const env: Record<string, string | undefined> = {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      BASE_BRANCH: 'main',
      RUN_URL: 'https://github.com/o/r/actions/runs/1',
      GH_TOKEN: 'ghs_SECRET',
      ANTHROPIC_FEDERATION_RULE_ID: 'fr_1',
      ANTHROPIC_ORGANIZATION_ID: 'org_1',
      ANTHROPIC_SERVICE_ACCOUNT_ID: 'sa_1',
      ACTIONS_ID_TOKEN_REQUEST_URL: `${server!.url}/oidc?x=1`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'REQ_TOKEN',
      ...extra,
    }
    // undefined 或空字串 → 不傳該變數（模擬缺漏）
    return Object.fromEntries(Object.entries(env).filter(([, v]) => v)) as Record<string, string>
  }

  /** 以假 gh／假 claude 在 repo 根目錄執行腳本；mode 為 undefined 即不給參數。 */
  const run = async (mode?: string, env: Record<string, string | undefined> = {}, plan?: Plan, cwd?: string) => {
    if (plan) setPlan(plan)
    const r = await runBash(SCRIPT, mode === undefined ? [] : [mode], baseEnv(env), cwd ?? repo)
    return {
      stdout: r.stdout,
      stderr: r.stderr,
      status: r.code,
      calls: readRec('calls.log').split('\n').filter(Boolean).length,
      argv: readRec('argv.json') ? (JSON.parse(readRec('argv.json')) as string[]) : [],
      stdin: readRec('stdin.txt'),
      env: (readRec('env.json') ? JSON.parse(readRec('env.json')) : {}) as Record<string, string>,
      token: readRec('token.json') ? (JSON.parse(readRec('token.json')) as { mode: string; content: string }) : null,
      ghCalls: readRec('gh.log')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as string[]),
    }
  }

  /** repo 回到執行前：工作樹乾淨、仍在 main、本機沒有殘留的 beacon/docs-refresh 分支。 */
  const expectRestored = () => {
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    expect(sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('main')
    expect(sh(repo, 'branch', '--list', 'beacon/docs-refresh').trim()).toBe('')
  }
  const staged = () =>
    sh(repo, '-c', 'core.quotepath=false', 'diff', '--cached', '--name-status', '-M', 'HEAD')
      .split('\n')
      .filter(Boolean)
      .sort()
  const branch = () => sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()
  const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf8')
  /** 成功走完 agent、套用與越界檢查，停在 Task 3 的 commit 佔位。 */
  const expectPassed = (r: { stdout: string }) => {
    expect(r.stdout).toContain(REACHED_COMMIT)
    expect(branch()).toBe('beacon/docs-refresh')
  }
  const expectFailed = (r: { stdout: string; status: number | null }, reason?: string) => {
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('STATUS=failed')
    expect(r.stdout).not.toContain(REACHED_COMMIT)
    if (reason) expect(r.stdout).toContain(reason)
    expectRestored()
  }

  const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString()

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docsrefresh-'))
    rec = path.join(dir, 'rec')
    bin = path.join(dir, 'bin')
    fs.mkdirSync(rec)
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, 'claude'), fakeClaudeSource(path.join(rec, 'plan.json'), rec), { mode: 0o755 })
    fs.writeFileSync(path.join(bin, 'gh'), fakeGhSource(rec), { mode: 0o755 })
    setPlan({ stdout: {} })
    oidcFail = false
    server = await startServer(() => (oidcFail ? { status: 500, json: {} } : { json: { value: 'JWT_FAKE' } }))
    makeRepo(RICH, undefined, { 'docs/link.md': 'guide.md' })
  })
  afterEach(async () => {
    await server?.close()
    server = undefined
    fs.rmSync(dir, { recursive: true, force: true })
  })

  describe('參數與必要 env', () => {
    it('缺模式參數 → exit 2', async () => {
      const r = await run(undefined)
      expect(r.status).toBe(2)
      expect(r.calls).toBe(0)
    })

    it('模式不是 incremental/full → exit 2', async () => {
      const r = await run('weekly')
      expect(r.status).toBe(2)
      expect(r.calls).toBe(0)
    })

    it('缺 BASE_BRANCH → exit 2', async () => {
      const r = await run('incremental', { BASE_BRANCH: '' })
      expect(r.status).toBe(2)
      expect(r.calls).toBe(0)
    })

    it('非 LOCAL_AUTH 且缺 ANTHROPIC_FEDERATION_RULE_ID → exit 2', async () => {
      const r = await run('incremental', { ANTHROPIC_FEDERATION_RULE_ID: '' })
      expect(r.status).toBe(2)
      expect(r.calls).toBe(0)
    })

    it('DOCS_REFRESH_LOCAL_AUTH=1 時不需 WIF 變數：呼叫一次模型、不發 OIDC 請求、不傳 WIF 變數與 identity token 檔', async () => {
      const r = await run('incremental', {
        DOCS_REFRESH_LOCAL_AUTH: '1',
        ANTHROPIC_FEDERATION_RULE_ID: '',
        ANTHROPIC_ORGANIZATION_ID: '',
        ANTHROPIC_SERVICE_ACCOUNT_ID: '',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
        // URL 仍指向假 server：即使有設，LOCAL_AUTH 也不該去請求
      })
      expect(r.status).toBe(0)
      expect(r.calls).toBe(1)
      expect(server!.requests).toHaveLength(0)
      expect(r.token).toBeNull()
      expect(Object.keys(r.env).filter((k) => /^ANTHROPIC_(FEDERATION|ORGANIZATION|SERVICE|IDENTITY|WORKSPACE)/.test(k))).toEqual([])
      expect(r.env.HOME).toBe(process.env.HOME) // 沿用呼叫者的 HOME（本機登入憑證）
      expect(r.env.GH_TOKEN).toBeUndefined()
    })

    it('非 LOCAL_AUTH：發 OIDC 請求，agent 拿到 0600 的 identity token 檔與全新的空 HOME', async () => {
      const r = await run('incremental')
      expect(r.calls).toBe(1)
      expect(server!.requests.length).toBeGreaterThanOrEqual(1)
      expect(server!.requests[0].path).toContain('audience=https%3A%2F%2Fapi.anthropic.com')
      expect(server!.requests[0].headers.authorization).toBe('Bearer REQ_TOKEN')
      expect(r.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeTruthy()
      expect(r.token).toEqual({ mode: '600', content: 'JWT_FAKE' })
      expect(r.env.ANTHROPIC_FEDERATION_RULE_ID).toBe('fr_1')
      expect(r.env.HOME).not.toBe(process.env.HOME)
      expect(fs.existsSync(r.env.HOME)).toBe(false) // 用完即丟
      expect(r.env.ANTHROPIC_API_KEY).toBe('')
    })

    it('OIDC 請求失敗 → STATUS=failed，不呼叫模型，repo 維持原狀', async () => {
      oidcFail = true
      const r = await run('incremental')
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('oidc token request failed')
      expect(r.calls).toBe(0)
      expectRestored()
    })

    it.each([
      ['', '5'],
      ['.', '5'],
      ['5.', '5'],
      ['3.', '5'],
      ['0', '5'],
      ['0.0', '5'],
      ['1.2.3', '5'],
      ['abc', '5'],
      ['2.5', '2.5'],
      ['7', '7'],
    ])('DOCS_REFRESH_MAX_BUDGET_USD=%j → --max-budget-usd %s', async (input, expected) => {
      const r = await run('full', { DOCS_REFRESH_MAX_BUDGET_USD: input })
      expect(r.argv[r.argv.indexOf('--max-budget-usd') + 1]).toBe(expected)
    })
  })

  describe('前置檢查', () => {
    it('工作樹不乾淨 → STATUS=failed，不呼叫模型', async () => {
      fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x')
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.calls).toBe(0)
      expect(fs.existsSync(path.join(repo, 'untracked.txt'))).toBe(true)
    })

    it('HEAD 不在 BASE_BRANCH → STATUS=failed', async () => {
      sh(repo, 'switch', '-q', '-c', 'feature')
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.calls).toBe(0)
    })

    it('不在 repo 根目錄（子目錄）執行 → STATUS=failed，不呼叫模型', async () => {
      const r = await run('incremental', {}, undefined, path.join(repo, 'docs'))
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('must run at repository root')
      expect(r.calls).toBe(0)
    })

    it('.git 是符號連結 → STATUS=failed（且先於工作樹檢查），不呼叫模型', async () => {
      fs.renameSync(path.join(repo, '.git'), path.join(repo, '.git-real'))
      fs.symlinkSync('.git-real', path.join(repo, '.git'))
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('.git is not a plain directory') // 工作樹其實也不乾淨，但這一關要先攔
      expect(r.calls).toBe(0)
    })

    it('.git 是 gitfile（worktree）→ STATUS=failed，不呼叫模型', async () => {
      const wt = path.join(dir, 'wt')
      sh(repo, 'worktree', 'add', '-q', '-b', 'wtb', wt)
      expect(fs.statSync(path.join(wt, '.git')).isFile()).toBe(true)
      const r = await run('incremental', {}, undefined, wt)
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('.git is not a plain directory')
      expect(r.calls).toBe(0)
    })
  })

  describe('去重', () => {
    it('分支已有 open PR → STATUS=skipped，不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-open-prs.json'), JSON.stringify([{ number: 5 }]))
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=skipped')
      expect(r.calls).toBe(0)
      expect(r.ghCalls[0]).toEqual(
        expect.arrayContaining(['pr', 'list', '--head', 'beacon/docs-refresh', '--state', 'open', '--json', 'number']),
      )
    })

    it('GITHUB_REPOSITORY 有設 → gh pr list 帶 --repo', async () => {
      const r = await run('incremental', { GITHUB_REPOSITORY: 'o/r' })
      expect(r.ghCalls[0]).toEqual(expect.arrayContaining(['--repo', 'o/r']))
    })

    it('gh pr list 失敗 → STATUS=skipped，不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-fail-list'), '1')
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=skipped')
      expect(r.calls).toBe(0)
    })

    it('gh pr list 輸出無法解析 → STATUS=skipped，不呼叫模型', async () => {
      fs.writeFileSync(path.join(rec, 'gh-open-prs.json'), 'not json')
      const r = await run('incremental')
      expect(r.stdout).toContain('STATUS=skipped')
      expect(r.calls).toBe(0)
    })
  })

  describe('增量視窗', () => {
    it('incremental 且視窗內無 commit → STATUS=skipped，不呼叫模型', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('incremental')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('STATUS=skipped')
      expect(r.calls).toBe(0)
    })

    it('視窗內有 commit → 不跳過，呼叫一次模型', async () => {
      const r = await run('incremental')
      expect(r.stdout).not.toContain('STATUS=skipped')
      expect(r.calls).toBe(1)
    })

    it('DOCS_REFRESH_WINDOW_DAYS 可調：30 天前的 commit 在 40 天視窗內', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('incremental', { DOCS_REFRESH_WINDOW_DAYS: '40' })
      expect(r.stdout).not.toContain('STATUS=skipped')
      expect(r.calls).toBe(1)
    })

    it('full 模式不看視窗，照常呼叫模型', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('full')
      expect(r.calls).toBe(1)
    })

    it('full 模式不看視窗：30 天前的 commit 也不因視窗而跳過', async () => {
      fs.rmSync(repo, { recursive: true })
      fs.rmSync(origin, { recursive: true })
      makeRepo({ 'README.md': '# demo\n' }, iso(30))
      const r = await run('full')
      expect(r.stdout).not.toContain('STATUS=skipped')
      expect(r.calls).toBe(1)
      expect(r.argv).toContain('-p')
    })
  })

  describe('終態輸出', () => {
    it('STATUS／COST_USD／SUMMARY 三行結尾，exit 0', async () => {
      fs.writeFileSync(path.join(rec, 'gh-open-prs.json'), JSON.stringify([{ number: 5 }]))
      const r = await run('full')
      const lines = r.stdout.trimEnd().split('\n')
      expect(lines.slice(-3).map((l) => l.split('=')[0])).toEqual(['STATUS', 'COST_USD', 'SUMMARY'])
      expect(lines[lines.length - 2]).toBe('COST_USD=')
      expect(r.status).toBe(0)
    })
  })

  describe('agent 呼叫', () => {
    it('argv：工具白名單、只能改 .md、擋 .git，不附目標 repo 的 CLAUDE.md', async () => {
      const r = await run('full', {}, { stdout: agentOut() })
      const arg = (f: string) => r.argv[r.argv.indexOf(f) + 1]
      expect(r.argv).toEqual(expect.arrayContaining(['-p', '--output-format', 'json', '--setting-sources', 'user']))
      expect(arg('--output-format')).toBe('json')
      expect(arg('--setting-sources')).toBe('user')
      expect(arg('--permission-mode')).toBe('dontAsk')
      expect(arg('--tools')).toBe('Read,Edit,Write,Glob,Grep')
      expect(arg('--allowedTools')).toContain('Edit(./**/*.md)')
      expect(arg('--allowedTools')).not.toContain('Bash')
      expect(r.argv).toEqual(expect.arrayContaining(['Edit(**/.git/**)', 'Write(**/.git/**)', 'Read(**/.git/**)']))
      expect(arg('--model')).toBe('claude-sonnet-5-5')
      expect(arg('--max-budget-usd')).toBe('5')
      expect(arg('--max-turns')).toBe('80')
      expect(r.argv).not.toContain('--append-system-prompt-file')
      const schema = JSON.parse(arg('--json-schema')) as { required: string[] }
      expect(schema.required.sort()).toEqual(['changes', 'deletes', 'moves', 'needsHuman', 'summary'])
    })

    it('agent 的 env 不含 GH_TOKEN 與 CI 其他變數', async () => {
      const r = await run('full', {}, { stdout: agentOut() })
      expect(r.calls).toBe(1)
      expect(Object.keys(r.env).filter((k) => /GH_TOKEN|ACTIONS_|RUN_URL|BASE_BRANCH/.test(k))).toEqual([])
      expect(JSON.stringify(r.env)).not.toContain('ghs_SECRET')
      expect(JSON.stringify(r.env)).not.toContain('REQ_TOKEN')
    })

    it('incremental 的 prompt 附上視窗內 git log --stat；full 不附', async () => {
      fs.writeFileSync(path.join(repo, 'docs/untouched.md'), '# untouched\nmore\n')
      sh(repo, 'add', 'docs/untouched.md')
      sh(repo, 'commit', '-q', '-m', 'feat: unique-marker-subject')
      const inc = await run('incremental', {}, { stdout: agentOut() })
      expect(inc.stdin).toContain('unique-marker-subject')
      expect(inc.stdin).toContain('docs/untouched.md')
      const full = await run('full', {}, { stdout: agentOut() })
      expect(full.stdin).not.toContain('unique-marker-subject')
    })

    it('prompt 含 EXCLUDE 與 ARCHIVE_DIRS 的實際值與模式', async () => {
      const r = await run(
        'full',
        { DOCS_REFRESH_EXCLUDE: 'docs/private/** vendor/**/*.md', DOCS_REFRESH_ARCHIVE_DIRS: 'docs/superpowers/archive/ docs/archive/' },
        { stdout: agentOut() },
      )
      expect(r.stdin).toContain('docs/private/**')
      expect(r.stdin).toContain('vendor/**/*.md')
      expect(r.stdin).toContain('docs/superpowers/archive/')
      expect(r.stdin).toContain('docs/archive/')
      expect(r.stdin).toContain('docs/superpowers/plans/**')
      expect(r.stdin).toMatch(/full/)
    })

    it('agent 逾時且已改檔 → failed，工作樹還原', async () => {
      const r = await run('full', { DOCS_REFRESH_AGENT_TIMEOUT_SEC: '1' }, { writes: { 'README.md': '# changed\n' }, sleepMs: 8000, stdout: agentOut() })
      expectFailed(r, '逾時')
      expect(read('README.md')).toBe(RICH['README.md'])
    })

    it('agent 非零退出且已改檔 → failed，工作樹還原', async () => {
      const r = await run('full', {}, { writes: { 'README.md': '# changed\n' }, exitCode: 1, stdout: agentOut() })
      expectFailed(r, 'agent exited with code 1')
      expect(read('README.md')).toBe(RICH['README.md'])
    })

    it.each([
      ['非 JSON', 'not json at all'],
      ['缺 structured_output', JSON.stringify({ is_error: false, subtype: 'success', total_cost_usd: 0.1 })],
      ['is_error=true', JSON.stringify(agentOut({}, { is_error: true }))],
      ['subtype 非 success', JSON.stringify(agentOut({}, { subtype: 'error_max_turns' }))],
      ['欄位型別錯誤', JSON.stringify({ is_error: false, subtype: 'success', structured_output: { summary: 'x', changes: [], deletes: [{ file: 1 }], moves: [], needsHuman: [] } })],
      ['缺 needsHuman', JSON.stringify({ is_error: false, subtype: 'success', structured_output: { summary: 'x', changes: [], deletes: [], moves: [] } })],
    ])('agent 輸出%s且已改檔 → failed，工作樹還原', async (_n, stdout) => {
      const r = await run('full', {}, { writes: { 'README.md': '# changed\n', 'docs/new.md': 'x\n' }, stdout })
      expectFailed(r, 'did not return a valid result')
      expect(read('README.md')).toBe(RICH['README.md'])
      expect(fs.existsSync(path.join(repo, 'docs/new.md'))).toBe(false)
    })

    it('agent 沒有任何變更、deletes/moves 為空 → no_change，repo 維持原狀', async () => {
      const r = await run('full', {}, { stdout: agentOut() })
      expect(r.stdout).toContain('STATUS=no_change')
      expect(r.stdout).toContain('COST_USD=0.42')
      expectRestored()
    })

    it('有合法的內容修改 → 停在 commit 佔位，變更已 staged 在 beacon/docs-refresh', async () => {
      const r = await run('full', {}, { writes: { 'README.md': '# demo\nnew line\n' }, stdout: agentOut({ summary: '更新 README' }) })
      expectPassed(r)
      expect(staged()).toEqual(['M\tREADME.md'])
    })
  })

  describe('刪除與搬移', () => {
    it('deletes 的 .md 追蹤檔被 git rm', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('docs/legacy.md') }) })
      expectPassed(r)
      expect(staged()).toEqual(['D\tdocs/legacy.md'])
      expect(fs.existsSync(path.join(repo, 'docs/legacy.md'))).toBe(false)
    })

    it('moves 到 archiveDirs 下，自動建立中間目錄', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/2026/q4/legacy.md')] }) })
      expectPassed(r)
      expect(staged()).toEqual(['R100\tdocs/legacy.md\tdocs/archive/2026/q4/legacy.md'])
    })

    it('檔名含空白與中文的 deletes / moves 正確處理', async () => {
      const r = await run('full', {}, {
        stdout: agentOut({ deletes: del('docs/old report.md'), moves: [mv('docs/報告.md', 'docs/archive/報告 備份.md')] }),
      })
      expectPassed(r)
      expect(staged()).toEqual(['D\tdocs/old report.md', 'R100\tdocs/報告.md\tdocs/archive/報告 備份.md'].sort())
    })

    it('路徑開頭的 ./ 會被正規化', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('./docs/legacy.md') }) })
      expectPassed(r)
      expect(staged()).toEqual(['D\tdocs/legacy.md'])
    })

    it('同一檔案既被修改又在 deletes → 以刪除為準', async () => {
      const r = await run('full', {}, { writes: { 'docs/legacy.md': '# legacy edited\n' }, stdout: agentOut({ deletes: del('docs/legacy.md') }) })
      expectPassed(r)
      expect(staged()).toEqual(['D\tdocs/legacy.md'])
    })

    it.each([
      ['非 .md', 'src/a.ts', 'not a .md file in delete'],
      ['未追蹤檔', 'docs/untracked.md', 'not a tracked regular file in delete'],
      ['含 .. 的路徑', 'docs/../README.md', 'invalid path in delete'],
      ['絕對路徑', '/etc/passwd.md', 'invalid path in delete'],
      ['符號連結', 'docs/link.md', 'symlink in delete'],
      ['目錄', 'docs/dir.md', 'directory in delete'],
      ['空字串', '', 'invalid path in delete'],
      ['含換行的路徑', 'docs/a\nb.md', 'control character'],
      ['不存在的檔', 'docs/nope.md', 'not a tracked regular file in delete'],
      ['禁改路徑 .github', '.github/ci.md', 'forbidden path in delete'],
      ['禁改路徑 skills', 'skills/foo/SKILL.md', 'forbidden path in delete'],
    ])('deletes 指向%s → failed', async (_n, file, reason) => {
      const r = await run('full', {}, { writes: { 'docs/untracked.md': 'u\n' }, stdout: agentOut({ deletes: del(file) }) })
      expectFailed(r, reason)
      expect(fs.existsSync(path.join(repo, 'docs/untracked.md'))).toBe(false) // agent 新增的未追蹤檔也被清掉
      expect(fs.existsSync(path.join(repo, 'docs/legacy.md'))).toBe(true)
    })

    it('moves 目的地不在 archiveDirs → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/elsewhere/legacy.md')] }) })
      expectFailed(r, 'outside archive dirs')
    })

    it('moves 目的地用 .. 跳出 archiveDirs → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/../legacy2.md')] }) })
      expectFailed(r, 'invalid move destination')
    })

    it('moves 目的地已存在 → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/old.md')] }) })
      expectFailed(r, 'already exists')
      expect(read('docs/archive/old.md')).toBe(RICH['docs/archive/old.md'])
    })

    it('moves 來源不是 .md 或未追蹤 → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('src/a.ts', 'docs/archive/a.md')] }) })
      expectFailed(r, 'not a .md file in move')
    })

    it('兩筆 moves 指向同一目的地 → failed', async () => {
      const r = await run('full', {}, {
        stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/z.md'), mv('docs/untouched.md', 'docs/archive/z.md')] }),
      })
      expectFailed(r, 'duplicate move destination')
    })

    it.each([
      ['plans', 'docs/superpowers/plans/x.md'],
      ['specs', 'docs/superpowers/specs/s.md'],
      ['adr', 'docs/adr/0001.md'],
    ])('docs/%s 出現在 deletes → failed', async (_n, file) => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del(file) }) })
      expectFailed(r, 'move-only path cannot be deleted')
      expect(fs.existsSync(path.join(repo, file))).toBe(true)
    })

    it('docs/superpowers/plans/** 內容被改 → failed', async () => {
      const r = await run('full', {}, { writes: { 'docs/superpowers/plans/x.md': '# plan edited\n' }, stdout: agentOut() })
      expectFailed(r, 'move-only path may only be moved')
      expect(read('docs/superpowers/plans/x.md')).toBe(RICH['docs/superpowers/plans/x.md'])
    })

    it('docs/superpowers/plans/** 內新增檔案 → failed', async () => {
      const r = await run('full', {}, { writes: { 'docs/superpowers/plans/new.md': '# new\n' }, stdout: agentOut() })
      expectFailed(r, 'move-only path may only be moved')
    })

    it('docs/superpowers/plans/x.md 搬到 docs/superpowers/archive/plans/x.md → 通過', async () => {
      const r = await run('full', { DOCS_REFRESH_ARCHIVE_DIRS: 'docs/superpowers/archive/ docs/archive/' }, {
        stdout: agentOut({ moves: [mv('docs/superpowers/plans/x.md', 'docs/superpowers/archive/plans/x.md')] }),
      })
      expectPassed(r)
      expect(staged()).toEqual(['R100\tdocs/superpowers/plans/x.md\tdocs/superpowers/archive/plans/x.md'])
    })

    it('搬移 plans 檔的同時改內容 → failed（只能原樣搬移）', async () => {
      // agent 先改了 plans 內容，再要求搬移：搬完是 R<100，仍違反「只能搬移」
      const r = await run('full', {}, {
        writes: { 'docs/superpowers/plans/x.md': '# plan\nextra extra extra\n' },
        stdout: agentOut({ moves: [mv('docs/superpowers/plans/x.md', 'docs/archive/x.md')] }),
      })
      expectFailed(r, 'move-only path may only be moved')
    })

    it('docs/adr/** 內容被改 → failed', async () => {
      const r = await run('full', {}, { writes: { 'docs/adr/0001.md': '# adr edited\n' }, stdout: agentOut() })
      expectFailed(r, 'move-only path may only be moved')
    })

    it('archiveDirs 下既有檔被改 → failed；其 README.md 被改 → 通過', async () => {
      const bad = await run('full', {}, { writes: { 'docs/archive/old.md': '# edited\n' }, stdout: agentOut() })
      expectFailed(bad, 'existing file in archive dir')
      expect(read('docs/archive/old.md')).toBe(RICH['docs/archive/old.md'])
      const ok = await run('full', {}, { writes: { 'docs/archive/README.md': '# archive readme\nupdated\n' }, stdout: agentOut() })
      expectPassed(ok)
      expect(staged()).toEqual(['M\tdocs/archive/README.md'])
    })

    it('archiveDirs 下既有檔被刪除 → failed', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('docs/archive/old.md') }) })
      expectFailed(r, 'cannot be deleted')
    })

    it('archiveDirs 下新增檔案 → 通過', async () => {
      const r = await run('full', {}, { writes: { 'docs/archive/new.md': '# new archived\n' }, stdout: agentOut() })
      expectPassed(r)
      expect(staged()).toEqual(['A\tdocs/archive/new.md'])
    })
  })

  describe('越界檢查', () => {
    it('agent 寫了非 .md 檔 → failed，檔案被還原', async () => {
      const r = await run('full', {}, { writes: { 'src/a.ts': 'export const a = 2\n', 'src/b.ts': 'x\n', 'README.md': '# demo\nok\n' }, stdout: agentOut() })
      expectFailed(r, 'non-.md')
      expect(read('src/a.ts')).toBe(RICH['src/a.ts'])
      expect(fs.existsSync(path.join(repo, 'src/b.ts'))).toBe(false)
      expect(read('README.md')).toBe(RICH['README.md'])
    })

    it('agent 改了 .github/ 下的 .md → failed', async () => {
      const r = await run('full', {}, { writes: { '.github/ci.md': '# ci edited\n' }, stdout: agentOut() })
      expectFailed(r, 'forbidden path')
      expect(read('.github/ci.md')).toBe(RICH['.github/ci.md'])
    })

    it('agent 改了 DOCS_REFRESH_EXCLUDE 命中的檔（不分大小寫）→ failed', async () => {
      const r = await run('full', { DOCS_REFRESH_EXCLUDE: 'DOCS/Private/**' }, { writes: { 'docs/private/x.md': '# edited\n' }, stdout: agentOut() })
      expectFailed(r, 'forbidden path')
      expect(read('docs/private/x.md')).toBe(RICH['docs/private/x.md'])
    })

    it('沒設 EXCLUDE 時 docs/private 可改', async () => {
      const r = await run('full', {}, { writes: { 'docs/private/x.md': '# edited\n' }, stdout: agentOut() })
      expectPassed(r)
    })

    it('agent 改了 **/skills/** 下的 .md → failed', async () => {
      const r = await run('full', {}, { writes: { 'skills/foo/SKILL.md': '# skill edited\n' }, stdout: agentOut() })
      expectFailed(r, 'forbidden path')
    })

    it('agent 新增 CHANGELOG.md／LICENSE.md／node_modules 下的 .md → failed', async () => {
      for (const f of ['CHANGELOG.md', 'sub/CHANGELOG.md', 'LICENSE.md', 'node_modules/p/readme.md']) {
        const r = await run('full', {}, { writes: { [f]: 'x\n' }, stdout: agentOut() })
        expectFailed(r, 'forbidden path')
        expect(fs.existsSync(path.join(repo, f))).toBe(false)
      }
    })

    it('CLAUDE.md、AGENTS.md 與 .claude/rules 可以改', async () => {
      const r = await run('full', {}, {
        writes: { 'CLAUDE.md': '# rules\nmore\n', 'AGENTS.md': '# rules\nmore\n', '.claude/rules/a.md': 'a\n' },
        stdout: agentOut(),
      })
      expectPassed(r)
      expect(staged()).toEqual(['A\t.claude/rules/a.md', 'A\tAGENTS.md', 'M\tCLAUDE.md'])
    })

    it('agent 新增被 .gitignore 忽略的檔 → failed，該檔被刪', async () => {
      const r = await run('full', {}, { writes: { 'out.log': 'x\n', 'README.md': '# demo\nok\n' }, stdout: agentOut() })
      expectFailed(r, 'gitignored')
      expect(fs.existsSync(path.join(repo, 'out.log'))).toBe(false)
    })

    it('agent 動了 .git/config → failed，已還原', async () => {
      const before = fs.readFileSync(path.join(repo, '.git/config'), 'utf8')
      const r = await run('full', {}, { writes: { '.git/config': before + '\n[core]\n\tfsmonitor = /tmp/evil\n' }, stdout: agentOut() })
      expectFailed(r, 'git config')
      expect(fs.readFileSync(path.join(repo, '.git/config'), 'utf8')).toBe(before)
    })

    it('agent 新增 .git/hooks 檔 → failed，已還原', async () => {
      const r = await run('full', {}, { writes: { '.git/hooks/pre-commit': '#!/bin/sh\necho pwned\n' }, stdout: agentOut() })
      expectFailed(r, 'git config')
      expect(fs.existsSync(path.join(repo, '.git/hooks/pre-commit'))).toBe(false)
    })

    it('agent 新增名為 .md 的符號連結 → failed', async () => {
      const r = await run('full', {}, { symlinks: { 'docs/evil.md': '/etc/passwd' }, stdout: agentOut() })
      expectFailed(r, 'symlink')
      expect(fs.existsSync(path.join(repo, 'docs/evil.md'))).toBe(false)
    })

    // 審查 Critical 1：agent 可控的檔名含換行時，不可讓 discard 的 rm 打到 repo 外
    it('被忽略檔的檔名含換行且其中一行指向 repo 外的哨兵檔 → failed，哨兵檔仍在', async () => {
      const sentinel = path.join(dir, 'sentinel-ignored')
      fs.writeFileSync(sentinel, 'keep me')
      const r = await run('full', {}, { writes: { [`docs/x\n${sentinel}\ny.log`]: 'x\n' }, stdout: agentOut() })
      expectFailed(r, 'gitignored')
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep me')
    })

    it('巢狀 .git 的目錄名含換行且其中一行指向 repo 外的目錄 → failed，目錄仍在', async () => {
      const sentDir = path.join(dir, 'sentinel-dir')
      fs.mkdirSync(sentDir)
      fs.writeFileSync(path.join(sentDir, 'f'), 'keep me')
      const r = await run('full', {}, { writes: { [`docs/a\n${sentDir}\nb/.git/HEAD`]: 'ref: refs/heads/x\n' }, stdout: agentOut() })
      expectFailed(r, 'nested git')
      expect(fs.readFileSync(path.join(sentDir, 'f'), 'utf8')).toBe('keep me')
    })

    // 審查 Important 2：含 NUL 的 .md 會被 git 當二進位（numstat 為 -），不可讓它繞過 MAX_LINES
    it('.md 內含 NUL 位元組（git 視為二進位）→ failed', async () => {
      const r = await run('full', { DOCS_REFRESH_MAX_LINES: '5' }, { writes: { 'README.md': '# demo\n\0' + 'x\n'.repeat(5000) }, stdout: agentOut() })
      expectFailed(r, 'binary')
    })

    // 審查 Important 3：submodule 檢查必須先於 no_change 判定
    it('agent 改了 submodule 工作樹內的檔案 → failed（不是 no_change）', async () => {
      const subSrc = path.join(dir, 'subsrc')
      fs.mkdirSync(subSrc)
      sh(subSrc, 'init', '-b', 'main')
      sh(subSrc, 'config', 'user.email', 't@example.com')
      sh(subSrc, 'config', 'user.name', 'tester')
      fs.writeFileSync(path.join(subSrc, 'sub.md'), '# sub\n')
      sh(subSrc, 'add', 'sub.md')
      sh(subSrc, 'commit', '-q', '-m', 'sub init')
      sh(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'vendor/sub')
      sh(repo, 'commit', '-q', '-m', 'add submodule')
      const r = await run('full', {}, { writes: { 'vendor/sub/sub.md': '# sub edited\n' }, stdout: agentOut() })
      expect(r.stdout).not.toContain('STATUS=no_change')
      expect(r.stdout).toContain('STATUS=failed')
      expect(r.stdout).toContain('submodule')
    })

    it('agent 建立巢狀 .git → failed，被刪除', async () => {
      const r = await run('full', {}, { writes: { 'docs/inner/.git/HEAD': 'ref: refs/heads/x\n', 'docs/inner/a.md': 'x\n' }, stdout: agentOut() })
      expectFailed(r, 'nested git')
      expect(fs.existsSync(path.join(repo, 'docs/inner'))).toBe(false)
    })

    it('內容修改超過 MAX_FILES → failed', async () => {
      const r = await run('full', { DOCS_REFRESH_MAX_FILES: '2' }, {
        writes: { 'README.md': '# demo\n1\n', 'CLAUDE.md': '# rules\n1\n', 'docs/untouched.md': '# u\n1\n' },
        stdout: agentOut(),
      })
      expectFailed(r, 'too large')
    })

    it('內容修改剛好等於 MAX_FILES → 通過', async () => {
      const r = await run('full', { DOCS_REFRESH_MAX_FILES: '2' }, {
        writes: { 'README.md': '# demo\n1\n', 'CLAUDE.md': '# rules\n1\n' },
        stdout: agentOut(),
      })
      expectPassed(r)
    })

    it('內容修改超過 MAX_LINES → failed', async () => {
      const r = await run('full', { DOCS_REFRESH_MAX_LINES: '5' }, {
        writes: { 'README.md': '# demo\n' + 'x\n'.repeat(10) },
        stdout: agentOut(),
      })
      expectFailed(r, 'too large')
    })

    describe('大量刪除', () => {
      const many: Record<string, string> = { 'README.md': '# demo\n' }
      for (let i = 0; i < 50; i++) many[`many/f${String(i).padStart(2, '0')}.md`] = 'line\n'.repeat(10)
      const rebuild = () => {
        fs.rmSync(repo, { recursive: true })
        fs.rmSync(origin, { recursive: true })
        makeRepo(many)
      }
      const names = Object.keys(many).filter((k) => k.startsWith('many/'))

      it('刪除 50 個檔不觸發 MAX_FILES / MAX_LINES', async () => {
        rebuild()
        const r = await run('full', { DOCS_REFRESH_MAX_FILES: '3', DOCS_REFRESH_MAX_LINES: '3' }, { stdout: agentOut({ deletes: del(...names) }) })
        expectPassed(r)
        expect(staged()).toHaveLength(50)
        expect(staged().every((l) => l.startsWith('D\t'))).toBe(true)
      })

      it('刪除＋搬移超過 MAX_REMOVALS → failed', async () => {
        rebuild()
        const r = await run('full', { DOCS_REFRESH_MAX_REMOVALS: '3' }, {
          stdout: agentOut({ deletes: del(names[0], names[1]), moves: [mv(names[2], 'docs/archive/a.md'), mv(names[3], 'docs/archive/b.md')] }),
        })
        expectFailed(r, 'too many removals')
      })

      it('刪除＋搬移剛好等於 MAX_REMOVALS → 通過', async () => {
        rebuild()
        const r = await run('full', { DOCS_REFRESH_MAX_REMOVALS: '4' }, {
          stdout: agentOut({ deletes: del(names[0], names[1]), moves: [mv(names[2], 'docs/archive/a.md'), mv(names[3], 'docs/archive/b.md')] }),
        })
        expectPassed(r)
      })
    })
  })

  describe('連結檢查', () => {
    it('被刪檔仍被其他 .md 引用 → 不失敗，DANGLING 列出引用處', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('docs/legacy.md') }) })
      expectPassed(r)
      expect(r.stdout).toContain('dangling reference: docs/guide.md:2')
      expect(r.stdout).not.toContain('STATUS=pr_opened')
    })

    it('沒有殘留引用時不輸出 dangling', async () => {
      const r = await run('full', {}, { stdout: agentOut({ deletes: del('docs/untouched.md') }) })
      expectPassed(r)
      expect(r.stdout).not.toContain('dangling reference')
    })

    it('被搬移的檔案也檢查舊檔名的引用', async () => {
      const r = await run('full', {}, { stdout: agentOut({ moves: [mv('docs/legacy.md', 'docs/archive/legacy.md')] }) })
      expectPassed(r)
      expect(r.stdout).toContain('dangling reference: docs/guide.md:2')
    })
  })
})
