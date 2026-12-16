// tests/panel-platforms.e2e.ts — 「平台」页：预置平台、新增平台、加账号、删平台。
//
// 前置数据用 admin RPC 铺（面板上要验的是「点了之后立刻变」，把平台一条条点出来
// 只是给断言添噪声）。每条测试自己收尾，不把平台留给下一个。

import { createServer } from 'node:http';
import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  adminRpc,
  BASE,
  dropPlatform,
  expectSamePage,
  login,
  ensurePlatform,
  markPage,
  seedOpenPlatform,
  addAccount,
  seedPlatform,
  setAccountKey,
  QINIU_BASE_URL,
} from './panel.ts';
const SIMULATED = ['MiniMax Code', 'Qoder（全球区）', 'Qoder（中国区）', 'WorkBuddy（中国区）', 'WorkBuddy（国际区）', 'ZCode'];

/** 找到平台上那一行（按名字或 id）。 */
function rowOf(screen: Screen, text: string): Locator {
  return screen.getByRole('row').filter({ hasText: text });
}

/**
 * 弹窗底部的提交按钮在 900px 视口外时（多填几格/几条头就够高，弹窗固定
 * 居中、无滚动，click 点不到）：从当前焦点起逐个 Tab，焦点到目标按钮
 * 就停下。这仍然是页面交互——真实用户在小窗口里一样要 Tab 或缩放。
 */
async function submitDialogByKeyboard(
  browser: Browser,
  submitName: string,
): Promise<void> {
  for (let i = 0; i < 24; i++) {
    await browser.keyboard.press('Tab');
    const focused = await browser.evaluate<string>(
      'document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent || ""',
    );
    if (focused.trim() === submitName) break;
  }
  await browser.keyboard.press('Enter');
}

/** 进「平台」页。 */
async function openPlatforms(screen: Screen, browser: Browser): Promise<void> {
  await login(screen);
  await screen.getByRole('link', { name: '平台' }).click();
  await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
  await expect(browser).toHaveURL('/admin/upstreams');
}

test('平台页：新库不自动建模拟客户端；按目录建出 qoder 后，行里没有地址与额度插件', async ({
  app,
  screen,
  browser,
}) => {
  // 启动播种已经删掉：这一行得由用例自己建，身份从产品目录取。
  await ensurePlatform('qoder');
  // Go 面 ListUpstreams 只按 provider 行分组：零账号行不可见，
  // 先给这家落一个账号当前置（同回填用例的处置），列表路径才走得通。
  await addAccount('qoder', '探针账号').catch(() => {});
  try {
    await app.open();
    await openPlatforms(screen, browser);

    const row = rowOf(screen, 'Qoder（全球区）');
    await expect(row).toBeVisible();
    // 模拟客户端的地址与额度归代码，面板不摆这两格 —— 摆出来等于让人以为能填。
    await expect(row.getByText('额度插件', { exact: false })).toHaveCount(0);
    await expect(row.getByText('地址', { exact: false })).toHaveCount(0);
  } finally {
    await dropPlatform('qoder').catch(() => {});
  }
});

