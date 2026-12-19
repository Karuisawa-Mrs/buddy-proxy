// tests/panel-errors.e2e.ts — 报错页的端到端：那一行是网关真的转发失败留下的。
//
// 用户说的那条链路，一步不少：
//
//   面板上有一个开放平台 + 账号 + 主路由模型 → 客户端用那个模型发请求 → 假上游
//   回 403 + RegionError 正文 → 网关把它记进 usage_event（ok=0、upstream_status
//   =403、正文截前 400 字）→ 打开 /errors，页面上能看到这一行。
//
// 「真的到了上游」由假上游的 hits 作证；「归类对不对」「窗口/过滤生不生效」读的
// 都是页面：归类显示中文「地区不可用」（不是机器名 region，也不是「凭据被拒」），
// 正文是 RegionError 那段，次数是发过的请求数（2 次），点归类卡过滤、再点取消。
//
// 整个运行里网关与数据库是同一个实例，所以收尾把自己加的平台、账号、主路由模型
// 删掉；开关 reset，不给后面的用例留下一个会答 403 的假上游。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  BASE,
  addAccount,
  adminRpc,
  dropPlatform,
  login,
  seedPlatform,
  setAccountKey,
} from './panel.ts';
import { openRegionErrorControl, startPanelUpstream, UPSTREAM_BASE } from './panel-upstream.ts';

const PLATFORM = 'e2e-errors';
const MODEL_ID = 'e2e-errors-model';
const UPSTREAM_MODEL = 'fake-model-region';
const ACCOUNT_KEY = 'sk-E2E-TESTONLY-0002'; // privacy:allow — 编造的样例


/** 报错表里这一个平台 · 模型的行。 */
function rowOf(screen: Screen): Locator {
  return screen
    .getByRole('row')
    .filter({ hasText: PLATFORM })
    .filter({ hasText: UPSTREAM_MODEL });
}

/** 客户端用主路由模型发一次请求：走的不是接口塞数据，是网关真的转发。 */
async function sendClientRequest(): Promise<Response> {
  return await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL_ID,
      messages: [{ role: 'user', content: 'say ok' }],
    }),
  });
}

test('报错页：真转发失败的一行——归类、正文、次数、状态码都来自那次失败；归类卡能筛、能取消', async ({
  app,
  screen,
}) => {
  const upstream = await startPanelUpstream();
  let account = '';
  try {
    // 平台 + 账号 + 主路由模型：目标指向假上游（网关按平台行的地址去连）。
    await seedPlatform({
      id: PLATFORM,
      label: 'E2E 报错站',
      kind: 'openai',
      baseUrl: `${UPSTREAM_BASE}/v1`,
    });
    account = await addAccount(PLATFORM, '报错一号');
    await setAccountKey(account, ACCOUNT_KEY);
    await adminRpc('SavePublishedModel', {
      model: {
        id: MODEL_ID,
        displayName: 'E2E 报错模型',
        enabled: true,
        published: true,
        strategy: 'single',
        targets: [
          {
            groupName: PLATFORM,
            upstreamModel: UPSTREAM_MODEL,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });

    // 打开开关，发两次同一个模型的请求：每次都真的打到假上游、真的失败。
    openRegionErrorControl.enabled = true;
    for (const expected of [1, 2]) {
      const answer = await sendClientRequest();
      // 客户端拿到的是一个失败答复（网关把上游的 403 包成自己的失败码）；
      // 那次失败本身留给下面的两处断言去钉：hits 里的一次真转发、页面上的 403。
      expect(answer.status).toBeGreaterThanOrEqual(400);
      // 请求真的出了网关、到了上游，问的是目标模型名。
      const calls = upstream.hits.filter((hit) =>
        hit.path.endsWith('/chat/completions'),
      );
      expect(calls).toHaveLength(expected);
      expect(calls[calls.length - 1]?.model).toBe(UPSTREAM_MODEL);
    }

    // 进报错页（侧栏那一条，不是直跳 URL：用户看到的入口就是它）。
    await app.open();
    await login(screen);
    await screen.getByRole('link', { name: '报错' }).click();
    await expect(screen.getByRole('heading', { name: '报错' })).toBeVisible();

    // 表里有这个平台 + 模型的一行；两发同一模型，是一行、次数 2。
    const row = rowOf(screen);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('地区不可用');
    await expect(row).toContainText('RegionError');
    await expect(row).toContainText('This model is not available in your country');
    await expect(row).not.toContainText('凭据被拒');
    // 归类格摆的是中文标签，不是机器名 region（机器名混进正文不算数：整格
    // 的文本必须是「地区不可用」）。
    await expect(row.getByText('地区不可用', { exact: true })).toHaveCount(1);
    await expect(row).toContainText('403');
    await expect(row).toContainText('2');

    // 归类卡是用户点的那块：卡上有「地区不可用」与合计 2。
    const regionCard = screen.getByRole('button', { name: /地区不可用/ });
    await expect(regionCard).toContainText('2');
    await expect(regionCard).toHaveAttribute('aria-pressed', 'false');

    // 点卡片：只看这个归类 —— 表里每一行的归类格都是「地区不可用」，
    // 我们的行还在，机器名 region 一个都摆不出来。
    await regionCard.click();
    await expect(regionCard).toHaveAttribute('aria-pressed', 'true');
    // 只看表体那些行（第一个 rowgroup 是表头）：每一行的归类格都是
    // 「地区不可用」，我们的行还在，别的归类一条都不剩。
    const bodyRows = screen.getByRole('table').getByRole('rowgroup').last().getByRole('row');
    const rowCount = await bodyRows.count();
    expect(rowCount).toBeGreaterThan(0);
    for (let index = 0; index < rowCount; index += 1) {
      await expect(bodyRows.nth(index).filter({ hasText: '地区不可用' })).toHaveCount(1);
      await expect(bodyRows.nth(index)).not.toContainText('凭据被拒');
    }
    await expect(rowOf(screen)).toHaveCount(1);

    // 再点一次：取消过滤，我们的行照旧在（页面回到全量）。
    await regionCard.click();
    await expect(regionCard).toHaveAttribute('aria-pressed', 'false');
    await expect(rowOf(screen)).toHaveCount(1);
  } finally {
    openRegionErrorControl.reset();
    await adminRpc('DeletePublishedModel', { id: MODEL_ID }).catch(() => {});
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await dropPlatform(PLATFORM).catch(() => {});
  }
});

