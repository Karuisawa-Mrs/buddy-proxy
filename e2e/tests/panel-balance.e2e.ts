// tests/panel-balance.e2e.ts — 额度页的端到端：有额度能力的平台一行一个、默认
// 收起，展开才问这一家的账号明细；收起摘要直接用平台清单里的缓存，展开时在
// 明细区读、报错或暂无额度。没有额度能力的平台不展示。
//
// 数据从哪来：额度是真问回来的 —— 网关的 GetBalance 走一遍真的探测链路
// （qoder-cn 插件调 /api/v2/quota/usage 与 /api/v3/user/status），对面是
// tests/panel-upstream.ts 里那个假上游（qoderQuotaControl 打开之后它才认这两条
// 路径，其余用例照旧 404）。哪个账号剩多少按 Authorization 的 token 认：会话由
// tests/seed-session.ts 铺（第三段给令牌）。
//
// 整个运行里网关是同一个实例，所以每个用例收尾都要把自己加的平台、账号与插件
// 开关收干净。

import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  addAccount,
  adminRpc,
  dropPlatform,
  login,
  platformExists,
  QINIU_BASE_URL,
  runSeed,
  seedPlatform,
  setPluginState,
} from './panel.ts';
import { qoderQuotaControl, startPanelUpstream } from './panel-upstream.ts';

/** 现在的平台清单（额度页的行集合与次序都跟着它走）。 */
async function listedPlatforms(): Promise<string[]> {
  const answer = await adminRpc<{ upstreams: { id: string }[] }>('ListUpstreams');
  return answer.upstreams.map((upstream) => upstream.id);
}

/** 额度页上平台那一行（行容器的 aria-label 恒为 `<平台id> 额度行`）。 */
function rowOf(screen: Screen, id: string): Locator {
  return screen.getByLabel(`${id} 额度行`, { exact: true });
}

/** 收起态下 `ul[aria-label="平台额度"]` 里的行，按页面上摆的先后。 */
function visibleRows(screen: Screen): Locator {
  return screen.getByLabel('平台额度').getByRole('listitem');
}

/** 行上的开合按钮（整行都可点，按钮里是标题与摘要）。 */
function rowButton(row: Locator): Locator {
  return row.getByRole('button');
}

/** 进额度页。 */
async function openBalance(
  screen: Screen,
  app: { open(): Promise<void> },
): Promise<void> {
  await app.open();
  await login(screen);
  await screen.getByRole('link', { name: '额度' }).click();
  await expect(screen.getByRole('heading', { name: '额度' })).toBeVisible();
}

/** 启用 qoder-cn 插件，返回它先前在不在（收尾决定删不删平台行）。 */
async function enableQoder(): Promise<boolean> {
  const existed = await platformExists('qoder-cn');
  await setPluginState('qoder-cn', 'PLUGIN_STATE_ACTIVE');
  return existed;
}

async function disableQoder(existed: boolean): Promise<void> {
  await setPluginState('qoder-cn', 'PLUGIN_STATE_OFF');
  if (!existed) await dropPlatform('qoder-cn').catch(() => {});
}

/** 启用 qiniu 插件：按地址匹配的额度能力。 */
async function enableQiniu(): Promise<void> {
  await setPluginState('qiniu', 'PLUGIN_STATE_ACTIVE');
}

async function disableQiniu(): Promise<void> {
  await setPluginState('qiniu', 'PLUGIN_STATE_OFF');
}

/**
 * 给 qoder-cn 铺一个带会话的账号。
 *
 * 会话令牌是假上游认账号的钥匙：qoderQuotaControl.remaining 照它报数。
 */
async function seedQoderAccount(alias: string, token?: string): Promise<string> {
  const account = await addAccount('qoder-cn', alias);
  runSeed(
    'seed-session',
    token ? ['qoder-cn', account, token] : ['qoder-cn', account]
  );
  return account;
}

test('展开后额度在问：明细写「正在读取」，答复到了换回数据', async ({
  app,
  screen,
}) => {
  await startPanelUpstream();
  let account = '';
  const existed = await enableQoder();
  try {
    account = await seedQoderAccount('慢的那家');
    // 假上游拖着不答额度：展开后明细区停在「正在读取」。
    qoderQuotaControl.enabled = true;
    qoderQuotaControl.delayMs = 5000;

    await openBalance(screen, app);

    const row = rowOf(screen, 'qoder-cn');
    await expect(row).toBeVisible();
    await rowButton(row).click();

    const pending = screen.getByLabel('qoder-cn 额度行 正在读取', {
      exact: true,
    });
    await expect(pending).toBeVisible();
    await expect(pending).toContainText('正在读取');
    // 明细区在读取，不写「暂无额度数据」。
    const detail = screen.getByLabel('qoder-cn 额度明细', { exact: true });
    await expect(detail).not.toContainText('暂无额度数据');

    // 答复到了，行换回数据形态（同一个位置，不是多了或者少了一行）。
    await expect(row).toContainText('余额 100 点', { timeout: 15000 });
    await expect(
      screen.getByLabel('qoder-cn 额度行 正在读取', { exact: true })
    ).toHaveCount(0);
    await expect(detail).toContainText('慢的那家');
  } finally {
    qoderQuotaControl.reset();
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await disableQoder(existed);
  }
});