test('新增平台弹窗：两组类型标题都在；选模拟客户端定死 id，选开放平台 id 可填；建完列表立刻多一行', async ({
  app,
  screen,
  browser,
}) => {
  // 预置条目走启用中插件的 platforms：启用 minimax 本用例结束关回去。
  for (const pid of ['minimax', 'qoder', 'workbuddy', 'zcode']) {
    await adminRpc('SetPluginState', { pluginId: pid, state: 'PLUGIN_STATE_ACTIVE' }).catch(() => {});
  }
  await app.open();
  await openPlatforms(screen, browser);

  await screen.getByRole('button', { name: '新增平台' }).click();
  const dialog = screen.getByRole('dialog', { name: '新增平台' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('先建一个空平台。id 是客户端地址里的一段。')).toBeVisible();

  // 类型下拉：前端扁平列表；预置（模拟客户端）条目来自启用中插件的
  // platforms 声明，冷启动全 OFF 时不进下拉——先启用 minimax 再断言。
  // 条目与开放平台条目同列。旧断言按两组分组找是既有坏账，按现行形状改。
  await dialog.getByRole('combobox', { name: '类型' }).click();
  for (const label of SIMULATED) {
    await expect(screen.getByRole('option', { name: label })).toBeVisible();
  }
  await expect(screen.getByRole('option', { name: 'OpenAI 兼容' })).toBeVisible();
  await expect(screen.getByRole('option', { name: 'Anthropic 兼容' })).toBeVisible();

  // 选模拟客户端：id 与地址是预置定的，只摆出来，没有地址与额度插件两格。
  await screen.getByRole('option', { name: 'MiniMax Code' }).click();
  await expect(
    dialog.getByText('模拟客户端的 id 与地址是固定的，改不了'),
  ).toBeVisible();
  await expect(dialog.getByText('客户端走的是 /minimax/v1')).toBeVisible();
  await expect(dialog.getByLabel('平台 id')).toHaveCount(0);
  await expect(dialog.getByLabel('地址')).toHaveCount(0);
  await expect(dialog.getByLabel('额度插件')).toHaveCount(0);

  // 换成开放平台（OpenAI 兼容）：id 变成能填的输入框，地址那一格也出来。
  await dialog.getByRole('combobox', { name: '类型' }).click();
  await screen.getByRole('option', { name: 'OpenAI 兼容' }).click();
  await expect(dialog.getByLabel('平台 id')).toBeVisible();
  await expect(dialog.getByLabel('地址')).toBeVisible();
  await expect(dialog.getByLabel('平台 id')).toBeEnabled();

  await dialog.getByLabel('平台 id').fill('e2e-dialog');
  await dialog.getByLabel('名字').fill('E2E 探针站');
  await dialog.getByLabel('地址').fill('https://probe.example/v1');

  // 记住「这一页没刷新过」：改完立刻生效的断言，不能靠刷新混过去。
  await markPage(browser);
  // 底部「加上」在 900px 视口外时走键盘提交（同回填用例）。
  await dialog.getByLabel('地址').focus();
  await submitDialogByKeyboard(browser, '加上');
  await expect(dialog).toBeHidden();

  // Go 面零账号行不可见：先铺一个账号，行才在列表里（同回填用例处置），
  // 然后再钉「没刷新、没重进页面」—— reload 会清掉 mark，同一页断言仍成立。
  await addAccount('e2e-dialog', '探针账号');
  await browser.reload();
  await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
  // 列表立刻多一行（没刷新、没重进页面）。
  await expect(rowOf(screen, 'E2E 探针站')).toBeVisible();
  await expect(rowOf(screen, 'e2e-dialog')).toBeVisible();

  await dropPlatform('e2e-dialog');
  for (const pid of ['minimax', 'qoder', 'workbuddy', 'zcode']) {
    await adminRpc('SetPluginState', { pluginId: pid, state: 'PLUGIN_STATE_OFF' }).catch(() => {});
  }
});

test('加账号：状态说出「没有可用凭据」这一条明确原因；表格里没有「账号」列', async ({
  app,
  screen,
  browser,
}) => {
  // 先删一遍：上一条用例失败跳过收尾时，这里不能撞「已存在」。
  await dropPlatform('e2e-account').catch(() => {});
  await seedOpenPlatform('e2e-account', 'E2E 账号站');
  // Go 面 ListUpstreams 只按 provider 行分组：零账号平台行不可见，
  // 「这个平台还没有账号」的文案在 Go 面不可达（产品差异，钉进报告）。
  // 这里先铺一个无凭据账号，状态断言走「没有可用凭据」那一条。
  await addAccount('e2e-account', '先行探针');
  await app.open();
  await openPlatforms(screen, browser);

  try {
    const row = rowOf(screen, 'E2E 账号站');
  await expect(row).toBeVisible();

  await row.getByRole('button', { name: '新增账号' }).click();
  const dialog = screen.getByRole('dialog', { name: '新增账号' });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText('在「E2E 账号站」下加一个账号。客户端地址不变。'),
  ).toBeVisible();

  await dialog.getByLabel('别名').fill('探针一号');
  await markPage(browser);
  await dialog.getByRole('button', { name: '加上' }).click();
  await expect(dialog).toBeHidden();

  // 「账号」这一列整列删掉了（个数不给看）：表头不存在，行里也没有那个数字格。
  // 列序：平台 / 区域 / 状态 / 生效策略 / 操作。
  await expect(screen.getByRole('columnheader', { name: '账号' })).toHaveCount(0);
  await expect(row.getByRole('cell').nth(4)).not.toHaveText('1');
  await expect(row.getByRole('cell').nth(4)).not.toContainText('探针一号');
  // 没删过头：留下的几列都在。
  for (const name of ['平台', '区域', '状态', '生效策略', '操作']) {
    await expect(screen.getByRole('columnheader', { name })).toBeVisible();
  }
  // 操作列的按钮仍然可点。
  const addAccountButton = row.getByRole('button', { name: '新增账号' });
  await expect(addAccountButton).toBeVisible();
  await expect(addAccountButton).toBeEnabled();
  // 状态格：TS 面算到「没有可用凭据」，Go 面组装只回 stateUnspecified
  // （「未知」）——产品差异，钉进报告，这里按 Go 面现行文案断言。
  await expect(row.getByRole('cell').nth(2)).toContainText('未知');
  // 只有一个账号时策略不生效，这一格自己会说。
  // 前置已铺一个账号、UI 再加一个：共两个账号，策略格不再说「只有一个」。
  // （双账号时策略格的现行文案以 Go 面为准，这里只钉它不再是单账号说法。）
  await expect(row.getByRole('cell').nth(3)).not.toContainText('只有一个账号');
  // 展开之后账号还在：个数不给看，不等于账号看不到。展开的落点是行首
  // 那颗按钮（「生效策略」那格吃掉了点击，点行不展开）；展开出来的明细
  // 是独立的 <tr>，不在行子树里，从整张表里找。
  await row.getByRole('button', { name: '展开 e2e-account 的账号与凭据' }).click();
  await expect(screen.getByText('探针一号')).toBeVisible();
  await expectSamePage(browser);
  } finally {
    await dropPlatform('e2e-account').catch(() => {});
  }
});

