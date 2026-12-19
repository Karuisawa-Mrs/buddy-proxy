import { describe, expect, it } from 'vitest'
import i18n from '@/lib/i18n'
import { CredentialState } from '@/gen/agentfacade/admin/v1/admin_pb'
import {
  CREDENTIAL_STATE_LABELS,
  credentialStatusLabelKey,
} from '@/features/upstreams/state'

/**
 * 凭据状态词只有两份登记：枚举 → 词条，以及字符串 → 枚举。这里把两边的漏项
 * 钉住：新增枚举成员时，这里先红。
 */
const STATES = [
  CredentialState.UNSPECIFIED,
  CredentialState.AUTHENTICATED,
  CredentialState.MISSING,
  CredentialState.EXPIRED,
  CredentialState.ERROR,
  CredentialState.USABLE,
  CredentialState.ANONYMOUS,
]

describe('凭据状态词表', () => {
  it('每个枚举成员都有非空文案', () => {
    for (const state of STATES) {
      expect(CREDENTIAL_STATE_LABELS[state]?.trim()).toBeTruthy()
    }
  })

  it('字符串那套接到枚举：匿名与可用同一条文案', () => {
    expect(credentialStatusLabelKey('authenticated')).toBeTruthy()
    const cases: [string, CredentialState][] = [
      ['usable', CredentialState.USABLE],
      ['ANONYMOUS', CredentialState.ANONYMOUS],
      ['missing', CredentialState.MISSING],
      ['expired', CredentialState.EXPIRED],
      ['error', CredentialState.ERROR],
    ]
    for (const [word, state] of cases) {
      const key = credentialStatusLabelKey(word)
      if (!key) throw new Error(`${word} 没有对应的词条`)
      expect(i18n.t(key)).toBe(CREDENTIAL_STATE_LABELS[state])
    }
  })

  it('认不出的词不编文案', () => {
    expect(credentialStatusLabelKey('revoked')).toBeNull()
    expect(credentialStatusLabelKey('')).toBeNull()
  })
})
