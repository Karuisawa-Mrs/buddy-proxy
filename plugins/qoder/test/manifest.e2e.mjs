import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest/capabilities: global Qoder pins regions, endpoints and allowlist", async () => {
  await withPlugin({ nowMs: 1700000000000 }, async (session) => {
    assert.equal(session.plugin.id, "qoder");
    assert.equal(session.plugin.state, "active");
    const m = session.plugin.manifest;
    assert.equal(m.kind, "qoder");
    assert.equal(m.login, "device");
    assert.equal(m.inferWith, "session");
    assert.deepEqual(m.regions, ["global"]);
    assert.deepEqual(m.policies, ["single", "fallback"]);
    assert.equal(m.defaultBaseUrl, "https://api2.qoder.sh");
    for (const host of ["qoder.com", "openapi.qoder.sh", "api2.qoder.sh"]) {
      assert.ok(m.allowedHosts.includes(host), `allowedHosts missing ${host}`);
    }
    for (const host of ["qoder.cn", "openapi.qoder.com.cn", "gateway.qoder.com.cn"]) {
      assert.ok(!m.allowedHosts.includes(host), `global plugin must not allow ${host}`);
    }
    assert.deepEqual(m.configGroups, [{ prefix: "QODER_", group: "qoder" }]);
    for (const cap of ["forward", "quota", "credential", "login", "models", "benefits"]) {
      assert.ok(session.plugin.capabilities.includes(cap), `missing capability ${cap}`);
    }
  });
});

test("models: global catalog keeps deepseek-flash even with region=cn", async () => {
  await withPlugin({ nowMs: 1700000000000 }, async (session) => {
    const models = await session.call("models", { region: "cn" });
    assert.ok(Array.isArray(models));
    assert.equal(models.length, 13);
    const ids = models.map((m) => m.id);
    assert.ok(ids.includes("deepseek-flash"), "global plugin keeps deepseek-flash");
    const auto = models.find((m) => m.id === "auto");
    assert.deepEqual(auto.effortOptions, ["low", "medium", "high", "max"]);
    assert.equal(auto.credits, 0.5);
    assert.equal(auto.maxOutputTokens, 65536);
    const qwen = models.find((m) => m.id === "qwen3.7-plus");
    assert.equal(qwen.reasoning, false);
    assert.equal(qwen.credits, 0.1);
  });
});
