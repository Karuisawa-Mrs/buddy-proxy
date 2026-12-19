// tests/panel-errors.e2e.ts — 报错页的端到端：那一行是网关真的转发失败留下的。
//
// 用户说的那条链路，一步不少：
//
//   面板上有一个开放平台 + 账号 + 主路由模型 → 客户端用那个模型发请求 → 假上游
//   回 403 + RegionError 正文 → 网关把它记进 usage_event（ok=0、upstream_status
//   =403、正文截前 400 字）→ 打开 /errors，页面上能看到这一行。
//
// 「真的到了上游」由假上游的 hits 作证；报错表里那一行按状态码筛选：
// 正文是 RegionError 那段（不含凭据话术），次数是发过的请求数（2 次），
// 状态是 403；点状态筛选那一档只看 403，再切回全部。
//
// 整个运行里网关与数据库是同一个实例，所以收尾把自己加的平台、账号、主路由模型
// 删掉；开关 reset，不给后面的用例留下一个会答 403 的假上游。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  addAccount,
  adminRpc,
  ACCOUNT_KEY,
  clientChat,
  dropPlatform,
  login,
  seedPlatform,
  setAccountKey,
} from './panel.ts';
import { openRegionErrorControl, startPanelUpstream, UPSTREAM_BASE } from './panel-upstream.ts';

const PLATFORM = 'e2e-errors';
const MODEL_ID = 'e2e-errors-model';
const UPSTREAM_MODEL = 'fake-model-region';


/** 报错表里这一个平台 · 模型的行。 */
function rowOf(screen: Screen): Locator {
  return screen
    .getByRole('row')
    .filter({ hasText: PLATFORM })
    .filter({ hasText: UPSTREAM_MODEL });
}


test('报错页：真转发失败的一行——正文、次数、状态码都来自那次失败；按状态码筛选能筛、能回全部', async ({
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
      const answer = await clientChat({ model: MODEL_ID, content: 'say ok' });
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

    // 进错误统计页（侧栏那一条，不是直跳 URL：用户看到的入口就是它）。
    await app.open();
    await login(screen);
    await screen.getByRole('link', { name: '错误统计' }).click();
    await expect(screen.getByRole('heading', { name: '错误统计' })).toBeVisible();

    // 表里有这个平台 + 模型的一行；两发同一模型，是一行、次数 2。
    const row = rowOf(screen);
    await expect(row).toHaveCount(1);
    const cells = row.getByRole('cell');
    await expect(cells.nth(0)).toHaveText(PLATFORM);
    await expect(cells.nth(1)).toHaveText(UPSTREAM_MODEL);
    await expect(cells.nth(2)).toContainText('RegionError');
    await expect(cells.nth(2)).toContainText('This model is not available in your country');
    await expect(cells.nth(3)).toHaveText('403');
    await expect(cells.nth(4)).toHaveText('2');

    // 按状态码筛选：点 403 那一档只看 403；每一行的状态格都是 403。
    const filter = screen.getByRole('radiogroup', { name: '按状态码筛选' });
    const status403 = filter.getByRole('radio', { name: /403/ });
    await expect(status403).toHaveAttribute('aria-checked', 'false');
    await status403.click();
    await expect(status403).toHaveAttribute('aria-checked', 'true');
    const bodyRows = screen.getByRole('table').getByRole('rowgroup').last().getByRole('row');
    const rowCount = await bodyRows.count();
    expect(rowCount).toBeGreaterThan(0);
    for (let index = 0; index < rowCount; index += 1) {
      await expect(bodyRows.nth(index).getByRole('cell').nth(3)).toHaveText('403');
    }
    await expect(rowOf(screen)).toHaveCount(1);

    // 切回全部：我们的行照旧在。
    const all = filter.getByRole('radio', { name: '全部' });
    await all.click();
    await expect(all).toHaveAttribute('aria-checked', 'true');
    await expect(rowOf(screen)).toHaveCount(1);
  } finally {
    openRegionErrorControl.reset();
    await adminRpc('DeletePublishedModel', { id: MODEL_ID }).catch(() => {});
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await dropPlatform(PLATFORM).catch(() => {});
  }
});

