import { create } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  GetModelProbeStatusResponseSchema,
  ModelProbeAccountSchema,
  ModelProbeEntrySchema,
  ModelProbeState,
  RunModelProbesResponseSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { ModelProbePanel } from '@/features/upstreams/model-probe-panel'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), {
    error: toastError,
    success: toastSuccess,
  }),
  Toaster: () => null,
}))

function status(running = false) {
  return create(GetModelProbeStatusResponseSchema, {
    lastRunAtMs: BigInt(Date.now()),
    running,
    accounts: [
      create(ModelProbeAccountSchema, {
        upstreamId: 'synthetic-account',
        platform: 'synthetic-platform',
        kind: 'doubaowork',
        label: '合成账号',
        checkedAtMs: BigInt(Date.now()),
        durationMs: 10n,
        models: [
          create(ModelProbeEntrySchema, {
            modelId: 'm-good',
            state: ModelProbeState.MODEL_PROBE_AVAILABLE,
            reason: 'responded',
          }),
          create(ModelProbeEntrySchema, {
            modelId: 'm-bad',
            state: ModelProbeState.MODEL_PROBE_UNAVAILABLE,
            reason: 'model_unavailable',
          }),
          create(ModelProbeEntrySchema, {
            modelId: 'm-unknown',
            state: ModelProbeState.MODEL_PROBE_UNKNOWN,
            reason: 'rate_limited',
          }),
        ],
      }),
    ],
  })
}

describe('可用模型探测', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
  })

  it('把可用、不可用、未确定分开显示，并列出只被明确拒绝的模型', async () => {
    const client = mockAdminClient({
      GetModelProbeStatus: () => status(),
      RunModelProbes: () => create(RunModelProbesResponseSchema, {}),
    })
    renderWithClient({ client, children: <ModelProbePanel /> })

    expect(await screen.findByText('可用 1')).toBeInTheDocument()
    expect(screen.getByText('不可用 1')).toBeInTheDocument()
    expect(screen.getByText('未确定 1')).toBeInTheDocument()
    expect(screen.getByText('本账号不可用：m-bad')).toBeInTheDocument()
    expect(screen.queryByText(/m-(good|unknown)/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '立即探测' })).toBeEnabled()
  })

  it('手动探测期间禁用按钮，完成后提示服务端结果', async () => {
    let release!: (value: any) => void
    const pending = new Promise<any>((resolve) => {
      release = resolve
    })
    let calls = 0
    const client = mockAdminClient({
      GetModelProbeStatus: () => status(),
      RunModelProbes: (input) => {
        calls += 1
        expect(input.platformId ?? '').toBe('')
        return pending
      },
    })
    const user = userEvent.setup({ delay: null })
    renderWithClient({ client, children: <ModelProbePanel /> })

    const button = await screen.findByRole('button', { name: '立即探测' })
    await user.click(button)
    const running = await screen.findByRole('button', { name: '探测中…' })
    expect(running).toBeDisabled()
    await user.click(running)
    expect(calls).toBe(1)

    release(create(RunModelProbesResponseSchema, { ok: true, message: '合成探测完成', probed: 3 }))
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('合成探测完成'))
    expect(toastError).not.toHaveBeenCalled()
  })

  it('后台探测时每 3 秒取一次状态，结束后停止轮询', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const client = mockAdminClient({
        GetModelProbeStatus: () => {
          calls += 1
          return status(calls === 1)
        },
        RunModelProbes: () => create(RunModelProbesResponseSchema, {}),
      })
      renderWithClient({ client, children: <ModelProbePanel /> })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(calls).toBe(1)
      expect(
        screen.getByText('后台探测进行中，结果会逐项更新。')
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '探测中…' })).toBeDisabled()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
        // React Query notifies observers on a zero-delay scheduler tick.
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(calls).toBe(2)
      expect(
        screen.queryByText('后台探测进行中，结果会逐项更新。')
      ).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '立即探测' })).toBeEnabled()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000)
      })
      expect(calls).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('首次手动探测会立即轮询同一轮的后端状态，阻塞的 RPC 完成前也能看到阶段结果', async () => {
    vi.useFakeTimers()
    try {
      let release!: (value: any) => void
      const pending = new Promise<any>((resolve) => {
        release = resolve
      })
      let calls = 0
      let backendRunning = false
      const client = mockAdminClient({
        GetModelProbeStatus: () => {
          calls += 1
          return create(GetModelProbeStatusResponseSchema, {
            lastRunAtMs: 0n,
            running: backendRunning,
            accounts: [],
          })
        },
        RunModelProbes: () => {
          backendRunning = true
          return pending
        },
      })
      renderWithClient({ client, children: <ModelProbePanel /> })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(calls).toBe(1)
      expect(screen.getByText(/尚未探测/)).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '立即探测' }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(screen.getByRole('button', { name: '探测中…' })).toBeDisabled()
      expect(screen.getByText('正在开始探测，结果会逐步显示…')).toBeInTheDocument()
      expect(calls).toBe(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(calls).toBe(2)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      expect(calls).toBe(3)

      backendRunning = false
      await act(async () => {
        release(create(RunModelProbesResponseSchema, { ok: true, message: '合成探测完成', probed: 0 }))
        await vi.advanceTimersByTimeAsync(1)
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(toastSuccess).toHaveBeenCalledWith('合成探测完成')
      expect(screen.getByRole('button', { name: '立即探测' })).toBeEnabled()
      const settledCalls = calls
      expect(settledCalls).toBeGreaterThanOrEqual(4)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000)
      })
      expect(calls).toBe(settledCalls)
    } finally {
      vi.useRealTimers()
    }
  })
})
