import { createFileRoute } from '@tanstack/react-router'
import { UpstreamErrorsPage } from '@/features/upstream-errors'

/**
 * 时间窗写在 URL 里：刷新和分享链接都保得住状态。
 */
export const Route = createFileRoute('/_authenticated/errors')({
  validateSearch: (search: Record<string, unknown>) => ({
    window:
      search.window === undefined || search.window === null
        ? undefined
        : String(search.window),
  }),
  component: UpstreamErrorsPage,
})