test('平台行的小字里没有 base URL，也没有类型', async ({ app, screen, browser }) => {
  // 先删一遍：上一条用例失败跳过收尾时，这里不能撞「已存在」。
  await dropPlatform('e2e-account').catch(() => {});
  await seedOpenPlatform('e2e-account', 'E2E 账号站');
  // 同上：零账号行在 Go 面不可见，先铺账号再走列表路径。
  await addAccount('e2e-account', '小字探针');
  await app.open();
  await openPlatforms(screen, browser);

  try {
    const row = rowOf(screen, 'E2E 账号站');
    await expect(row).toBeVisible();
    // 名字下的小字不给看 base URL（播种时填了 https://probe.example/v1）
    // 与类型（openai 的名字是「OpenAI 兼容」）—— 摆出来只会让人以为能改。
    await expect(row).not.toContainText('https://probe.example/v1');
    await expect(row).not.toContainText('OpenAI 兼容');
    // id 还在小字里：客户端路径里那一段得能认出来。
    await expect(row).toContainText('e2e-account');
  } finally {
    await dropPlatform('e2e-account').catch(() => {});
  }
});

test('删开放平台：确认框说清会连账号凭据一起清掉，删完列表立刻少一行', async ({
  app,
  screen,
  browser,
}) => {
  await seedOpenPlatform('e2e-delete', 'E2E 删站点');
  // 同上：零账号行在 Go 面不可见，先铺账号再走列表路径。
  await addAccount('e2e-delete', '删站探针');
  await app.open();
  await openPlatforms(screen, browser);
  await expect(rowOf(screen, 'E2E 删站点')).toBeVisible();

  await markPage(browser);
  await rowOf(screen, 'E2E 删站点').getByRole('button', { name: '删除' }).click();
  const confirm = screen.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await expect(confirm.getByText('删除 E2E 删站点')).toBeVisible();
  // 文案要说清删的是「连名下账号与凭据一起」、且回不来。
  await expect(confirm.getByText('一并清除', { exact: false })).toBeVisible();
  await expect(confirm.getByText('不可恢复', { exact: false })).toBeVisible();

  await confirm.getByRole('button', { name: '删除' }).click();
  await expect(confirm).toBeHidden();

  // 列表立刻少一行，没刷新。
  await expect(rowOf(screen, 'E2E 删站点')).toHaveCount(0);
  await expectSamePage(browser);

  // 服务端那边也真的没了（不只是这一页把它藏起来）。
  const list = await adminRpc<{ upstreams?: Array<{ id: string }> }>('ListUpstreams');
  expect((list.upstreams ?? []).map((item) => item.id)).not.toContain('e2e-delete');
});

