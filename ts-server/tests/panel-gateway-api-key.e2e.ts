// tests/panel-gateway-api-key.e2e.ts — 设置页「API KEY」行 + 网关前门鉴权，走真浏览器。
//
// 一条顺序用例（整个 e2e 运行共用一个网关实例与一份数据库，API KEY 没有清空
// RPC，初始空态只能落在一条用例的开头）：
//   1. 初始未配置：API KEY 行说「未设置」、无黄色警告；此时打开 REQUIRE_API_KEY
//      开关先弹填写框，取消不写库。
//   2. 空保存被面板拦住；生成只填候选值不落库；保存后行显示掩码与「已配置」，
//      完整 KEY 不出现在页面文本里。
//   3. 开关打开后网关真的拦：无 key / 错 key 都是 401 + 固定错误体；正确 key
//      （Authorization: Bearer 与 x-api-key 两种头）不再被 401 拦。
//   4. 关掉开关后无 key 不再 401（恢复公开模式）。
//
// 上游一律关着：鉴权发生在转发之前，通过鉴权的请求因为没有上游会得到 4xx/5xx
// （不是 401），不会发出任何真上游请求。

import { expect } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { test } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import { adminRpc, login } from './panel.ts';

const SWITCH_NAME = '是否开启 API KEY 验证';
const WARNING = '尚未配置 API KEY，所有调用都会被拒绝';

/** API KEY 那一行：靠它独有的说明文字认出（REQUIRE_API_KEY 行也带 API KEY 字样）。 */
function apiKeyRow(screen: Screen): Locator {
  return screen.getByRole('row').filter({ hasText: '调用方放在' });
}

async function gatewayApiKey(): Promise<string> {
  const answer = await adminRpc<{ apiKey?: string }>('GetGatewayAPIKey');
  return answer.apiKey ?? '';
}

async function requireApiKeyItem(): Promise<{ value?: string; source?: string }> {
  const listed = await adminRpc<{
    items?: Array<{ key: string; value: string; source: string }>;
  }>('ListConfig');
  return (listed.items ?? []).find((item) => item.key === 'REQUIRE_API_KEY') ?? {};
}

type GatewayReply = { status: number; text: string };

/** 在浏览器上下文里打网关前门：同源请求，拿到状态码与原始正文。 */
async function gatewayRequest(
  browser: Browser,
  headers: Record<string, string>,
): Promise<GatewayReply> {
  const requestHeaders = { 'content-type': 'application/json', ...headers };
  return await browser.evaluate<GatewayReply>(`(async () => {
    const res = await fetch('http://127.0.0.1:6799/v1/chat/completions', {
      method: 'POST',
      headers: ${JSON.stringify(requestHeaders)},
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    });
    return { status: res.status, text: await res.text() };
  })()`);
}

/** 401 的固定形状：error.type / error.message 精确匹配，不多不少。 */
function expectInvalidKey401(reply: GatewayReply): void {
  expect(reply.status).toBe(401);
  const parsed = JSON.parse(reply.text) as { error?: Record<string, string> };
  expect(parsed.error).toEqual({
    type: 'authentication_error',
    message: 'invalid api key',
  });
}

