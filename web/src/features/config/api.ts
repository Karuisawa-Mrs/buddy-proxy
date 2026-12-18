import { create } from '@bufbuild/protobuf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  GenerateGatewayAPIKeyRequestSchema,
  GetGatewayAPIKeyRequestSchema,
  ListConfigRequestSchema,
  SetConfigRequestSchema,
  SetGatewayAPIKeyRequestSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { useAdminClient } from '@/features/auth/client-provider'
import { assertOk, describeErrorText } from '@/lib/errors'
import i18n from '@/lib/i18n'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'

export function useConfig() {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.config.all,
    queryFn: () => client.listConfig(create(ListConfigRequestSchema)),
  })
}

/**
 * 改一项配置。clear 为真表示清掉覆盖，回到环境变量或默认值。
 *
 * 服务端用 ok:false 表达「不认识的配置项」，这里翻成异常。
 */
export function useSetConfig() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      key: string
      value: string
      clear: boolean
    }) => {
      const result = await client.setConfig(
        create(SetConfigRequestSchema, {
          key: input.key,
          value: input.value,
          clear: input.clear,
        })
      )
      assertOk(result, i18n.t('config.saveFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: (result) => {
      toast.success(result.message || i18n.t('config.savedAndLive'))
    },
    onSettled: () => {
      // 配置项那一页，和总览里那几个跟配置有关的数。
      invalidateServerData(queryClient, 'config')
    },
  })
}

/** 网关前门的 API KEY。enabled 为假时（表格里没有 REQUIRE_API_KEY）不去请求。 */
export function useGatewayApiKey(enabled = true) {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.config.gatewayApiKey,
    enabled,
    queryFn: () =>
      client.getGatewayAPIKey(create(GetGatewayAPIKeyRequestSchema)),
  })
}

/** 把 API KEY 写进网关。成功后失效配置那一摊（连同 API KEY 这一份）。 */
export function useSetGatewayApiKey() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { apiKey: string }) => {
      const result = await client.setGatewayAPIKey(
        create(SetGatewayAPIKeyRequestSchema, { apiKey: input.apiKey })
      )
      assertOk(result, i18n.t('configPage.apiKeySaveFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: () => {
      toast.success(i18n.t('configPage.apiKeySaved'))
    },
    onSettled: () => {
      invalidateServerData(queryClient, 'config')
    },
  })
}

/** 生成一个候选 API KEY；只回给弹框，不落库。 */
export function useGenerateGatewayApiKey() {
  const client = useAdminClient()
  return useMutation({
    mutationFn: () =>
      client.generateGatewayAPIKey(create(GenerateGatewayAPIKeyRequestSchema)),
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
  })
}
