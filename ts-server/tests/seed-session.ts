// tests/seed-session.ts — 给面板 e2e 的账号写一份会话（离线测试数据）。
//
//   FACADE_DATA_DIR=<数据目录> node --experimental-strip-types \
//     tests/seed-session.ts <platform> <accountId> [accessToken]
//
// 只把会话铺进库，形状与插件真实保存的一致；令牌是编造的样例，假上游不看它们。
// 「排队中」等状态仍由真实请求与假上游推出来，不是写进去的。

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [platform, accountId, accessToken] = process.argv.slice(2);

if (!process.env.FACADE_DATA_DIR) {
  throw new Error('需要 FACADE_DATA_DIR（这次运行的数据目录）');
}
if (!platform || !accountId) {
  throw new Error('用法：seed-session.ts <platform> <accountId>');
}

const now = Date.now();
const year = now + 365 * 24 * 3600 * 1000;
const TOKEN = accessToken || 'dt-E2E-TESTONLY-access'; // privacy:allow — 编造的样例

function qoder(region: 'global' | 'cn') {
  return {
    schemaVersion: 1,
    region,
    clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
    accessToken: TOKEN, // privacy:allow — 编造的样例
    refreshToken: 'drt-E2E-TESTONLY-refresh', // privacy:allow — 编造的样例
    userId: '00000000-0000-0000-0000-000000000000',
    expiresAtMs: year,
    refreshExpiresAtMs: year,
    machineId: '00000000-0000-4000-8000-000000000000',
    machineToken: 'e2e-machine-token',
    machineType: 'e2e-machine-type',
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

function workBuddy() {
  return {
    accessToken: TOKEN, // privacy:allow — 编造的样例
    refreshToken: 'drt-E2E-TESTONLY-refresh', // privacy:allow — 编造的样例
    uid: '00000000-0000-0000-0000-000000000000',
    nickname: 'e2e',
    domain: 'www.workbuddy.cn',
    region: 'cn' as const,
    generation: 1,
    expiresAtMs: year,
    refreshExpiresAtMs: year,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

let session: Record<string, unknown>;
switch (platform) {
  case 'qoder':
    session = qoder('global');
    break;
  case 'qoder-cn':
    session = qoder('cn');
    break;
  case 'workbuddy-cn':
    session = workBuddy();
    break;
  default:
    throw new Error(`这个平台没有可铺的会话：${platform}`);
}

const db = new DatabaseSync(path.join(process.env.FACADE_DATA_DIR, 'agentfacade.db'));
db.prepare(
  `INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, 'session', ?, ?)
   ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, data = excluded.data, updated_at = excluded.updated_at`,
).run(`session:provider:${accountId}`, JSON.stringify(session), now);
db.close();

console.log(JSON.stringify({ account: accountId, platform }));