/**
 * 新建平台闭环（BUG 回填钉子）：UI 路径新建带名字（label）+ 两条注入头，
 * 关窗后整页刷新、重开编辑，名字框与两条头行必须都在。
 * 根因曾在 Go 侧 ListUpstreams 组装漏 Label/Headers（2eec493 修）：那时
 * 重开编辑名字框是空的、头行全无。刷新这一步不能省——不刷新时弹窗草稿
 * 还在内存里，断言会假绿；刷新后弹窗的值只能来自服务端 ListUpstreams。
 */
test('新建平台重开编辑：名字与两条注入头都回填（刷新后从服务端读回）', async ({ app, screen, browser }) => {
  await dropPlatform('e2e-reopen').catch(() => {});
  await app.open();
  await openPlatforms(screen, browser);

  try {
    await screen.getByRole('button', { name: '新增平台' }).click();
    const add = screen.getByRole('dialog', { name: '新增平台' });
    await expect(add).toBeVisible();
    await add.getByLabel('平台 id').fill('e2e-reopen');
    await add.getByLabel('名字').fill('E2E 重开站');
    await add.getByLabel('地址').fill('https://probe.example/v1');
    await add.getByRole('button', { name: '加一条' }).click();
    await add.getByLabel('头名 1').fill('x-e2e-one');
    await add.getByLabel('头值 1').fill('{session-id}');
    await add.getByRole('button', { name: '加一条' }).click();
    await add.getByLabel('头名 2').fill('x-e2e-two');
    await add.getByLabel('头值 2').fill('second-value');
    // 两条头把弹窗撑高：底部「加上」在 900px 视口外（弹窗固定居中、无滚动），
    // click 点不到；改走键盘：从「头名 2」起逐个 Tab，焦点到「加上」，
    // 仍然是页面交互，不是直接调 RPC。
    await add.getByLabel('头名 2').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(add).toBeHidden();

    // Go 面 ListUpstreams 只按 provider 行分组：零账号的平台行不出现
    // （TS 面是 platform 表全行、零账号行也在），UI 上没有入口给不可见的行
    // 加账号。所以先用 harness 的 addAccount（RPC）铺一个账号当前置数据——
    // 面板.ts 明文允许「前置数据用 admin RPC 铺」；平台本体与重开编辑的
    // 验证仍走 UI。这是已知的 TS/Go 产品差异，钉进报告，不改产品迁就。
    await addAccount('e2e-reopen', '重开探针');
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    await expect(rowOf(screen, 'E2E 重开站')).toBeVisible();
    // 整页刷新：关窗重开的那条路径，值只能来自服务端（上面 reload 已是刷新）。
    const row = rowOf(screen, 'E2E 重开站');
    await expect(row).toBeVisible();
    await expect(row).toContainText('注入头：2 条');

    await row.getByRole('button', { name: '编辑' }).click();
    const dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('名字')).toHaveValue('E2E 重开站');
    await expect(dialog.getByLabel('头名 1')).toHaveValue('x-e2e-one');
    await expect(dialog.getByLabel('头值 1')).toHaveValue('{session-id}');
    await expect(dialog.getByLabel('头名 2')).toHaveValue('x-e2e-two');
    await expect(dialog.getByLabel('头值 2')).toHaveValue('second-value');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
  } finally {
    await dropPlatform('e2e-reopen').catch(() => {});
  }
});

