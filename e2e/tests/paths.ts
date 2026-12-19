// tests/paths.ts — 面板 e2e 的运行位置与端口，只此一份。
//
// 纯 node，**不 import e2e 框架**：`e2e.config.ts` 在引擎起进程之前就要读它，那时
// 测试框架还没进来。四个常量在这里定死，谁要都不再自己兜一次默认值。
//
// 端口与数据目录都是一轮一套：网关与假上游都由 env 指过来，缺了就报清楚 —— 兜底
// 散在各处时，一边改了另一边没改，症状是「连不上」而不是「配置不对」。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 被测网关的端口（`PANEL_E2E_PORT`，默认 6799）。 */
export const PANEL_PORT = Number(process.env.PANEL_E2E_PORT ?? '6799');

/** 被测实例的地址（面板与 admin RPC 都在它上面）。 */
export const BASE = `http://127.0.0.1:${PANEL_PORT}`;

/** 假上游的端口（`PANEL_E2E_UPSTREAM_PORT`，默认 6820）。 */
export const UPSTREAM_PORT = Number(process.env.PANEL_E2E_UPSTREAM_PORT ?? '6820');

/** 假上游的地址（网关那几格设置指的就是它）。 */
export const UPSTREAM_BASE = `http://127.0.0.1:${UPSTREAM_PORT}`;

/**
 * app 命令把这次运行的数据目录写在这儿（见 `panel-e2e-app.sh`）。
 *
 * 绝对路径：config 要把它原样给 bash 脚本（那里读不了 `file://`），测试进程又要
 * 拿它读文件 —— 只有绝对路径两边都认。位置不许挪，脚本与测试都按它找令牌。
 */
export const DATA_DIR_MARKER = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '.e2e',
  'tmp',
  'panel-data-dir',
);

/** 这次运行的数据目录。 */
export function dataDir(): string {
  return readFileSync(DATA_DIR_MARKER, 'utf8').trim();
}

/** 面板的访问令牌。 */
export function adminToken(): string {
  return readFileSync(`${dataDir()}/admin-token`, 'utf8').trim();
}
