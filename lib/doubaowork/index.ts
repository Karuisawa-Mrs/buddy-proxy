// lib/doubaowork/index.ts — Doubao Work, as one built-in platform plugin.

import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import { doubaoworkKind } from "./kind.ts";
import { doubaoworkLoginFlow } from "./auth/login.ts";
import { doubaoworkHealth } from "./health.ts";
import { doubaoworkCredential } from "./credential.ts";
import { toDoubaoWork } from "./deliver.ts";

export const doubaoworkPlugin: PlatformPlugin = {
  id: "doubaowork",
  get kind() {
    return doubaoworkKind;
  },
  apply(ctx) {
    ctx.login({ kind: "doubaowork", flow: doubaoworkLoginFlow });
    ctx.health(doubaoworkHealth);
    ctx.credential(doubaoworkCredential);
    ctx.forward(toDoubaoWork);
  },
};
