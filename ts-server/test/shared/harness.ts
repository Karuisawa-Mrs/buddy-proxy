// test/shared/harness.ts — 离线工具脚本共用的断言计数与收尾。
//
//   import { check, finish } from "../shared/harness.ts";
//
// Offline: 旧 TS 网关的 startGateway helper 已随 ts-server/lib 一起删除。

let passCount = 0;
let failCount = 0;

/** 记一条断言：通过就打印 ok，失败就打印 FAIL（带细节）。 */
export function check(name: string, ok: boolean, detail?: string): void {
  if (ok) {
    passCount++;
    console.log(`  ok   ${name}`);
  } else {
    failCount++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** 收尾：打汇总，然后按失败数退出。 */
export function finish(): never {
  console.log("");
  console.log(`结果 pass=${passCount} fail=${failCount}`);
  process.exit(failCount === 0 ? 0 : 1);
}
