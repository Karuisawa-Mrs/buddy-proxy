// plugins/sensenova/test/manifest.e2e.mjs — manifest / capability surface.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest: identity, password login, hosts, quota declaration and capabilities", async () => {
  await withPlugin({}, async (session) => {
    const { plugin } = session;
    assert.equal(plugin.id, "sensenova");
    assert.equal(plugin.state, "active");
    assert.equal(plugin.manifest.api, "^1");
    assert.equal(plugin.manifest.label, "SenseNova");
    assert.equal(plugin.manifest.login, "password");
    assert.equal(plugin.manifest.inferWith, "api_key");
    assert.equal(plugin.manifest.defaultBaseUrl, "https://token.sensenova.cn/v1");
    assert.deepEqual(
      [...plugin.manifest.allowedHosts].sort(),
      ["iam.sensecoreapi.cn", "platform.sensenova.cn", "token.sensenova.cn"],
    );
    assert.equal(plugin.manifest.quota.id, "sensenova-pools");
    assert.deepEqual(plugin.manifest.quota.baseUrls, ["https://token.sensenova.cn/v1"]);
    assert.equal(plugin.manifest.quota.label, "SenseNova 资源池");
    assert.equal(plugin.manifest.configGroups[0].prefix, "SENSENOVA_");
    assert.equal(plugin.manifest.configGroups[0].group, "sensenova");
    assert.ok(plugin.capabilities.includes("quota"));
    assert.ok(plugin.capabilities.includes("login"));
  });
});