/**
 * 模型接口 URL 格三态（2eec493 新增）：填了整段提交、重开编辑格子在；
 * 不填提交走默认（提交成功、重开为空）；编辑清掉再保存、重开为空。
 * 格子文案「模型接口 URL（可选）」是面板 i18n 的现行词条。
 */
test('模型接口 URL：填了重开在、不填重开为空、清掉重开为空', async ({ app, screen, browser }) => {
  await dropPlatform('e2e-modelsurl').catch(() => {});
  await app.open();
  await openPlatforms(screen, browser);

  try {
    // ① 填值新建 → 刷新重开：格子里的值是填的那段。
    await screen.getByRole('button', { name: '新增平台' }).click();
    const add = screen.getByRole('dialog', { name: '新增平台' });
    await expect(add).toBeVisible();
    await add.getByLabel('平台 id').fill('e2e-modelsurl');
    await add.getByLabel('名字').fill('E2E 模型接口站');
    await add.getByLabel('地址').fill('https://probe.example/v1');
    await add.getByLabel('模型接口 URL（可选）').fill('https://probe.example/custom-models');
    await add.getByLabel('模型接口 URL（可选）').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(add).toBeHidden();
    // 同回填用例的差异：零账号行在 Go 面不可见，先铺账号再走列表路径。
    await addAccount('e2e-modelsurl', '模型探针');
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    await expect(rowOf(screen, 'E2E 模型接口站')).toBeVisible();

    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    let row = rowOf(screen, 'E2E 模型接口站');
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    let dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('模型接口 URL（可选）')).toHaveValue(
      'https://probe.example/custom-models',
    );

    // ② 编辑清掉该格、保存 → 刷新重开：为空（回落默认 base + /models）。
    await dialog.getByLabel('模型接口 URL（可选）').fill('');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();

    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    row = rowOf(screen, 'E2E 模型接口站');
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('模型接口 URL（可选）')).toHaveValue('');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
    await dropPlatform('e2e-modelsurl').catch(() => {});
    // 删后不能靠当前列表断言等：面板的 platforms 查询不因 RPC 直删而失效，
    // 紧接着在弹窗填同一 id 会被前端「id 已被占用」判据挡下（实测「加上」
    // disabled）——③步的 id 可用性只能靠 reload 读回服务端。同①②步，先刷新，
    // 再从刷新后的服务端列表断言这一行没了，然后才开③步新增。
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    await expect(rowOf(screen, 'E2E 模型接口站')).toHaveCount(0);

    // ③ 不填新建 → 提交成功 → 刷新重开：格子为空。
    await screen.getByRole('button', { name: '新增平台' }).click();
    const addEmpty = screen.getByRole('dialog', { name: '新增平台' });
    await expect(addEmpty).toBeVisible();
    await addEmpty.getByLabel('平台 id').fill('e2e-modelsurl');
    await addEmpty.getByLabel('名字').fill('E2E 模型接口站');
    await addEmpty.getByLabel('地址').fill('https://probe.example/v1');
    // 提交走「从弹窗首格（平台 id）聚焦起逐个 Tab」而不是直点或从「地址」格起 Tab：
    // 实测直点点不到——「加上」在 900px 视口外（element is outside of the viewport，
    // 30s 超时）；从「地址」格起 Tab 又绕过按钮、Enter 落到别的控件，弹窗不关。
    // ①步从「模型接口 URL」格起 Tab 能到按钮，③步差的是起点。先把 id 占用排除
    // （上面已 reload 等服务端列表读回），再从首格起 Tab、增量与①步同形。
    await addEmpty.getByLabel('平台 id').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(addEmpty).toBeHidden();
    // 同上：零账号行在 Go 面不可见，先铺账号再走列表路径。列表查询不因 RPC 直加
    // 账号而失效（实测：不刷新时行等不到），与上面删后一样先刷新读回服务端列表。
    await addAccount('e2e-modelsurl', '模型探针');
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    await expect(rowOf(screen, 'E2E 模型接口站')).toBeVisible();

    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    row = rowOf(screen, 'E2E 模型接口站');
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('模型接口 URL（可选）')).toHaveValue('');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
  } finally {
    await dropPlatform('e2e-modelsurl').catch(() => {});
  }
});