test('额度页一个平台一行：行集合与次序跟着平台清单走，标题用显示名', async ({
  app,
  screen,
}) => {
  await startPanelUpstream();
  await enableQiniu();
  const added = ['balance-mike', 'balance-alpha', 'balance-zulu'];
  try {
    await seedPlatform({
      id: 'balance-mike',
      label: '迈克平台',
      kind: 'openai',
      baseUrl: QINIU_BASE_URL,
    });
    await seedPlatform({
      id: 'balance-alpha',
      label: '阿尔法平台',
      kind: 'openai',
      baseUrl: QINIU_BASE_URL,
    });
    await seedPlatform({
      id: 'balance-zulu',
      label: '祖鲁平台',
      kind: 'openai',
      baseUrl: QINIU_BASE_URL,
    });
    // 整轮刷一次快照：插件匹配结果与平台摘要落到平台清单里。
    await adminRpc('GetBalance', {});

    await openBalance(screen, app);

    const expected = await listedPlatforms();
    // 一行一个平台：行数 = 有额度能力的平台数。
    await expect(visibleRows(screen)).toHaveCount(expected.length);
    // 次序 = 清单次序（不是我们自己排的）。
    const labels: string[] = [];
    for (let index = 0; index < expected.length; index += 1) {
      labels.push(
        (await visibleRows(screen)
          .nth(index)
          .getAttribute('aria-label')) ?? ''
      );
    }
    expect(labels).toEqual(expected.map((id) => `${id} 额度行`));

    // 行标题是显示名，不是 id。
    await expect(rowOf(screen, 'balance-zulu')).toContainText('祖鲁平台');
    await expect(rowOf(screen, 'balance-alpha')).toContainText('阿尔法平台');
  } finally {
    for (const id of added) await dropPlatform(id).catch(() => {});
    await disableQiniu();
  }
});

test('没有账号的平台行仍在：写着「没有账号 · 暂无额度数据」，展开是那份说明', async ({
  app,
  screen,
}) => {
  await startPanelUpstream();
  await enableQiniu();
  const emptyPlatform = 'balance-empty';
  try {
    await seedPlatform({
      id: emptyPlatform,
      label: '没有账号的平台',
      kind: 'openai',
      baseUrl: QINIU_BASE_URL,
    });
    await adminRpc('GetBalance', {});
    await openBalance(screen, app);

    const row = rowOf(screen, emptyPlatform);
    await expect(row).toBeVisible();
    await expect(row).toContainText('没有账号');
    await expect(row).toContainText('暂无额度数据');

    // 展开后明细区里摆的是那份「暂无额度数据」，不是 0。
    await rowButton(row).click();
    const detail = screen.getByLabel(`${emptyPlatform} 额度明细`);
    await expect(detail).toBeVisible();
    const notice = detail.getByLabel('暂无额度数据');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveText('暂无额度数据');
  } finally {
    await dropPlatform(emptyPlatform).catch(() => {});
    await disableQiniu();
  }
});

test('默认收起，点开才展开；再点收起，明细区从 DOM 里拿掉（不是 hidden）', async ({
  app,
  screen,
}) => {
  await startPanelUpstream();
  let account = '';
  const existed = await enableQoder();
  try {
    account = await seedQoderAccount('展开甲');
    // 假上游认这两条额度路径，按那份令牌报 100 点。
    qoderQuotaControl.enabled = true;
    await openBalance(screen, app);
    // 网关实例在用例间共用：强制重问，免得拿到别的用例刚刷过的缓存快照。
    await screen.getByRole('button', { name: '刷新额度' }).click();

    const row = rowOf(screen, 'qoder-cn');
    // 额度回来了（不是骨架）：摘要里是那个账号的 100 点。
    await expect(row).toContainText('余额 100 点', { timeout: 15000 });

    // 收起是默认态：按钮 aria-expanded=false，明细区根本不挂载。
    await expect(rowButton(row)).toHaveAttribute('aria-expanded', 'false');
    await expect(screen.getByLabel('qoder-cn 额度明细')).toHaveCount(0);

    await rowButton(row).click();
    const detail = screen.getByLabel('qoder-cn 额度明细');
    await expect(detail).toBeVisible();
    await expect(rowButton(row)).toHaveAttribute('aria-expanded', 'true');
    await expect(
      detail.getByLabel('账号额度').getByRole('listitem')
    ).toHaveCount(1);
    await expect(detail.getByLabel('账号 展开甲 的额度')).toContainText(
      '可用 100 点'
    );

    // 再点收起：明细区从 DOM 里消失 —— 再查一遍，一个都数不到。
    await rowButton(row).click();
    await expect(screen.getByLabel('qoder-cn 额度明细')).toHaveCount(0);
    await expect(rowButton(row)).toHaveAttribute('aria-expanded', 'false');
  } finally {
    qoderQuotaControl.reset();
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await disableQoder(existed);
  }
});

