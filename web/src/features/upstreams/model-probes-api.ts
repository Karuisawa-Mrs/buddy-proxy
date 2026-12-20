import { create } from '@bufbuild/protobuf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  GetModelProbeStatusRequestSchema,
  RunModelProbesRequestSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { useAdminClient } from '@/features/auth/client-provider'
import { describeErrorText } from '@/lib/errors'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'
import i18n from '@/lib/i18n'

export const modelProbeKeys = queryKeys.modelProbes

/**
 * Latest real-inference availability results. Poll while the server reports a
 * sweep, and also while this page's manual unary call is still pending: the
 * RPC only returns after the whole sweep, so the cached `running` flag would
 * otherwise stay false for the entire manual run.
 */
export function useModelProbeStatus(locallyRunning = false) {
  const client = useAdminClient()
  return useQuery({
    queryKey: modelProbeKeys.all,
    queryFn: () =>
      client.getModelProbeStatus(
        create(GetModelProbeStatusRequestSchema, {})
      ),
    refetchInterval: (query) =>
      locallyRunning || query.state.data?.running ? 3000 : false,
  })
}

export function useRunModelProbes() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { platformId?: string } = {}) =>
      client.runModelProbes(
        create(RunModelProbesRequestSchema, {
          platformId: input.platformId ?? '',
        })
      ),
    onSuccess: (result) => {
      if (result.ok) toast.success(result.message)
      else toast.error(result.message || i18n.t('upstreams.modelProbeFailed'))
    },
    onError: (error) => toast.error(describeErrorText(error, i18n.t)),
    onSettled: () => {
      invalidateServerData(queryClient, 'modelProbes', 'platforms')
    },
  })
}
