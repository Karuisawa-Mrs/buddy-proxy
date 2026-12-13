// test/route/session-header-injection.ts — 头模板注入的真实入口自测（全部离线）。
//
//   node --experimental-strip-types test/route/session-header-injection.ts
//
// 放在 test/route/ 而不是 test/system/：写授权是 test/route/**，且 test/route/session-id.ts
// 已有同样先例（门禁任务按这个路径接线）。
//
// 覆盖：resolveForwardedHeaders 在模板带 {session-id} 时，只带某一种会话头拼法
// 的请求能不能取到会话（opencode 的两种拼法之前只在用量归因那条链里认，模板
// 注入这条链不认 → 整请求 400）。取不到会话仍然 400 —— 判据不许做成恒真。

import "../shared/data-dir-setup.ts";
import { check, finish, section } from "../shared/harness.ts";
import { resolveForwardedHeaders } from "../../lib/system/header-injection.ts";
import type { HeaderTemplate } from "../../lib/system/header-templates.ts";

const templates: HeaderTemplate[] = [{ name: "x-opencode-session", value: "{session-id}" }];

function inject(headers: Record<string, string>) {
  return resolveForwardedHeaders("plat-open", "Plat", templates, headers, {});
}

section("只带一种会话头拼法：注入成功且渲染出该会话 id");

{
  const got = inject({ "x-opencode-session-id": "ses-oc-1" });
  check("x-opencode-session-id → ok", got.ok === true, JSON.stringify(got));
  if (got.ok) check("渲染出的头值就是该会话 id", got.headers["x-opencode-session"] === "ses-oc-1", JSON.stringify(got.headers));
}
{
  const got = inject({ "x-opencode-session": "ses-oc-2" });
  check("x-opencode-session → ok", got.ok === true, JSON.stringify(got));
  if (got.ok) check("渲染出的头值就是该会话 id", got.headers["x-opencode-session"] === "ses-oc-2", JSON.stringify(got.headers));
}
{
  // pi 子代理：affinity 里是父会话 id，取到的必须是 x-pi-session-id 里的子会话。
  const got = inject({ "x-pi-session-id": "ses-child", "x-session-affinity": "ses-parent" });
  check("pi 子会话优先于 affinity（父）", got.ok === true && got.headers["x-opencode-session"] === "ses-child", JSON.stringify(got));
}

section("取不到会话：仍然 400");

{
  const got = inject({});
  check("没有任何会话标识 → 打回", got.ok === false && got.message.includes("会话标识"), JSON.stringify(got));
}

finish();
