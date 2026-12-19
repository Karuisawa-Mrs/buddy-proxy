// tests/panel-model-levels.e2e.ts — 「可选档位」那一块的多选下拉。
//
// 面板现在的形态（web/src/features/open-platforms/models-dialog.tsx 的 ModelFields +
// 共享组件 web/src/components/model-levels-field.tsx）：
//
//   · 「可选档位」是一个按钮（`button[aria-label="可选档位"]`），按钮正文就是现在选着的
//     那几档，按固定顺序用逗号连着（一档都没有时是 `—`）；
//   · 点开是固定七档的复选菜单（off / minimal / low / medium / high / xhigh / max），
//     每档一项 `menuitemcheckbox`，`aria-checked` 说的是选没选着；菜单开着点一项不会
//     收起，可以连着勾几档；
//   · 目录里报的档位默认选着；人工改过的档位写回 `effort_options`，顺序固定按上面那七档；
//   · 「是否支持 thinking」不是「档位可选」时，整个按钮灰着不可展开，但仍在原地。
//
// 四条用例：
//
//   1. 目录报了档位的模型：默认选着目录那三档；勾掉一档、再勾上一档，关菜单后按钮
//      正文跟着走；存下去按固定顺序；重开仍是它；
//   2. 目录没报档位的模型：选「档位可选」后一档都没有，保存被拦；自己勾上一档就能存；
//   3. 「不支持 thinking」：档位按钮还在但灰着，菜单打不开；
//   4. 档位可选却一档都没留：保存禁用，报错指名那一格；再勾回一档恢复可存。
//
// 目录那份答复由假上游回放：带档位的那一份不是实录，真录到的那份里没有一个模型
// 报档位（见 `tests/panel-upstream.ts` 里 `/efforts/v1/models` 那一段）。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  ACCOUNT_KEY,
  LARGE,
  LEVEL_OPTIONS,
  PLAIN,
  closeLevels,
  enterPanel,
  levelItem,
  levelTrigger,
  openLevels,
  openModels,
  pickModel,
  pickOption,
  rowOf,
  savedOverride,
} from './panel-model-dialog.ts';
import {
  addAccount,
  adminRpc,
  dropPlatform,
  openCataloguedPlatform,
  seedPlatform,
  setAccountKey,
} from './panel.ts';
import { UPSTREAM_BASE, readFixture, startPanelUpstream } from './panel-upstream.ts';


/** 那份目录里的模型条数（面板行上「N 个模型」那个 N）。 */
function plainCatalogSize(): number {
  const fixture = readFixture('catalog-models');
  const body = JSON.parse(fixture.body) as { data?: unknown[] };
  return (body.data ?? []).length;
}


test('档位（目录报了）：默认选中三档，勾掉一档再勾一档，存下去按固定顺序，重开仍是它', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-levels-tiers';
  const label = 'E2E 档位站';
  try {
    // 平台 + 账号 + key，再把目录拉进面板：这一颗数据来自假上游那份答复，
    // 不是面板自己编的。
    const row = await openCataloguedPlatform(app, screen, browser, {
      id: platform,
      label,
      catalogPath: '/efforts/v1',
      accountAlias: '档位一号',
      key: ACCOUNT_KEY,
      modelCount: 2,
    });

    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, LARGE);

    // 目录报了三档：面板直接摆成「档位可选」，按钮正文就是那三档。
    await expect(dialog.getByRole('combobox', { name: '是否支持 thinking' })).toContainText(
      '档位可选',
    );
    const trigger = levelTrigger(dialog);
    await expect(trigger).toBeEnabled();
    await expect(trigger).toContainText('low, medium, high');

    // 七档固定都在：目录报的三档选着，别的四档没有勾。
    await openLevels(screen, dialog);
    for (const level of LEVEL_OPTIONS) {
      await expect(levelItem(screen, level)).toBeVisible();
    }
    for (const level of ['low', 'medium', 'high']) {
      await expect(levelItem(screen, level)).toHaveAttribute('aria-checked', 'true');
    }
    for (const level of ['off', 'minimal', 'xhigh', 'max']) {
      await expect(levelItem(screen, level)).toHaveAttribute('aria-checked', 'false');
    }

    // 勾掉一档：它不再是选着的。
    await levelItem(screen, 'high').click();
    await expect(levelItem(screen, 'high')).toHaveAttribute('aria-checked', 'false');
    // 勾上目录没报的那一档：再勾掉一次，确认能来回改。
    await levelItem(screen, 'xhigh').click();
    await expect(levelItem(screen, 'xhigh')).toHaveAttribute('aria-checked', 'true');
    await levelItem(screen, 'xhigh').click();
    await expect(levelItem(screen, 'xhigh')).toHaveAttribute('aria-checked', 'false');
    await levelItem(screen, 'xhigh').click();
    await expect(levelItem(screen, 'xhigh')).toHaveAttribute('aria-checked', 'true');
    await closeLevels(screen, browser);
    await expect(trigger).toContainText('low, medium, xhigh');

    // 存下去：写回的是勾着的那三档，按固定档位顺序排。
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    const mine = await savedOverride(platform, LARGE);
    expect(mine).toBeTruthy();
    expect(mine?.effortOptions?.levels).toEqual(['low', 'medium', 'xhigh']);

    // 重开弹窗：仍是它。
    const again = await openModels(screen, label);
    await pickModel(screen, again, LARGE);
    const triggerAgain = levelTrigger(again);
    await expect(triggerAgain).toContainText('low, medium, xhigh');
    await openLevels(screen, again);
    for (const level of ['low', 'medium', 'xhigh']) {
      await expect(levelItem(screen, level)).toHaveAttribute('aria-checked', 'true');
    }
    await expect(levelItem(screen, 'high')).toHaveAttribute('aria-checked', 'false');
    await closeLevels(screen, browser);
  } finally {
    await adminRpc('DeleteModelOverride', { platformId: platform, modelId: LARGE }).catch(
      () => {},
    );
    await dropPlatform(platform).catch(() => {});
  }
});

