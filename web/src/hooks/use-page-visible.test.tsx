import { afterEach, describe, expect, it } from 'vitest'
import { act, render } from '@testing-library/react'
import { usePageVisible } from '@/hooks/use-page-visible'

/**
 * 实时刷新靠这个判断省电：标签页看不见的时候不轮询。
 */
describe('标签页可见性', () => {
  // 改过 document.visibilityState：用完还原，别影响别的用例。
  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    })
  })

  it('一开始是可见的', () => {
    const seen: boolean[] = []
    function Probe() {
      seen.push(usePageVisible())
      return null
    }
    render(<Probe />)
    expect(seen[seen.length - 1]).toBe(true)
  })

  it('切走之后变成不可见，再切回来又变可见', () => {
    const seen: boolean[] = []
    function Probe() {
      seen.push(usePageVisible())
      return null
    }
    render(<Probe />)
    expect(seen[seen.length - 1]).toBe(true)

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(seen[seen.length - 1]).toBe(false)

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(seen[seen.length - 1]).toBe(true)
  })
})
