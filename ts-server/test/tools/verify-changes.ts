// ts-server/test/tools/verify-changes.ts — 门禁选择器的路径规则。
//
//   node --experimental-strip-types ts-server/test/tools/verify-changes.ts
//
// Offline: 纯函数测试，不跑门禁、不碰网络。

import { check, finish } from "../shared/harness.ts";
import { planTasks } from "../../tools/verify-changes.ts";

function same(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

console.log("门禁选择器：");

check("go/** → 只跑 check:go", same(planTasks(["go/internal/admin/api_key.go"]), ["check:go"]));
check("web/** → check:web + check:panel", same(planTasks(["web/src/features/balance/quota.tsx"]), ["check:web", "check:panel"]));
check(
  "plugins/** → check:plugins",
  same(planTasks(["plugins/zcode/index.js"]), ["check:plugins"])
);
check(
  "proto/** → proto + check:go + check:web",
  same(planTasks(["proto/agentfacade/admin/v1/admin.proto"]), ["proto", "check:go", "check:web"])
);
check("README.md → 只有 privacy", same(planTasks(["README.md"]), ["privacy"]));
check("mise.toml → 全量 check", same(planTasks(["mise.toml"]), ["check"]));
check("未知路径从严 → 全量 check", same(planTasks(["unknown/new-area.ts"]), ["check"]));
check(
  "多路径去重并保持执行顺序",
  same(planTasks(["web/src/a.ts", "go/internal/a.go", "plugins/qoder/index.js"]), [
    "check:go",
    "check:plugins",
    "check:web",
    "check:panel",
  ])
);

finish();
