import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest/capabilities: China Qoder pins cn regions, endpoints and allowlist", async () => {
  await withPlugin({ nowMs: 1700000000000 }, async (session) => {
    assert.equal(session.plugin.id, "qoder-cn");
    assert.equal(session.plugin.state, "active");
    const m = session.plugin.manifest;
    assert.equal(m.kind, "qoder");
    assert.equal(m.label, "Qoder（中国区）");
    assert.equal(m.login, "device");
    assert.equal(m.inferWith, "session");
    assert.deepEqual(m.regions, ["cn"]);
    assert.deepEqual(m.policies, ["single", "fallback"]);
    assert.equal(m.defaultBaseUrl, "https://gateway.qoder.com.cn");
    for (const host of ["qoder.cn", "openapi.qoder.com.cn", "gateway.qoder.com.cn"]) {
      assert.ok(m.allowedHosts.includes(host), `allowedHosts missing ${host}`);
    }
    for (const host of ["qoder.com", "openapi.qoder.sh", "api2.qoder.sh"]) {
      assert.ok(!m.allowedHosts.includes(host), `cn plugin must not allow ${host}`);
    }
    assert.deepEqual(m.configGroups, [{ prefix: "QODER_", group: "qoder" }]);
    for (const cap of ["forward", "quota", "credential", "login", "models", "benefits"]) {
      assert.ok(session.plugin.capabilities.includes(cap), `missing capability ${cap}`);
    }
    // The standalone repo root ships its own impl.js and never imports a sibling plugin.
    const path = session.plugin.path;
    assert.ok(path.endsWith("plugins/qoder-cn"), `unexpected plugin path ${path}`);
  });
});

test("models: China catalog drops deepseek-flash even with region=global", async () => {
  await withPlugin({ nowMs: 1700000000000 }, async (session) => {
    const models = await session.call("models", { region: "global" });
    assert.ok(Array.isArray(models));
    assert.equal(models.length, 12);
    const ids = models.map((m) => m.id);
    assert.ok(!ids.includes("deepseek-flash"), "cn plugin drops deepseek-flash");
    const auto = models.find((m) => m.id === "auto");
    assert.deepEqual(auto.effortOptions, ["low", "medium", "high", "max"]);
    assert.equal(auto.credits, 0.5);
    assert.equal(models.find((m) => m.id === "qwen3.7-plus").credits, 0.1);
  });
});
