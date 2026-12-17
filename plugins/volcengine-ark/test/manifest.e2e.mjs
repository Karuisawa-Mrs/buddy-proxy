import assert from "node:assert/strict";
import { test } from "node:test";
import { fixtureJson, withPlugin } from "./harness.mjs";

test("manifest：宿主解码结果与 fixtures/manifest.json 一致，登录走 code 两段式", async () => {
  await withPlugin({}, async (session) => {
    const manifest = session.plugin.manifest;
    assert.deepEqual(manifest, fixtureJson("manifest.json"));
    assert.equal(manifest.login, "code");
    assert.equal(manifest.inferWith, "api_key");
    assert.ok(manifest.allowedHosts.includes("signin.volcengine.com"));
    assert.ok(manifest.allowedHosts.includes("open.volcengineapi.com"));
    assert.deepEqual(
      manifest.quota.baseUrls,
      [
        "https://ark.cn-beijing.volces.com/api/v3",
        "https://ark.cn-beijing.volces.com/api/plan/v3",
        "https://ark.cn-beijing.volces.com/api/coding/v3",
      ],
    );
    assert.deepEqual(
      manifest.quota.fields.map((f) => f.name),
      ["access_key", "secret_key"],
    );
  });
});
