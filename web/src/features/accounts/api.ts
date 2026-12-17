import { create } from '@bufbuild/protobuf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AddAccountRequestSchema,
  DeleteAccountRequestSchema,
  ListCredentialsRequestSchema,
  SetProviderKeysRequestSchema,
  TestCredentialRequestSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { useAdminClient } from '@/features/auth/client-provider'
import { assertOk, describeErrorText } from '@/lib/errors'
import i18n from '@/lib/i18n'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'

/** 账号那份答复的查询键。键本身在 `lib/query-keys.ts` 里。 */
export const accountKeys = queryKeys.accounts

/**
 * 某个账号名下的凭据。
 *
 * 空串表示「全部账号的凭据」，但页面没选账号时不该发这个请求 —— 所以
 * enabled 只在真的选了账号时才为真。
 */
export function useCredentials(accountId: string) {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.accounts.credentials(accountId),
    queryFn: () =>
      client.listCredentials(create(ListCredentialsRequestSchema, { accountId })),
    enabled: accountId !== '',
  })
}

/**
 * 全部账号的凭据。
 *
 * 平台页展开时一次拉齐，按 accountId 分回各账号：登录按钮的显隐要看这个
 * 账号有没有可用的插件登录会话（kind=session），不能只看推理 key 的状态 ——
 * 二者是解耦的。空 accountId 在契约里就是「全部账号的凭据」。
 */
export function useAllCredentials() {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.accounts.credentials(''),
    queryFn: () =>
      client.listCredentials(create(ListCredentialsRequestSchema, { accountId: '' })),
  })
}

/** 试一个凭据还能不能用。 */
export function useTestCredential() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { credentialId: string }) => {
      const result = await client.testCredential(
        create(TestCredentialRequestSchema, {
          credentialId: input.credentialId,
        })
      )
      assertOk(result, i18n.t('accounts.credentialUnusable'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: (result) => {
      toast.success(result.message || i18n.t('accounts.credentialStillWorks'))
    },
    onSettled: () => {
      // 试一条凭据会改它的状态（能用/不能用），账号那一行跟着变。
      invalidateServerData(queryClient, 'credentials')
    },
  })
}

/**
 * 写一个账号的 API Key 列表。
 *
 * key 挂在账号上（一个账号一份凭据），所以这里带的是账号行 id。契约里的字段名
 * 还叫 upstream_id —— 账号就是 provider 表里那一行，语义是同一处。
 */
export function useSetProviderKeys() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { accountId: string; keys: string[] }) => {
      // 失败是一次 Connect 错误（SetProviderKeys 没有 ok / message 两格）。
      return await client.setProviderKeys(
        create(SetProviderKeysRequestSchema, {
          upstreamId: input.accountId,
          keys: input.keys,
        })
      )
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: () => {
      toast.success(i18n.t('accounts.keysWritten'))
    },
    onSettled: () => {
      // 写进去的是凭据：条数、能不能用都变了，账号那一行与平台那份答复跟着变。
      invalidateServerData(queryClient, 'credentials')
    },
  })
}

/**
 * 新增一个开放平台账号并写入凭据（同一单里按顺序调现有接口）。
 *
 * AddAccount 后紧跟 SetProviderKeys，两步都成功才让列表重取：避免先冒出一行
 * 没有凭据的空账号。key 写失败时把刚建的账号删掉，不留空行占位。
 */
export function useCreateAccountWithKeys() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      platform: string
      alias?: string
      keys: string[]
    }) => {
      const account = await client.addAccount(
        create(AddAccountRequestSchema, {
          platform: input.platform,
          alias: input.alias ?? '',
        })
      )
      try {
        await client.setProviderKeys(
          create(SetProviderKeysRequestSchema, {
            upstreamId: account.id,
            keys: input.keys,
          })
        )
      } catch (error) {
        try {
          await client.deleteAccount(
            create(DeleteAccountRequestSchema, { id: account.id })
          )
        } catch {
          // 清理失败不遮住写 key 的原始错误；列表重取后还能看到这一行。
        }
        throw error
      }
      return account
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: () => {
      toast.success(i18n.t('upstreams.added'))
    },
    onSettled: () => {
      invalidateServerData(queryClient, 'accounts', 'credentials')
    },
  })
}
