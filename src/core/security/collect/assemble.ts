// 注意：本檔會被 Node 直接執行（type stripping），import 只能用相對路徑加 .ts 副檔名。
import type {
  CertFact, CheckResult, Evaluation, ExposureFact, Finding, ImageDeps, Inventory, JudgedCheckKey, LogSourceVolume, ScanKind,
  SecurityScanPayload,
} from '../types.ts'
import { MAX_FINDINGS } from '../constants.ts'
import type { VmFacts } from './vm-dump.ts'

export interface Judgment { checks: Record<JudgedCheckKey, CheckResult>; findings: Finding[] }
export type VmLogSource = { name: string; type: 'file' | 'journal' | 'docker'; path?: string; unit?: string; container?: string }
export type HostedLogSource =
  | { name: string; type: 'railway-http'; projectId: string; environmentId: string; serviceId: string }
  | { name: string; type: 'supabase-auth'; projectRef: string }
export interface TargetConfig {
  service: string
  secretEnv: string
  kind: ScanKind
  domains: string[]
  expectedPublicPorts?: number[]
  changesIgnore?: { users?: string[] }
  logSources?: Array<VmLogSource | HostedLogSource>
  railwayTokenEnv?: string
  supabaseTokenEnv?: string
  repo?: string
}

export function applyChangesIgnore(inventory: Inventory, ignore: TargetConfig['changesIgnore']): Inventory {
  const users = new Set(ignore?.users ?? [])
  if (users.size === 0) return inventory
  return {
    ...inventory,
    users: inventory.users.filter((u) => !users.has(u)),
    admins: inventory.admins.filter((u) => !users.has(u)),
    sshKeys: inventory.sshKeys.filter((k) => !users.has(k.user)),
  }
}

/** hosted 且 opts.loginFacts 為 true 時 logins 為 unknown（判讀失敗），否則維持 na */
export function unknownJudgment(kind: ScanKind, opts?: { loginFacts?: boolean }): Judgment {
  const unknown: CheckResult = { status: 'unknown', summary: '判讀失敗，無法評估' }
  const na: CheckResult = { status: 'na', summary: '' }
  return {
    checks: { ports: kind === 'hosted' ? na : unknown, updates: unknown, logins: kind === 'hosted' && !opts?.loginFacts ? na : unknown },
    findings: [],
  }
}

/** payload 的 logVolume 不含 anomalousHours（由伺服端計算） */
function stripVolume(v: LogSourceVolume): LogSourceVolume {
  return v.error ? { source: v.source, error: true } : { source: v.source, hourly: v.hourly ?? [] }
}

export function assemblePayload(args: {
  scannedAt: string
  target: TargetConfig
  judgment: Judgment
  certs: CertFact[]
  exposure: ExposureFact[]
  vm?: VmFacts
  deps?: { evaluation: Evaluation; images: ImageDeps[] }
  hostedLogVolume?: LogSourceVolume[]
}): SecurityScanPayload {
  const { scannedAt, target, judgment, certs, exposure, vm, deps, hostedLogVolume } = args
  const payload: SecurityScanPayload = {
    scannedAt,
    kind: target.kind,
    checks: judgment.checks,
    findings: judgment.findings,
    certs,
    exposure,
  }
  // 設定的來源在收集結果中缺席（例如被 shell 端略過）：補成 error，不可讓它悄悄消失
  const withVolumes = (collected: LogSourceVolume[]): LogSourceVolume[] => {
    const volumes = collected.map(stripVolume)
    for (const s of target.logSources ?? []) {
      if (!volumes.some((v) => v.source === s.name)) volumes.push({ source: s.name, error: true })
    }
    return volumes
  }
  if (target.kind === 'vm' && vm) {
    payload.logVolume = withVolumes(vm.logVolume)
    payload.inventory = applyChangesIgnore(vm.inventory, target.changesIgnore)
  }
  // hosted 只在有設定 logSources 時帶 logVolume；沒設定則省略欄位（不是空陣列）
  if (target.kind === 'hosted' && (target.logSources?.length ?? 0) > 0) {
    payload.logVolume = withVolumes(hostedLogVolume ?? [])
  }
  // deps 由排程端確定性計算，只有 vm 帶；hosted 即使傳入也不寫
  if (target.kind === 'vm' && deps) {
    payload.checks = { ...payload.checks, deps: deps.evaluation.check }
    // deps findings 優先保留：與判讀 findings 合計上限為 MAX_FINDINGS，超過整份快照會被驗證拒絕，
    // 所以截的是判讀 findings（模型輸出，可再產生），不是確定性的 deps findings。
    const depsFindings = deps.evaluation.findings.slice(0, MAX_FINDINGS)
    payload.findings = [...payload.findings.slice(0, MAX_FINDINGS - depsFindings.length), ...depsFindings]
    payload.deps = deps.images
  }
  return payload
}
