// test/dialect/convert-unknown.ts — 枢轴对未知方言必须抛错，不许当 responses 静默转。
//
//   node --experimental-strip-types test/dialect/convert-unknown.ts

import "../shared/data-dir-setup.ts";
import { check, finish } from "../shared/harness.ts";
import { convertRequest, convertResponse } from "../../lib/dialect/convert.ts";

const bogus = "bogus" as never;

function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

check(
  "convertRequest 未知 from 抛错",
  throws(() => convertRequest({}, bogus, "openai")),
);
check(
  "convertRequest 未知 to 抛错",
  throws(() => convertRequest({}, "openai", bogus)),
);
check(
  "convertResponse 未知 from 抛错",
  throws(() => convertResponse({}, bogus, "openai", "m")),
);
check(
  "convertResponse 未知 to 抛错",
  throws(() => convertResponse({}, "openai", bogus, "m")),
);
check(
  "convertRequest responses→openai 正常",
  !throws(() => convertRequest({ input: "hi" }, "responses", "openai")),
);

finish();