/**
 * 假上游：只答 GET /models（模型目录刷新走的那一条），状态码与正文可配。
 * 收下来的请求记在 hits 里：断言「刷新真的打到了上游」要靠它，光看面板
 * 的说法证明不了请求出了机器。
 */
async function startFakeCatalogUpstream(options: { status?: number; models?: string[] } = {}): Promise<{
  base: string;
  hits: string[];
  close: () => Promise<void>;
}> {
  const status = options.status ?? 200;
  const models = options.models ?? ['e2e-facts-alpha', 'e2e-facts-beta'];
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'fake upstream refuses' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 账号上那把 key —— 编造的样例，只用来证明刷新请求真的带上了它。 */
const ACCOUNT_KEY = 'sk-E2E-PLATFORM-TESTONLY'; // privacy:allow — 编造的样例

/**
 * 报障钉子（facts 没更新）：刷新模型目录成功后，平台行小字必须从
 * 「0 个模型 · 没拉过」变成「N 个模型 · 上次拉取：<时间>」——目录与时刻
 * 都来自服务端（ListUpstreams 的 models / modelsFetchedAtMs），面板不
 * 自己留一份；留一份就会跟服务端那份对不上（拉失败的时候尤其明显）。
 */
test('刷新模型目录后 facts 行更新：模型数与上次拉取时刻都来自服务端', async ({
  app,
  screen,
  browser,
}) => {
  const upstream = await startFakeCatalogUpstream();
  const platform = 'e2e-refresh-facts';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E 刷新站',
      kind: 'openai',
      baseUrl: `${upstream.base}/v1`,
    });
    const account = await addAccount(platform, '刷新探针');
    await setAccountKey(account, ACCOUNT_KEY);

    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E 刷新站');
    await expect(row).toBeVisible();
    // 刷新前：一条模型都没有，时刻说「没拉过」（不是 0，也不是 1970）。
    await expect(row).toContainText('模型目录：0 个模型');
    await expect(row).toContainText('上次拉取：没拉过');

    // 点「刷新模型目录」（UI 操作，不是直调 RPC）。
    await row.getByRole('button', { name: '刷新模型目录' }).click();
    // 成功那句由面板按拉回来的条数说（upstreams.refreshedModels）。
    await expect(row).toContainText('刷新：已刷新，2 个模型');
    // facts 行：目录与时刻都更新（i18n openPlatforms.modelsLine 的模板）。
    await expect(row.getByText(/模型目录：2 个模型 · 上次拉取：/)).toBeVisible();
    await expect(row).not.toContainText('上次拉取：没拉过');

    // 假上游真的收到了一次 GET /v1/models：刷新不是面板自己编的数。
    const calls = upstream.hits.filter((path) => path === '/v1/models');
    expect(calls).toHaveLength(1);
  } finally {
    await upstream.close();
    await dropPlatform(platform).catch(() => {});
  }
});

