// 週報各區塊（Satori 版：只用 flexbox、inline style；每個高度皆取自 LAYOUT / blockHeight）
import type { CSSProperties, ReactNode } from 'react'
import { toOneLine, VERDICT_LABEL, type IssueRow, type ListRow, type SecurityGroupRow, type WeeklyReport } from '@/core/weekly-report'
import { LAYOUT, blockHeight, type ReportBlock } from '@/core/weekly-report-pages'
import type { HealthStatus, Severity } from '@/core/types'
import type { FindingSeverity } from '@/core/security/types'
import {
  COLORS, FONT_BODY, FONT_PIXEL, FONT_TITLE, HEALTH_COLOR, HEALTH_SHAPE,
  SECURITY_COLOR, SECURITY_SHAPE,
} from './tokens'

type Shape = 'circle' | 'triangle' | 'octagon' | 'unknown' | 'none'

/** 燈號：形狀＋顏色（形狀同 src/web/icons.tsx，不只靠顏色區分） */
export function Light({ shape, color, size = 28 }: { shape: Shape; color: string; size?: number }) {
  // 外框＋內部符號，同 src/web/icons.tsx（healthy 打勾、degraded「!」、down「X」）
  const paths: Record<Shape, ReactNode[]> = {
    circle: [<circle key="o" cx="12" cy="12" r="9" />, <path key="a" d="M8 12l3 3 5-6" />],
    unknown: [<circle key="o" cx="12" cy="12" r="9" strokeDasharray="3 3" />, <path key="a" d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7" />, <path key="b" d="M12 17v.5" />],
    none: [<circle key="o" cx="12" cy="12" r="9" />, <path key="a" d="M8 12h8" />],
    triangle: [<path key="o" d="M12 3l10 18H2z" />, <path key="a" d="M12 10v4" />, <path key="b" d="M12 17.5v.5" />],
    octagon: [<path key="o" d="M8.5 3h7L21 8.5v7L15.5 21h-7L3 15.5v-7z" />, <path key="a" d="M9 9l6 6" />, <path key="b" d="M15 9l-6 6" />],
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color} fillOpacity="0.18" stroke={color} strokeWidth="2.2" strokeLinejoin="miter">
      {paths[shape]}
    </svg>
  )
}

const SEV_COLOR: Record<Severity, string> = { P0: COLORS.pink, P1: COLORS.yellow, P2: COLORS.lilac }
const HEALTH_LABEL: Record<HealthStatus, string> = { healthy: 'HEALTHY', degraded: 'DEGRADED', down: 'DOWN' }
const SEC_LABEL = { ok: 'OK', warn: 'WARNING', bad: 'CRITICAL', unknown: 'UNKNOWN' } as const

const text = (o: CSSProperties = {}): CSSProperties => ({ display: 'flex', fontFamily: FONT_BODY, color: COLORS.fg, ...o })

function Badge({ label, color, solid = false }: { label: string; color: string; solid?: boolean }) {
  return (
    <div style={text({
      fontSize: 16, fontWeight: 700, padding: '2px 10px', color: solid ? COLORS.bg : color,
      backgroundColor: solid ? color : 'transparent', border: `2px solid ${color}`, flexShrink: 0, justifyContent: 'center',
    })}>
      {label}
    </div>
  )
}

function SectionTitle({ label, count }: { label: string; count?: number }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', height: LAYOUT.sectionTitle, borderBottom: `2px solid ${COLORS.lineStrong}`, paddingBottom: 6 }}>
      <div style={text({ fontFamily: FONT_TITLE, fontSize: 26, fontWeight: 700, color: COLORS.gold, letterSpacing: 1 })}>{label}</div>
      {count !== undefined && (
        <div style={text({ fontFamily: FONT_PIXEL, fontSize: 22, color: COLORS.lilac, marginLeft: 14 })}>{`(${count})`}</div>
      )}
    </div>
  )
}

const row: CSSProperties = { display: 'flex', alignItems: 'center', height: LAYOUT.row, gap: 12 }

