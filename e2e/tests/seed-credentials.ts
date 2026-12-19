// tests/seed-credentials.ts — 给面板 e2e 的账号写一份凭据（离线测试数据）。
//
//   FACADE_DATA_DIR=<数据目录> node --experimental-strip-types \
//     tests/seed-credentials.ts minimax <accountId>
//
// 只把凭据本身铺进库，形状与插件真实存的一致；令牌是编造的样例。
// 账号行由测试用 admin RPC 建好，这里不建账号、不改开关。

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [shape, accountId] = process.argv.slice(2);

if (!process.env.FACADE_DATA_DIR) {
  throw new Error('需要 FACADE_DATA_DIR（这次运行的数据目录）');
}
if (!shape || !accountId) {
  throw new Error('用法：seed-credentials.ts <minimax> <accountId>');
}

const now = Date.now();
const hour = now + 60 * 60 * 1000;

let data: Record<string, unknown>;
switch (shape) {
  case 'minimax':
    data = {
      schemaVersion: 1,
      clientId: 'mcode-public',
      audience: 'agent-backend',
      scopes: ['agent.default'],
      region: 'cn',
      accessToken: 'e2e-TESTONLY-minimax-access', // privacy:allow — 编造的样例
      refreshToken: 'e2e-TESTONLY-minimax-refresh', // privacy:allow — 编造的样例
      tokenType: 'Bearer',
      expiresAtMs: hour,
      generation: 1,
      loginAtMs: now,
      refreshedAtMs: now,
    };
    break;
  default:
    throw new Error(`不认识的形状：${shape}`);
}

const db = new DatabaseSync(path.join(process.env.FACADE_DATA_DIR, 'agentfacade.db'));
db.prepare(
  `INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, data = excluded.data, updated_at = excluded.updated_at`,
).run(`session:provider:${accountId}`, 'session', JSON.stringify(data), now);
db.close();

console.log(JSON.stringify({ shape, account: accountId }));