test('档位（目录没报）：照样能自己勾档位，也能勾掉 —— 手改之后不能增删的老问题', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-levels-plain';
  const label = 'E2E 无档位站';
  try {
    // 这条路由回放的是那份没报档位的目录：模型在，但一档都没报。
    const row = await openCataloguedPlatform(app, screen, browser, {
      id: platform,
      label,
      catalogPath: '/v1',
      accountAlias: '无档位一号',
      key: ACCOUNT_KEY,
      modelCount: plainCatalogSize(),
    });

    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, PLAIN);
    await pickOption(
      screen,
      dialog.getByRole('combobox', { name: '是否支持 thinking' }),
      '档位可选',
    );

    // 目录一档都没报：按钮正文是 —，一档都没选。
    const trigger = levelTrigger(dialog);
    await expect(trigger).toBeEnabled();
    await expect(trigger).toContainText('—');
    // 一档都没留：保存是禁用的（这是「至少留一档」那条校验）。
    await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();

    // 自己勾上一档：按钮正文换成它，并且能存。
    await openLevels(screen, dialog);
    await levelItem(screen, 'xhigh').click();
    await expect(levelItem(screen, 'xhigh')).toHaveAttribute('aria-checked', 'true');
    await closeLevels(screen, browser);
    await expect(trigger).toContainText('xhigh');
    await expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();

    // 存下去：那一档写回服务端，同时「档位可选」写成支持 thinking。
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    const mine = await savedOverride(platform, PLAIN);
    expect(mine).toBeTruthy();
    expect(mine?.reasoning).toBe(true);
    expect(mine?.effortOptions?.levels).toEqual(['xhigh']);

    // 重开弹窗：那一档还勾着。
    const again = await openModels(screen, label);
    await pickModel(screen, again, PLAIN);
    await expect(levelTrigger(again)).toContainText('xhigh');
    await openLevels(screen, again);
    await expect(levelItem(screen, 'xhigh')).toHaveAttribute('aria-checked', 'true');
    await expect(levelItem(screen, 'low')).toHaveAttribute('aria-checked', 'false');
    await closeLevels(screen, browser);
  } finally {
    await adminRpc('DeleteModelOverride', { platformId: platform, modelId: PLAIN }).catch(
      () => {},
    );
    await dropPlatform(platform).catch(() => {});
  }
});

test('档位（不支持 thinking）：按钮仍在原地但灰着，菜单打不开', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-levels-none';
  const label = 'E2E 不支持档位站';
  try {
    const row = await openCataloguedPlatform(app, screen, browser, {
      id: platform,
      label,
      catalogPath: '/efforts/v1',
      accountAlias: '档位二号',
      key: ACCOUNT_KEY,
      modelCount: 2,
    });

    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, LARGE);

    // 先看它正常可用：按钮在、是开的。
    const trigger = levelTrigger(dialog);
    await expect(trigger).toBeVisible();
    await expect(trigger).toBeEnabled();

    // 换成「不支持 thinking」：按钮仍在同一格，只是灰着不可展开。
    await pickOption(
      screen,
      dialog.getByRole('combobox', { name: '是否支持 thinking' }),
      '不支持 thinking',
    );
    await expect(trigger).toBeVisible();
    await expect(trigger).toBeDisabled();
    await expect(screen.getByRole('menuitemcheckbox')).toHaveCount(0);
    await expect(screen.getByRole('menuitemcheckbox')).toHaveCount(0);
  } finally {
    await dropPlatform(platform).catch(() => {});
  }
});

test('档位（一档都没留）：保存禁用并报错指名那一格，再勾回一档就能存', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-levels-empty';
  const label = 'E2E 空档位站';
  try {
    const row = await openCataloguedPlatform(app, screen, browser, {
      id: platform,
      label,
      catalogPath: '/efforts/v1',
      accountAlias: '档位三号',
      key: ACCOUNT_KEY,
      modelCount: 2,
    });

    const dialog = await openModels(screen, label);
    await pickModel(screen, dialog, LARGE);

    // 把目录报的三档全勾掉：档位可选却一档都没留。
    await openLevels(screen, dialog);
    for (const level of ['low', 'medium', 'high']) {
      await levelItem(screen, level).click();
      await expect(levelItem(screen, level)).toHaveAttribute('aria-checked', 'false');
    }
    await closeLevels(screen, browser);
    const trigger = levelTrigger(dialog);
    await expect(trigger).toContainText('—');

    // 保存被拦：报错指名是哪一格（带模型 id 与那句话），并挂在那个按钮上。
    const alert = dialog.getByRole('alert');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText(`${LARGE} · 档位可选，就至少留一档`);
    await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
    await expect(trigger).toHaveAttribute('aria-invalid', 'true');
    const describedBy = await trigger.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const described = await browser.evaluate<boolean>(
      `document.getElementById(${JSON.stringify(describedBy)})?.textContent?.includes('档位可选，就至少留一档') === true`,
    );
    expect(described).toBe(true);

    // 再勾回一档：报错没了，保存能用。
    await openLevels(screen, dialog);
    await levelItem(screen, 'medium').click();
    await closeLevels(screen, browser);
    await expect(trigger).toContainText('medium');
    await expect(alert).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();
  } finally {
    await dropPlatform(platform).catch(() => {});
  }
});
