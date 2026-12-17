// plugins/tokenrhythm/test/manifest.e2e.mjs — manifest / capability surface.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

test("manifest: identity, password login, wallet quota declaration and config groups", async () => {
  await withPlugin({}, async (session) => {
    const { plugin } = session;
    assert.equal(plugin.id, "tokenrhythm");
    assert.equal(plugin.state, "active");
    assert.equal(plugin.manifest.api, "^1");
    assert.equal(plugin.manifest.label, "TokenRhythm");
    assert.equal(plugin.manifest.login, "password");
    assert.equal(plugin.manifest.inferWith, "api_key");
    assert.equal(plugin.manifest.defaultBaseUrl, "https://tokenrhythm.studio/v1");
    assert.deepEqual(plugin.manifest.allowedHosts, ["tokenrhythm.studio"]);
    assert.equal(plugin.manifest.quota.id, "tokenrhythm-wallet");
    assert.deepEqual(plugin.manifest.quota.baseUrls, ["https://tokenrhythm.studio/v1"]);
    assert.equal(plugin.manifest.quota.label, "TokenRhythm 钱包");
    assert.equal(plugin.manifest.configGroups.length, 3);
    assert.equal(plugin.manifest.configGroups[0].prefix, "TOKENRHYTHM_");
    assert.equal(plugin.manifest.configGroups[1].prefix, "TOKEN_RHYTHM_");
    assert.equal(plugin.manifest.configGroups[2].key, "TOKENRHYTHM");
    for (const group of plugin.manifest.configGroups) {
      assert.equal(group.group, "tokenrhythm");
    }
    assert.ok(plugin.capabilities.includes("quota"));
    assert.ok(plugin.capabilities.includes("login"));
    assert.ok(!plugin.capabilities.includes("forward"));
  });
});
