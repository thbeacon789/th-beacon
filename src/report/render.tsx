// 週報單頁 → PNG（next/og ImageResponse；Node runtime）
import { ImageResponse } from 'next/og'
import type { WeeklyReport } from '@/core/weekly-report'
import { LAYOUT, PAGE_WIDTH, type ReportPage } from '@/core/weekly-report-pages'
import { Block, Footer, Header } from './blocks'
import { getReportFonts } from './fonts'
import { COLORS } from './tokens'

/** 輸出倍率：版面座標不變，PNG 像素為 PAGE_WIDTH × 2 */
export const RENDER_SCALE = 2

const pad2 = (n: number) => String(n).padStart(2, '0')

/** ISO → 台北時間 YYYY-MM-DD HH:mm（UTC+8 無夏令） */
function taipeiStamp(iso: string): string {
  const d = new Date(Date.parse(iso) + 8 * 3600000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

export async function renderReportPage(
  report: WeeklyReport,
  page: ReportPage,
  opts: { dashboardUrl: string | null },
): Promise<Uint8Array> {
  const fonts = await getReportFonts()
  const footer = [`Generated ${taipeiStamp(report.generatedAt)} (Taipei)`, `${page.index + 1}/${page.total}`, opts.dashboardUrl]
    .filter(Boolean)
    .join(' · ')
  const jsx = (
    <div style={{ display: 'flex', width: PAGE_WIDTH * RENDER_SCALE, height: page.height * RENDER_SCALE, backgroundColor: COLORS.bg }}>
      <div style={{ display: 'flex', flexDirection: 'column', width: PAGE_WIDTH, height: page.height, flexShrink: 0, backgroundColor: COLORS.bg, gap: LAYOUT.gap, color: COLORS.fg, transform: `scale(${RENDER_SCALE})`, transformOrigin: 'top left' }}>
        <Header report={report} index={page.index} total={page.total} />
        {page.blocks.map((b, i) => <Block key={i} block={b} report={report} />)}
        <Footer text={footer} />
      </div>
    </div>
  )
  // 版面以 1x 座標排，整頁放大 RENDER_SCALE 倍輸出，提高 Discord 上的清晰度
  const res = new ImageResponse(jsx, { width: PAGE_WIDTH * RENDER_SCALE, height: page.height * RENDER_SCALE, fonts })
  return new Uint8Array(await res.arrayBuffer())
}