export function Header({ report, index, total }: { report: WeeklyReport; index: number; total: number }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: LAYOUT.header, borderBottom: `2px solid ${COLORS.lineStrong}`, backgroundColor: COLORS.sunken, padding: '0 40px' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 20 }}>
        <div style={text({ fontFamily: FONT_TITLE, fontSize: 38, fontWeight: 700, color: COLORS.gold, letterSpacing: 2 })}>TH-BEACON WEEKLY</div>
        <div style={text({ fontFamily: FONT_PIXEL, fontSize: 28, color: COLORS.lilac })}>{report.window.label}</div>
      </div>
      <div style={text({ fontFamily: FONT_PIXEL, fontSize: 28, color: COLORS.lilac })}>{`${index + 1}/${total}`}</div>
    </div>
  )
}

const VERDICT_COLOR: Record<WeeklyReport['verdict'], string> = { ok: COLORS.green, attention: COLORS.yellow, critical: COLORS.pink }

/** 半圓彩虹儀表：弧線與指針同 src/web/health-gauge.tsx（viewBox 189×92，指針繞底部中心旋轉） */
function Gauge({ score, color, width }: { score: number; color: string; width: number }) {
  const height = Math.round((width * 92) / 189)
  const angle = (score / 100) * 180 - 90
  return (
    <div style={{ display: 'flex', position: 'relative', width, height }}>
      <svg width={width} height={height} viewBox="0 0 189 92">
        <defs>
          <linearGradient id="gauge-scale" x1="0" y1="45.82" x2="189" y2="45.82" gradientUnits="userSpaceOnUse">
            <stop stopColor="#ff7db2" />
            <stop offset="0.5" stopColor="#ffd561" />
            <stop offset="1" stopColor="#82ff9a" />
          </linearGradient>
        </defs>
        <path
          d="M94.5 17.18C136.91 17.18 171.28 50.51 171.28 91.63H189C189 41.03 146.69 0 94.5 0C42.31 0 0 41.03 0 91.64H17.72C17.72 50.52 52.09 17.18 94.5 17.18Z"
          fill="url(#gauge-scale)"
        />
        <polygon points="94.5,18 88.4,30.2 100.6,30.2" fill={COLORS.lilac} transform={`rotate(${angle} 94.5 91.64)`} />
      </svg>
      <div style={text({ position: 'absolute', left: 0, bottom: -4, width, justifyContent: 'center', fontFamily: FONT_PIXEL, fontSize: 48, color, lineHeight: 1 })}>
        {String(score)}
      </div>
    </div>
  )
}

function VerdictBlock({ report }: { report: WeeklyReport }) {
  const v = { label: VERDICT_LABEL[report.verdict], color: VERDICT_COLOR[report.verdict] }
  return (
    <div style={{ display: 'flex', alignItems: 'center', height: blockHeight({ kind: 'verdict' }, report), padding: '0 40px', gap: 40, backgroundColor: COLORS.panel, border: `2px solid ${COLORS.line}`, margin: '0 40px' }}>
      <Gauge score={report.score} color={v.color} width={280} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1 }}>
        <div style={text({ fontFamily: FONT_PIXEL, fontSize: 64, color: v.color, lineHeight: 1 })}>{v.label}</div>
        <div style={text({ fontSize: report.headline.length > 40 ? 20 : 24, color: COLORS.fgMuted, lineClamp: 3, lineHeight: 1.3 })}>{report.headline}</div>
      </div>
    </div>
  )
}

