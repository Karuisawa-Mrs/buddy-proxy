import { create } from '@bufbuild/protobuf'
import { useQuery } from '@tanstack/react-query'
import { ListUpstreamErrorsRequestSchema } from '@/gen/agentfacade/admin/v1/admin_pb'
import { useAdminClient } from '@/features/auth/client-provider'
import { queryKeys } from '@/lib/query-keys'

/**
 * 上游拒绝的统计。
 *
 * 后端已经按次数从多到少排好、并按平台 · 模型 · 错误 · 状态码分了组，
 * 面板不再重排：显示顺序就是服务端那份。limit 上限 200（契约说的）。
 */
export const UPSTREAM_ERRORS_LIMIT = 50

export function useUpstreamErrors(input: {
  window: string
  upstreamStatus?: number
  offset?: number
  limit?: number
}) {
  const client = useAdminClient()
  const limit = input.limit ?? UPSTREAM_ERRORS_LIMIT
  const offset = input.offset ?? 0
  const upstreamStatus = input.upstreamStatus ?? 0
  return useQuery({
    queryKey: queryKeys.upstreamErrors.all(
      input.window,
      upstreamStatus,
      offset,
      limit
    ),
    queryFn: () =>
      client.listUpstreamErrors(
        create(ListUpstreamErrorsRequestSchema, {
          window: input.window,
          limit,
          offset,
          upstreamStatus,
        })
      ),
  })
}