test('同一平台多个账号：折叠摘要按单位汇总，展开只列有额度数据的账号', async ({
  app,
  screen,
}) => {
  await startPanelUpstream();
  const accounts: string[] = [];
  const existed = await enableQoder();
  try {
    // 三把令牌三个账号：100、130、用光。假上游照 Authorization 报数。
    qoderQuotaControl.enabled = true;
    qoderQuotaControl.remaining.set('dt-E2E-TESTONLY-jia', 100); // privacy:allow — 编造的样例
    qoderQuotaControl.remaining.set('dt-E2E-TESTONLY-yi', 130); // privacy:allow — 编造的样例
    qoderQuotaControl.remaining.set('dt-E2E-TESTONLY-bing', 0); // privacy:allow — 编造的样例
    accounts.push(await seedQoderAccount('额度甲', 'dt-E2E-TESTONLY-jia')); // privacy:allow — 编造的样例
    accounts.push(await seedQoderAccount('额度乙', 'dt-E2E-TESTONLY-yi')); // privacy:allow — 编造的样例
    accounts.push(await seedQoderAccount('额度丙', 'dt-E2E-TESTONLY-bing')); // privacy:allow — 编造的样例

    await openBalance(screen, app);

    // 同一个网关实例在用例之间是共用的：别的用例刚刷过 qoder-cn 的话，这一趟
    // 会拿缓存里的快照（里面还没有这三个账号）。「刷新额度」是强制重问，
    // 问回来的数写回缓存，行接着换上新数。
    await screen.getByRole('button', { name: '刷新额度' }).click();

    const row = rowOf(screen, 'qoder-cn');
    await expect(row).toContainText('3 个账号 余额 230 点', {
      timeout: 15000,
    });

    await rowButton(row).click();
    const detail = screen.getByLabel('qoder-cn 额度明细');
    await expect(
      detail.getByLabel('账号额度').getByRole('listitem')
    ).toHaveCount(2);
    await expect(detail.getByLabel('账号 额度甲 的额度')).toContainText(
      '可用 100 点'
    );
    await expect(detail.getByLabel('账号 额度乙 的额度')).toContainText(
      '可用 130 点'
    );
    // 用光的那份没有数字（no_quota），不进明细。
    await expect(detail).not.toContainText('额度丙');
    // 展开是各账号自己的数，不是折叠摘要那个和再摊一遍。
  } finally {
    qoderQuotaControl.reset();
    for (const account of accounts) {
      await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    }
    await disableQoder(existed);
  }
});

test('额度有结论（没填门户 cookie）：那一行照旧有归属与结论，不会悄悄变成 0 或者消失', async ({
  app,
  screen,
}) => {
  // 七牛插件那条路：额度插件按平台地址认。账号只给了推理 key、没给门户
  // cookie：探测在发请求之前就翻成结论（missing，没填凭据）—— 不碰网络，
  // 答复是确定的。
  const platform = 'balance-portal-down';
  let account = '';
  await enableQiniu();
  try {
    await seedPlatform({
      id: platform,
      label: '门户挂了的站',
      kind: 'openai',
      baseUrl: QINIU_BASE_URL,
    });
    account = await addAccount(platform, '没填 cookie 的那家');
    await adminRpc('SetProviderKeys', {
      upstreamId: account,
      keys: ['sk-e2e-portal-key', ''], // privacy:allow — 编造的样例（第二段空串占位：还没填门户 cookie）
    });
    // force：同一网关跨用例共享，前一个用例刚刷过会让这趟落到 5s 新鲜窗口里跳过。
    await adminRpc('GetBalance', { force: true });

    await openBalance(screen, app);

    // 探测失败是快照里的一条结论（state missing）：行还在，账号还在，
    // 给的是那句话 —— 不写成 0，也不消失。
    const row = screen.getByLabel(`${platform} 额度行`, { exact: true });
    await expect(row).toBeVisible();
    await expect(row).toContainText('1 个账号');
    await expect(row).toContainText('还没填凭据');
    await expect(row).not.toContainText('没有账号');
    await expect(row).not.toContainText('剩 0 点');
  } finally {
    if (account) await adminRpc('DeleteAccount', { id: account }).catch(() => {});
    await dropPlatform(platform).catch(() => {});
    await disableQiniu();
  }
});
