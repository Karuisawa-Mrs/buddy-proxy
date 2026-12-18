import { createFileRoute } from '@tanstack/react-router'
import { UpstreamErrorsPage } from '@/features/upstream-errors'

/**
 * 时间窗、状态码筛选与分页偏移都写在 URL 里：刷新和分享链接都保得住状态。
 */
export const Route = createFileRoute('/_authenticated/errors')({
  validateSearch: (search: Record<string, unknown>) => {
    const status = Number(search.status)
    const offset = Number(search.offset)
    return {
      window:
        search.window === undefined || search.window === null
          ? undefined
          : String(search.window),
      status:
        Number.isInteger(status) && status > 0 ? status : undefined,
      offset:
        Number.isInteger(offset) && offset > 0 ? offset : undefined,
    }
  },
  component: UpstreamErrorsPage,
})
