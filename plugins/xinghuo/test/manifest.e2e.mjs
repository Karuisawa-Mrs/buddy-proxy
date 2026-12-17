import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureJson, withPlugin } from "./harness.mjs";

test("manifest 数据面与空能力面：只导出 manifest，不导出任何钩子", async () => {
  const expected = fixtureJson("manifest.json");
  await withPlugin({}, async (session) => {
    assert.equal(session.plugin.id, "xinghuo");
    assert.equal(session.plugin.state, "active");

    const m = session.plugin.manifest;
    assert.equal(m.id, expected.id);
    assert.equal(m.api, expected.api);
    assert.equal(m.version, expected.version);
    assert.equal(m.label, expected.label);
    assert.equal(m.login, expected.login);
    assert.equal(m.inferWith, expected.inferWith);
    assert.equal(m.defaultBaseUrl, expected.defaultBaseUrl);
    assert.deepEqual(m.allowedHosts, expected.allowedHosts);
    // 阶段2 空插件占位：不声明自有 kind / policies / quota。
    assert.equal(m.kind ?? "", "");
    assert.equal(m.policies, undefined);
    assert.equal(m.quota, undefined);

    // 没有登录链、额度、转发、凭据、模型、benefits 钩子。
    assert.deepEqual(session.plugin.capabilities, []);

    await assert.rejects(
      () => session.call("loginFlow.begin", {}, { accountId: "xh-acct" }),
      /hook not found/,
    );
    await assert.rejects(
      () => session.call("quotaProbe", { accountId: "xh-acct" }, { accountId: "xh-acct" }),
      /hook not found/,
    );
    await assert.rejects(
      () => session.call("forward", { model: "m" }, { accountId: "xh-acct" }),
      /hook not found/,
    );
  });
});