function StatsBlock({ report }: { report: WeeklyReport }) {
  const s = report.stats
  const cells: Array<[string, number, string, string]> = [
    ['Poll failures', s.pollFailures, s.pollFailures > 0 ? COLORS.pink : COLORS.green, `${s.pollFailureServices} ${s.pollFailureServices === 1 ? 'service' : 'services'}`],
    ['New issues', s.newIssues, s.newIssues > 0 ? COLORS.yellow : COLORS.green, ''],
    ['Resolved', s.resolvedIssues, COLORS.green, ''],
    ['Alerts', s.alertsSent, s.alertsSent > 0 ? COLORS.yellow : COLORS.fg, ''],
  ]
  return (
    <div style={{ display: 'flex', height: blockHeight({ kind: 'stats' }, report), margin: '0 40px', gap: 16 }}>
      {cells.map(([label, n, color, sub]) => (
        <div key={label} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', flex: 1, gap: 6, backgroundColor: COLORS.panel, border: `2px solid ${COLORS.line}` }}>
          <div style={text({ fontFamily: FONT_PIXEL, fontSize: 52, color, lineHeight: 1 })}>{String(n)}</div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, whiteSpace: 'nowrap' }}>
            <div style={text({ fontSize: 22, color: COLORS.fgMuted })}>{label}</div>
            {sub !== '' && <div style={text({ fontSize: 16, color: COLORS.fgMuted })}>{`· ${sub}`}</div>}
          </div>
        </div>
      ))}
    </div>
  )
}

