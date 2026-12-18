import { describe, it, expect } from 'vitest'
import { describeStatusActor } from '@/core/status-history'

describe('describeStatusActor', () => {
  it('email 原樣顯示', () => {
    expect(describeStatusActor('issue', { actor: 'a@x.com', to: 'ignored' })).toBe('a@x.com')
    expect(describeStatusActor('finding', { actor: 'a@x.com', to: 'resolved' })).toBe('a@x.com')
  })
  it('Discord 按鈕操作者顯示為 Discord 使用者與 ID', () => {
    expect(describeStatusActor('issue', { actor: 'discord:123456', to: 'acknowledged' })).toBe('Discord 使用者 123456')
  })
  it('issue 的系統轉換依去向說明原因', () => {
    expect(describeStatusActor('issue', { actor: null, to: 'open' })).toBe('系統（錯誤復發）')
    expect(describeStatusActor('issue', { actor: null, to: 'resolved' })).toBe('系統（自動恢復）')
    expect(describeStatusActor('issue', { actor: null, to: 'ignored' })).toBe('系統')
  })
  it('資安發現的系統轉換依去向說明原因', () => {
    expect(describeStatusActor('finding', { actor: null, to: 'open' })).toBe('系統（掃描再次發現）')
    expect(describeStatusActor('finding', { actor: null, to: 'resolved' })).toBe('系統（掃描未再出現）')
  })
  it("資安發現欄位裡的 'system' 字串等同系統", () => {
    expect(describeStatusActor('finding', { actor: 'system', to: 'open' })).toBe('系統（掃描再次發現）')
  })
})