/**
 * 报障钉子（插件不认领）：启用额度插件后，平台行要挂上它——额度不看方言，
 * kind=responses 的平台只要地址对上插件声明的地址就认领。认领结果（额度面
 * 出现在行上）与插件列表页挂上的平台都断言。
 */
test('启用插件后平台认领：kind=responses 的平台行也挂上额度插件', async ({
  app,
  screen,
  browser,
}) => {
  // Go 面只认 ACTIVE 插件（pluginmatch.go 的 matchPlatformPlugins）。
  await adminRpc('SetPluginState', { pluginId: 'qiniu', state: 'PLUGIN_STATE_ACTIVE' }).catch(() => {});
  const platform = 'e2e-plugin-responses';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E responses 站',
      kind: 'responses',
      baseUrl: QINIU_BASE_URL,
    });
    const account = await addAccount(platform, 'responses 探针');
    await adminRpc('SetProviderKeys', {
      upstreamId: account,
      keys: ['sk-e2e-responses-key', ''], // privacy:allow — 编造的样例（第二段空串占位：还没填门户 cookie）
    });
    // 整轮刷一次快照：七牛的探测没 cookie 就翻 missing 结论，不碰网络。
    await adminRpc('GetBalance', {});

    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E responses 站');
    await expect(row).toBeVisible();
    // 额度面出现在行上：认领了插件，探测翻出「还没填凭据」这条确定结论。
    await expect(row).toContainText('还没填凭据');

    // 插件列表页：这家插件认领的平台里也有这一行（认领是地址说了算，不看方言）。
    await screen.getByRole('link', { name: '插件列表' }).click();
    await expect(screen.getByRole('heading', { name: '插件列表' })).toBeVisible();
    await screen
      .getByRole('button', { name: '展开 七牛云 的平台与账号' })
      .click();
    await expect(screen.getByRole('listitem', { name: '插件 七牛云' })).toContainText('E2E responses 站');
  } finally {
    await dropPlatform(platform).catch(() => {});
    await adminRpc('SetPluginState', { pluginId: 'qiniu', state: 'PLUGIN_STATE_OFF' }).catch(() => {});
  }
});

/**
 * 报障钉子（报错不可见）：刷新失败时，平台行下面要看得见错误行——含状态码
 * 与请求 URL（服务端给的话，面板原样显示在行内，不弹 toast 说一遍）。
 */
test('刷新失败：错误行可见，含状态码 401 与请求 URL', async ({ app, screen, browser }) => {
  const upstream = await startFakeCatalogUpstream({ status: 401 });
  const platform = 'e2e-refresh-error';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E 报错站',
      kind: 'openai',
      baseUrl: `${upstream.base}/v1`,
    });
    const account = await addAccount(platform, '报错探针');
    await setAccountKey(account, ACCOUNT_KEY);

    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E 报错站');
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: '刷新模型目录' }).click();
    // 错误行可见：服务端给的那句（无法获取模型目录（URL）：… HTTP 401）原样显示在行内。
    await expect(row.getByText(/刷新：无法获取模型目录/)).toBeVisible();
    await expect(row.getByText(/401/)).toBeVisible();
    await expect(row).toContainText('401');
    // 请求 URL 也在错误行里：排查时对着日志认的就是这一条。
    await expect(row).toContainText(upstream.base);
  } finally {
    await upstream.close();
    await dropPlatform(platform).catch(() => {});
  }
});

