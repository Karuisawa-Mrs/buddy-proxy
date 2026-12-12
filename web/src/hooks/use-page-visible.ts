// web/src/hooks/use-page-visible.ts — 这个标签页现在看得见吗。
//
// 实时刷新靠它省电：标签页看不见的时候不轮询（看不见的页面还在每 5 秒问一次
// 网关，等于白烧电），回到前台再立刻刷一次。
//
// visibilitychange 才是准的：窗口失焦（点别的窗口）不等于看不见，而标签页
// 切走（切到别的标签）才是。

import { useEffect, useState } from 'react'

/** 这个标签页可见吗。没有 DOM 的环境里当作可见。 */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => {
    if (typeof document === 'undefined') return true
    return document.visibilityState !== 'hidden'
  })

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onChange = () => {
      setVisible(document.visibilityState !== 'hidden')
    }
    document.addEventListener('visibilitychange', onChange)
    // 挂上的时候状态可能已经变了（挂载前切走过标签）。
    onChange()
    return () => {
      document.removeEventListener('visibilitychange', onChange)
    }
  }, [])

  return visible
}
