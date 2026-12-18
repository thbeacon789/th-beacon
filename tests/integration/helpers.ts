import { execSync } from 'node:child_process'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/db/database.types'

const NIL_UUID = '00000000-0000-0000-0000-000000000000'

function readVar(output: string, name: string): string {
  const match = output.match(new RegExp(`^${name}="?([^"\\n]+)"?$`, 'm'))
  if (match === null) {
    throw new Error(`supabase status output missing ${name} — is the local stack running? (supabase start)`)
  }
  return match[1]
}

export function getLocalSupabaseEnv(): { url: string; secretKey: string } {
  const env = execSync('supabase status -o env', { encoding: 'utf8' })
  return { url: readVar(env, 'API_URL'), secretKey: readVar(env, 'SECRET_KEY') }
}

export function createServiceRoleClient(): SupabaseClient<Database> {
  const { url, secretKey } = getLocalSupabaseEnv()
  return createClient<Database>(url, secretKey, { auth: { persistSession: false } })
}

export async function cleanDatabase(client: SupabaseClient<Database>): Promise<void> {
  // FK 順序：子表先刪
  for (const table of ['ai_usage', 'ai_judgments', 'events', 'notifications', 'issue_comments', 'issue_status_events', 'issues', 'heartbeats', 'triage_rules', 'security_finding_comments', 'security_finding_status_events', 'security_findings', 'security_scans', 'services'] as const) {
    const { error } = await client.from(table).delete().neq('id', NIL_UUID)
    if (error) throw new Error(`clean ${table} failed: ${error.message}`)
  }
}