function ServicesBlock({ report }: { report: WeeklyReport }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: blockHeight({ kind: 'services' }, report), margin: '0 40px' }}>
      <SectionTitle label="Services" />
      <div style={{ display: 'flex', flexWrap: 'wrap', width: 1120 }}>
        {report.services.map((s) => (
          <div key={s.name} style={{ ...row, height: LAYOUT.serviceRow, width: 560 }}>
            <Light shape={HEALTH_SHAPE[s.health]} color={HEALTH_COLOR[s.health]} />
            <div style={text({ fontSize: 22, fontWeight: 700, maxWidth: 300, flexShrink: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' })}>{s.name}</div>
            <div style={text({ fontSize: 18, color: HEALTH_COLOR[s.health] })}>{HEALTH_LABEL[s.health]}</div>
            {s.pollFailures > 0 && <div style={text({ fontSize: 18, color: COLORS.pink, flexShrink: 0, whiteSpace: 'nowrap' })}>{`${s.pollFailures} ${s.pollFailures === 1 ? 'failure' : 'failures'} this week`}</div>}
            {s.openIssues > 0 && <div style={text({ fontSize: 18, color: COLORS.fgMuted })}>{`${s.openIssues} open`}</div>}
          </div>
        ))}
      </div>
    </div>
  )
}

function SecurityBlock({ report }: { report: WeeklyReport }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: blockHeight({ kind: 'security' }, report), margin: '0 40px' }}>
      <SectionTitle label="Security" />
      {report.security.map((s) => {
        const f = s.openFindings
        // 明細數量只在非 ok 的服務顯示（spec §6.6）
        const parts = s.status === 'ok' ? [] : (['high', 'medium', 'low'] as FindingSeverity[]).filter((k) => f[k] > 0).map((k) => `${f[k]} ${k}`)
        const never = s.note === 'none'
        const note = s.note === 'stale' ? 'stale data' : ''
        return (
          <div key={s.serviceName} style={row}>
            <Light shape={never ? 'none' : s.status === 'unknown' ? 'unknown' : SECURITY_SHAPE[s.status]} color={never ? COLORS.fgMuted : SECURITY_COLOR[s.status]} />
            <div style={text({ fontSize: 22, fontWeight: 700, width: 240, flexShrink: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' })}>{s.serviceName}</div>
            <div style={text({ fontSize: 18, color: never ? COLORS.fgMuted : SECURITY_COLOR[s.status], flexShrink: 0, whiteSpace: 'nowrap' })}>{never ? 'Not scanned' : SEC_LABEL[s.status]}</div>
            <div style={text({ fontSize: 18, color: COLORS.fgMuted, flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' })}>{[parts.join('／'), note].filter(Boolean).join(' · ')}</div>
          </div>
        )
      })}
    </div>
  )
}

function IssueLine({ r, showReopen }: { r: IssueRow; showReopen: boolean }) {
  const recurring = showReopen && r.reopenCount > 0
  return (
    <div style={row}>
      <div style={{ display: 'flex', width: 52, flexShrink: 0 }}><Badge label={r.severity} color={SEV_COLOR[r.severity]} solid /></div>
      <div style={text({ fontSize: 20, fontWeight: 700, width: 190, flexShrink: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' })}>{r.serviceName}</div>
      <div style={text({ fontSize: 20, color: COLORS.fgMuted, flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' })}>{toOneLine(r.message, 48)}</div>
      {r.acknowledgedBy && <Badge label={r.acknowledgedBy.startsWith('discord:') ? 'ACK' : `ACK · ${toOneLine(r.acknowledgedBy, 12)}`} color={COLORS.lilac} />}
      {recurring && <div style={text({ fontSize: 18, color: COLORS.yellow, flexShrink: 0 })}>{`Reopened ×${r.reopenCount}`}</div>}
      {recurring && <div style={text({ fontSize: 18, color: r.status === 'resolved' ? COLORS.green : COLORS.pink, flexShrink: 0 })}>{r.status === 'resolved' ? 'Resolved again' : 'Still open'}</div>}
      {r.isNew && <Badge label="NEW" color={COLORS.green} solid />}
      <div style={text({ fontFamily: FONT_PIXEL, fontSize: 22, color: COLORS.gold, flexShrink: 0 })}>{`${r.daysOpen}d`}</div>
      <div style={text({ fontFamily: FONT_PIXEL, fontSize: 22, color: COLORS.lilac, flexShrink: 0 })}>{`Total ×${r.count}`}</div>
    </div>
  )
}

function SecurityLine({ r }: { r: SecurityGroupRow }) {
  const parts = (['high', 'medium', 'low'] as FindingSeverity[]).filter((k) => r.counts[k] > 0).map((k) => `${r.counts[k]} ${k}`)
  return (
    <div style={row}>
      <Badge label="SEC" color={COLORS.lilac} />
      <div style={text({ fontSize: 20, flex: 1, overflow: 'hidden', whiteSpace: 'nowrap' })}>{`${r.serviceName}: ${parts.join(' / ')} · oldest ${r.oldestDays}d`}</div>
      {r.isNew && <Badge label="NEW" color={COLORS.green} solid />}
    </div>
  )
}

function ListBlock({ block, report }: { block: Extract<ReportBlock, { kind: 'list' }>; report: WeeklyReport }) {
  const base = block.list === 'longStanding' ? 'Long-standing' : 'Recurring'
  const total = (block.list === 'longStanding' ? report.longStanding : report.recurring).length
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: blockHeight(block, report), margin: '0 40px' }}>
      <SectionTitle label={block.continued ? `${base} (cont.)` : base} count={total} />
      {block.rows.length === 0
        ? <div style={{ ...row }}><div style={text({ fontSize: 20, color: COLORS.fgMuted })}>None this week</div></div>
        : block.rows.map((r: ListRow, i) => (r.kind === 'issue' ? <IssueLine key={i} r={r} showReopen={block.list === 'recurring'} /> : <SecurityLine key={i} r={r} />))}
    </div>
  )
}

function OverflowBlock({ remaining, report }: { remaining: number; report: WeeklyReport }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: blockHeight({ kind: 'overflow', remaining }, report), margin: '0 40px', border: `2px dashed ${COLORS.lineStrong}` }}>
      <div style={text({ fontSize: 20, color: COLORS.yellow })}>{`${remaining} more, see dashboard`}</div>
    </div>
  )
}

export function Block({ block, report }: { block: ReportBlock; report: WeeklyReport }) {
  switch (block.kind) {
    case 'verdict': return <VerdictBlock report={report} />
    case 'stats': return <StatsBlock report={report} />
    case 'services': return <ServicesBlock report={report} />
    case 'security': return <SecurityBlock report={report} />
    case 'list': return <ListBlock block={block} report={report} />
    case 'overflow': return <OverflowBlock remaining={block.remaining} report={report} />
  }
}

export function Footer({ text: t }: { text: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', height: LAYOUT.footer, padding: '0 40px', borderTop: `2px solid ${COLORS.lineStrong}`, backgroundColor: COLORS.sunken }}>
      <div style={text({ fontSize: 20, color: COLORS.fgMuted })}>{t}</div>
    </div>
  )
}