test('设置页 API KEY：初始空态、空值拦截、生成保存掩码、开关打开后网关 401 与放行、关回公开', async ({
  app,
  screen,
  browser,
}) => {
  // 起手把开关置 false（不预置 KEY，验证初始空态）。共享实例上别的用例可能留过配置。
  await adminRpc('SetConfig', {
    key: 'REQUIRE_API_KEY',
    value: 'false',
    clear: false,
  });
  expect(await gatewayApiKey()).toBe('');

  try {
    await app.open();
    await login(screen);
    await screen.getByRole('link', { name: '配置' }).click();
    await expect(screen.getByRole('heading', { name: '配置' })).toBeVisible();
    await screen.getByRole('tab', { name: /网关/ }).click();

    const row = apiKeyRow(screen);
    await expect(row).toBeVisible();
    // 初始空态：当前值与来源都说未设置，按钮是填写，没有黄色警告。
    await expect(row.getByText('未设置')).toHaveCount(2);
    await expect(row.getByRole('button', { name: '填写' })).toBeVisible();
    await expect(row.getByRole('button', { name: '修改' })).toHaveCount(0);
    await expect(screen.getByText(WARNING)).toHaveCount(0);

    const toggle = screen.getByRole('switch', { name: SWITCH_NAME });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');

    // 没有 KEY 时打开开关：先弹填写框，取消后不开启、也不写库。
    await toggle.click();
    let dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    expect((await requireApiKeyItem()).value).toBe('false');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect((await requireApiKeyItem()).value).toBe('false');
    expect(await gatewayApiKey()).toBe('');

    // 点「填写」进弹框；空值保存：面板报错、不发请求、库里仍为空。
    await row.getByRole('button', { name: '填写' }).click();
    dialog = screen.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const input = dialog.getByRole('textbox', { name: 'API KEY' });
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog.getByText('API KEY 不能为空')).toBeVisible();
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(await gatewayApiKey()).toBe('');

    // 点「生成」只把候选值填进输入框，不落库。
    await dialog.getByRole('button', { name: '生成' }).click();
    let generated = '';
    for (let attempt = 0; attempt < 100; attempt += 1) {
      generated = await input.inputValue();
      if (/^oc-[0-9a-f]{40}$/.test(generated)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(generated).toMatch(/^oc-[0-9a-f]{40}$/);
    expect(await gatewayApiKey()).toBe('');

    // 保存后弹框关闭，行显示掩码（前 4 后 4）、来源已配置、按钮变修改；
    // 完整 KEY 不出现在页面文本里。
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    const mask = `${generated.slice(0, 4)}${'•'.repeat(12)}${generated.slice(-4)}`;
    await expect(row).toContainText(mask);
    await expect(row).toContainText('已配置');
    await expect(row.getByRole('button', { name: '修改' })).toBeVisible();
    expect(await gatewayApiKey()).toBe(generated);
    const bodyText = await browser.evaluate<string>('document.body.innerText');
    expect(bodyText).not.toContain(generated);

    // 此时开关仍关：公开模式下无 key 不会被 401 拦。
    expect((await requireApiKeyItem()).value).toBe('false');
    const beforeEnable = await gatewayRequest(browser, {});
    expect(beforeEnable.status).not.toBe(401);

    // 已有 KEY 时点开关直接生效：等界面与 ListConfig 都变成 true 再打网关。
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(await requireApiKeyItem()).toMatchObject({
      value: 'true',
      source: 'database',
    });

    // 无 key 与错 key：401 + 精确错误体，网关在转发前就拒绝。
    expectInvalidKey401(await gatewayRequest(browser, {}));
    expectInvalidKey401(
      await gatewayRequest(browser, { authorization: 'Bearer oc-wrong-key' }),
    );

    // 正确 key 两种头都放行：不再 401（无上游时可能是 404/5xx，但不是鉴权拒绝）。
    const acceptedHeaders: Array<Record<string, string>> = [
      { authorization: `Bearer ${generated}` },
      { 'x-api-key': generated },
    ];
    for (const headers of acceptedHeaders) {
      const reply = await gatewayRequest(browser, headers);
      expect(reply.status).not.toBe(401);
      expect(reply.status).toBeGreaterThanOrEqual(400);
    }

    // 关掉开关：直接写 false，不弹框；无 key 恢复放行。
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(await requireApiKeyItem()).toMatchObject({
      value: 'false',
      source: 'database',
    });
    const afterDisable = await gatewayRequest(browser, {});
    expect(afterDisable.status).not.toBe(401);
  } finally {
    await adminRpc('SetConfig', {
      key: 'REQUIRE_API_KEY',
      value: 'false',
      clear: false,
    }).catch(() => {});
  }
});
