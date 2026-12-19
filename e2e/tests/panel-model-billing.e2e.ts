// tests/panel-model-billing.e2e.ts — 「自定义模型」弹窗里那行只读的「平台报价 …」。
//
// 实现是 `web/src/features/open-platforms/model-billing.ts` 的 billingLine()：
// 目录里这条模型报了计费就摆一行，写不出来就一个字都不摆。这份用例对着假上游
// 回放一份**编出来的**目录（`test/fixtures/panel-e2e/catalog-models-billing.json`，
// 不是实录），同一个平台里三条模型各占一种情形：
//
//   · billing-probe-priced   输入 8 / 输出 28 / 缓存读 2（每百万 token，美元）；
//   · billing-probe-partial  没有缓存读 → 只有前两项；
//   · billing-probe-unpriced 完全没有报价 → 一个字都不摆。
//
// 最后切回有价的再切回没价的：那行跟着选中项走，不是残留在页面上。
//
// 计费描述符按平台行的**id** 认（`lib/catalog/catalog-billing.ts` 的 `descriptorFor`）。
// 厂商那几族的描述符随它们的 kind 一起没了，还活着的非方言描述符只剩
// `opencode-go` 这一条（一行 kind=openai、自己的 base_url）——所以这一行就叫
// 那个 id。厂商 kind 已经不在了，建平台用的就是 openai。目录那一趟打在假上游的
// `/billing/v1/models` 上（tests/panel-upstream.ts），不碰真上游。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import { adminRpc, dropPlatform, openCataloguedPlatform, rowOf } from './panel.ts';
import { startPanelUpstream } from './panel-upstream.ts';
import {
  ACCOUNT_KEY,
  PARTIAL,
  PRICED,
  UNPRICED,
  enterPanel,
  expectBillingLine,
  expectNoBilling,
  openModels,
  pickModel,
} from './panel-model-dialog.ts';

test('自定义模型（上游报了价）：有价的摆一行、没报价的一个字不摆；那行跟着选中项走', async ({
  app,
  screen,
  browser,
}) => {
  const upstream = await startPanelUpstream();
  upstream.reset();

  // 描述符按行的 id 认：这一行就叫 `opencode-go`（见文件开头）。
  const platform = 'opencode-go';
  const label = 'E2E 计费站';
  try {
    const row = await openCataloguedPlatform(app, screen, browser, {
      id: platform,
      label,
      catalogPath: '/billing/v1',
      accountAlias: '计费一号',
      key: ACCOUNT_KEY,
      modelCount: 3,
    });
    expect(
      upstream.hits.filter((hit) => hit.path === '/billing/v1/models'),
    ).toHaveLength(1);

    const dialog = await openModels(screen, label);

    // ── 三个价都在，单位也在 ──────────────────────────────────────
    await pickModel(screen, dialog, PRICED);
    await expectBillingLine(
      dialog,
      '平台报价',
      '输入 $8 / 输出 $28 / 缓存读 $2 每百万 token',
    );
    const pricedText = (await dialog.textContent()) ?? '';
    expect(pricedText).toContain('$8');
    expect(pricedText).toContain('$28');
    expect(pricedText).toContain('$2');
    expect(pricedText).toContain('每百万 token');
    // 它是只读的一行，不是输入框：计费区默认收起，单价与倍率那几格都还没展开。
    await expect(dialog.getByRole('button', { name: '计费方式' })).toBeVisible();
    await expect(dialog.getByLabel('输入 / 1M Tokens')).toHaveCount(0);
    await expect(dialog.getByLabel('计费倍率')).toHaveCount(0);

    // ── 没报缓存读：就只有前两项 ───────────────────────────────────
    await pickModel(screen, dialog, PARTIAL);
    await expectBillingLine(
      dialog,
      '平台报价',
      '输入 $3 / 输出 $15 每百万 token',
    );
    const partialText = (await dialog.textContent()) ?? '';
    expect(partialText).not.toContain('缓存读');

    // ── 完全没有报价：一个字都不摆 ───────────────────────────────
    await pickModel(screen, dialog, UNPRICED);
    await expectNoBilling(dialog);

    // ── 跟着选中项走：切回有价的，那行回来；再切回没价的，那行消失 ────
    await pickModel(screen, dialog, PRICED);
    await expectBillingLine(dialog, '平台报价', '输入 $8');
    await pickModel(screen, dialog, UNPRICED);
    await expectNoBilling(dialog);

    // ── 网关那一侧的解析也对得上（界面「不摆」不能是「billing 丢了」）──
    // 有价那条带币种与那三个数；没报价那条是缺键（undefined），不是 0。
    const listed = await adminRpc<{
      models?: Array<{
        id: string;
        billing?: {
          unknown?: boolean;
          currency?: string;
          inputPerMillion?: number;
          outputPerMillion?: number;
        };
      }>;
    }>('ListModels', { upstreamId: platform });
    const models = listed.models ?? [];
    const unpriced = models.find((model) => model.id === UNPRICED);
    expect(unpriced?.billing).toBeUndefined();
    const priced = models.find((model) => model.id === PRICED);
    expect(priced?.billing?.currency).toBe('USD');
    expect(priced?.billing?.inputPerMillion).toBe(8);
    expect(priced?.billing?.outputPerMillion).toBe(28);

    await browser.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  } finally {
    await dropPlatform(platform).catch(() => {});
  }
});
