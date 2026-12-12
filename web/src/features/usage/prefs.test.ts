import { beforeEach, describe, expect, it } from 'vitest'
import {
  USAGE_COLUMN_ORDER_KEY,
  USAGE_LIVE_REFRESH_KEY,
  moveColumn,
  normalizeColumnOrder,
  readColumnOrder,
  readLiveRefresh,
  writeColumnOrder,
  writeLiveRefresh,
} from '@/features/usage/prefs'

const KNOWN = ['ts', 'model', 'cached', 'status']

describe('用量页的本地偏好', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('没存过就用默认顺序', () => {
    expect(readColumnOrder()).toBeNull()
    expect(normalizeColumnOrder(null, KNOWN)).toEqual(KNOWN)
  })

  it('存下来的顺序照用', () => {
    writeColumnOrder(['status', 'ts', 'model', 'cached'])
    expect(readColumnOrder()).toEqual(['status', 'ts', 'model', 'cached'])
  })

  it('不认识的列丢掉，新加的列补在后面', () => {
    // 面板降过版：多了一列它不认识的。
    expect(normalizeColumnOrder(['status', 'gone', 'ts'], KNOWN)).toEqual([
      'status',
      'ts',
      'model',
      'cached',
    ])
    // 面板升过版：少了两列。
    expect(normalizeColumnOrder(['cached'], KNOWN)).toEqual([
      'cached',
      'ts',
      'model',
      'status',
    ])
  })

  it('重复的列只留一个', () => {
    expect(normalizeColumnOrder(['ts', 'ts', 'model'], KNOWN)).toEqual([
      'ts',
      'model',
      'cached',
      'status',
    ])
  })

  it('挪列：往后挪', () => {
    expect(moveColumn(KNOWN, 0, 2)).toEqual(['model', 'cached', 'ts', 'status'])
  })

  it('挪列：往前挪', () => {
    expect(moveColumn(KNOWN, 3, 1)).toEqual(['ts', 'status', 'model', 'cached'])
  })

  it('挪列：越界与原地不动都不改', () => {
    expect(moveColumn(KNOWN, 1, 1)).toEqual(KNOWN)
    expect(moveColumn(KNOWN, -1, 2)).toEqual(KNOWN)
    expect(moveColumn(KNOWN, 0, 99)).toEqual(KNOWN)
  })

  it('实时刷新默认开着，关掉之后记下来', () => {
    expect(readLiveRefresh()).toBe(true)
    writeLiveRefresh(false)
    expect(localStorage.getItem(USAGE_LIVE_REFRESH_KEY)).toBe('off')
    expect(readLiveRefresh()).toBe(false)
    writeLiveRefresh(true)
    expect(readLiveRefresh()).toBe(true)
  })

  it('存坏了的列顺序不把页面带崩', () => {
    localStorage.setItem(USAGE_COLUMN_ORDER_KEY, 'not json')
    expect(readColumnOrder()).toBeNull()
  })
})