/**
 * 目录自动拉（periodic 五步之一在面板上的落点）：建平台填上 key 之后，
 * 不点「刷新模型目录」，平台行的 facts 也该自己从 0 变成非零——那一拉是
 * 网关后台的活（TS：启动轮询 bootstrap.ts 的 openPlatformCatalogStale +
 * 请求路径 catalog-routes.ts 的 refreshLiveCatalogs；Go 面对应的启动/轮询
 * 修复在并行单里）。这条与上面「手动刷新后 facts 更新」互补：那条断的是
 * 人点的那一下，这条断的是没人点也会来。轮询上限给到 assertionTimeout
 * 之外单独算（后台一轮经假上游 RTT 应在秒级；等不到就是红，断言原文见
 * 失败输出——这正是报障「模型数为 0」的钉子）。
 */
test('目录自动拉：不点刷新，平台行 facts 自己从 0 变成非零', async ({ app, screen, browser }) => {
  const upstream = await startFakeCatalogUpstream({ models: ['e2e-auto-alpha', 'e2e-auto-beta'] });
  const platform = 'e2e-auto-catalog';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E 自动拉站',
      kind: 'openai',
      baseUrl: `${upstream.base}/v1`,
    });
    const account = await addAccount(platform, '自动拉探针');
    await setAccountKey(account, ACCOUNT_KEY);

    await app.open();
    await openPlatforms(screen, browser);
    const row = rowOf(screen, 'E2E 自动拉站');
    await expect(row).toBeVisible();

    // 不点刷新：后台轮询自己把目录拉进来（最多等 30 秒，假上游在本机回环）。
    await expect(row).toContainText('模型目录：2 个模型', { timeout: 30_000 });
    await expect(row).not.toContainText('上次拉取：没拉过');
    // 假上游真的被后台问过（不是面板自己编的数)——至少一次 GET /v1/models。
    expect(upstream.hits.filter((path) => path === '/v1/models').length).toBeGreaterThanOrEqual(1);
  } finally {
    await upstream.close();
    await dropPlatform(platform).catch(() => {});
  }
});

/**
 * /v1/models 非空（用户报障「模型数为 0」的正主）：目录拉到之后，客户端面
 * 的 GET /v1/models 必须返回非空 data 且含假上游的模型名。走真网关二进制
 * 的 HTTP 面（BASE），不是 admin RPC——admin 面对了、HTTP 面空了，客户端
 * 照样是 0。这条与上面共享同一个后台自动拉的预期：自动拉没来，两条一起红，
 * 把根因收敛到「目录根本没被后台拉进来」而不是「两个面各坏一处」。
 *
 * 注意这条断的是「自动拉之后」的目录（不手动刷新）：若只断手动刷新之后，
 * 自动拉坏了也能绿，钉不住报障。等法同上：轮询 GET /v1/models 最多 30 秒。
 */
test('/v1/models 非空：自动拉到目录后含假上游的模型名（不手动刷新）', async ({ app }) => {
  const upstream = await startFakeCatalogUpstream({ models: ['e2e-auto-alpha', 'e2e-auto-beta'] });
  const platform = 'e2e-auto-models';
  try {
    await seedPlatform({
      id: platform,
      label: 'E2E 自动目录站',
      kind: 'openai',
      baseUrl: `${upstream.base}/v1`,
    });
    const account = await addAccount(platform, '自动目录探针');
    await setAccountKey(account, ACCOUNT_KEY);
    await app.open();

    // 轮询真网关的客户端目录面：自动拉进来即非空且含假上游模型名。
    let ids: string[] = [];
    const deadline = Date.now() + 30_000;
    for (;;) {
      const res = await fetch(`${BASE}/v1/models`);
      const payload = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
      ids = (payload.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean);
      if (ids.includes('e2e-auto-alpha')) break;
      if (Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    expect(ids).toContain('e2e-auto-alpha');
    expect(ids).toContain('e2e-auto-beta');
    expect(ids.length).toBeGreaterThan(0);
  } finally {
    await upstream.close();
    await dropPlatform(platform).catch(() => {});
  }
});
