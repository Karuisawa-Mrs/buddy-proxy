// tests/panel-model-dialog.ts — 「自定义模型」弹窗的共用零件（不是测试文件：文件名不带 .e2e）。
//
// 四条模型用例（panel-models / panel-model-levels / panel-model-billing /
// panel-model-billing-override）共用这一套：进「平台」页、找到平台那一行、开弹窗、
// 在「模型 id」下拉里选一条、在任意下拉里点一个选项、读服务端存下来的那条人工
// 元数据、断言计费那行只读文字。
//
// 等待一条都不省：下拉收起、弹窗内容重新可读、档位菜单真的关掉，都是断言，不是
// sleep。少了它们，紧接着的「什么都不摆」会空过。
import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { modelOverride, openPlatforms, rowOf } from './panel.ts';
import type { ModelOverrideRow } from './panel.ts';

/** 平台那一行。 */
export { rowOf };

/** 带档位那份目录里的模型（`fixtures/panel-e2e/catalog-models-efforts.json`）。 */
export const LARGE = 'effort-probe-large';
export const SMALL = 'effort-probe-small';

/** 目录没报档位那份目录里的模型（`fixtures/panel-e2e/catalog-models.json`）。 */
export const PLAIN = 'glm-4.5';

/** 带计费那份目录里的三条模型（`fixtures/panel-e2e/catalog-models-billing.json`）。 */
export const PRICED = 'billing-probe-priced';
export const PARTIAL = 'billing-probe-partial';
export const UNPRICED = 'billing-probe-unpriced';

/** 账号上那把 key —— 编造的样例（只用来证明请求真的带上了它）。 */
export { ACCOUNT_KEY } from './panel.ts';

/** 固定七档，可选档位下拉里一直摆全这七项（顺序固定）。 */
export const LEVEL_OPTIONS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

/** 进面板的「平台」页（每个 attempt 都是新浏览器，所以每个测试都要走一遍）。 */
export async function enterPanel(screen: Screen, browser: Browser): Promise<void> {
  await openPlatforms(screen, browser);
}

/**
 * 点某个平台那一行的「N 个模型」，返回弹窗。
 *
 * 前提：已经在「平台」页（`enterPanel` 过了）。不再走一次闸门 —— 已经登录着的
 * 时候闸门不在了，再找一次就是找空气。
 */
export async function openModels(screen: Screen, label: string): Promise<Locator> {
  const row = rowOf(screen, label);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: /个模型/ }).click();
  const dialog = screen.getByRole('dialog', { name: `自定义模型 · ${label}` });
  await expect(dialog).toBeVisible();
  return dialog;
}

/**
 * 在弹窗的「模型 id」下拉里选一条目录模型。
 *
 * 选完要等弹窗内容重新可读：下拉开着的那一段（含收起动画）弹窗主体不在可访问性
 * 树里，不等就断言「什么都不摆」会空过 —— 那一段里本来就什么都查不到。下拉触发器
 * 里会写出选中那条的 id，等到它说明这一条模型的字段已经摆出来了。
 */
export async function pickModel(
  screen: Screen,
  dialog: Locator,
  id: string,
): Promise<void> {
  await dialog.getByRole('combobox', { name: '模型 id' }).click();
  await screen.getByRole('option', { name: id, exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: '模型 id' })).toContainText(id);
}

/** 在任意一个下拉里点一个选项（下拉是浮在最上层的一层，选项挂在 screen 上）。 */
export async function pickOption(
  screen: Screen,
  combobox: Locator,
  label: string,
): Promise<void> {
  await combobox.click();
  await screen.getByRole('option', { name: label, exact: true }).click();
  await expect(screen.getByRole('option', { name: label, exact: true })).toBeHidden();
}

/** 「可选档位」那个多选触发按钮。 */
export function levelTrigger(dialog: Locator): Locator {
  return dialog.getByRole('button', { name: '可选档位' });
}

/** 档位菜单里的某一项。 */
export function levelItem(screen: Screen, level: string): Locator {
  return screen.getByRole('menuitemcheckbox', { name: level, exact: true });
}

/** 展开档位菜单，确认七项都在。 */
export async function openLevels(screen: Screen, dialog: Locator): Promise<void> {
  await levelTrigger(dialog).click();
  await expect(screen.getByRole('menuitemcheckbox')).toHaveCount(LEVEL_OPTIONS.length);
}

/** 关掉档位菜单（Escape）并确认菜单收了。 */
export async function closeLevels(screen: Screen, browser: Browser): Promise<void> {
  await browser.keyboard.press('Escape');
  await expect(screen.getByRole('menuitemcheckbox')).toHaveCount(0);
}

/** 弹窗里那一条模型的人工元数据（服务端存下来的样子；没有就是 undefined）。 */
export async function savedOverride(
  platformId: string,
  modelId: string,
): Promise<ModelOverrideRow | undefined> {
  return await modelOverride(platformId, modelId);
}

/** 「保存」按钮。 */
export function saveButton(dialog: Locator): Locator {
  return dialog.getByRole('button', { name: '保存' });
}

/**
 * 保存并等弹窗收起来。
 *
 * 保存成功弹窗自己关（onOpenChange(false)）：等它真的没了再继续，否则重开时
 * 旧的那份还在动画里，新的开不出来。
 */
export async function saveAndClose(dialog: Locator): Promise<void> {
  await saveButton(dialog).click();
  await expect(dialog).toBeHidden();
}

/**
 * 那行只读计费文字：来源看得见（平台报价 / 人工填写），正文里摆着指定的那串价。
 *
 * 整行是「来源 span + 正文」连着的一段（两个文本节点），所以正文按弹窗全文判；
 * 它是渲染出来的文本，不是输入框里的值。
 */
export async function expectBillingLine(
  dialog: Locator,
  source: '平台报价' | '人工填写',
  price?: string,
): Promise<void> {
  await expect(dialog.getByText(source, { exact: true })).toBeVisible();
  const text = (await dialog.textContent()) ?? '';
  if (price !== undefined) expect(text).toContain(price);
}

/**
 * 「什么都不摆」：逐个断言，不是只查一个元素。
 *
 * 没报价那条最容易错成 `$0` —— 把「不知道」说成免费。所以币种符号、单位、
 * 「平台报价」「人工填写」「不收费」这几个字一个都不许出现。
 */
export async function expectNoBilling(dialog: Locator): Promise<void> {
  for (const text of ['¥', '$', '每百万 token', '平台报价', '人工填写', '不收费']) {
    // exact: false 才是子串匹配（这个框架里字符串默认整段相等）：
    // 不写它，「¥」只配得上文本恰好是 ¥ 的节点，这条断言就空了。
    await expect(dialog.getByText(text, { exact: false })).toHaveCount(0);
  }
}
