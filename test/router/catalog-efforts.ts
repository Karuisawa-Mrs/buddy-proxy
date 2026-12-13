// test/router/catalog-efforts.ts — publishedEfforts：不知道档位就不公布旋钮。
//
//   node --experimental-strip-types test/router/catalog-efforts.ts
//
// 离线：aggregateCatalog + aggregateOpenAICatalog 是纯函数，一个上游都不问。
//
// 背景：publishedEfforts 曾经无条件返回 ["off", ...tiers]，tiers 为空时公布
// ["off"] —— 那是替模型宣称「有个能关的旋钮」，而实际上我们只是不知道它
// 支持哪些档位。客户端（pi）只能从公布列表挑档，于是只能发 off，网关把它
// 翻成 reasoning_effort:"none"，上游拒绝。钉住的行为：拿不到档位就不公布
// effort 键；只有知道可选档位时才公布 ["off", ...tiers]。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-efforts-"));
process.env.FACADE_DATA_DIR = tmp;

import type { AggregateModel, AggregateTarget } from "../../lib/catalog/aggregate.ts";
import type { CatalogGroup } from "../../lib/router/catalog.ts";
import type { CatalogModel } from "../../lib/catalog/catalog-models.ts";

const { aggregateCatalog, aggregateOpenAICatalog } = await import("../../lib/router/catalog.ts");

/** 一个已配置模型：给哪些目标、要不要公布 reasoning 与档位。 */
function configuredModel(overrides: Partial<AggregateModel> = {}): AggregateModel {
  const target: AggregateTarget = {
    group: "acme",
    upstreamModel: "m1",
    enabled: true,
    weight: 1,
    position: 0,
  };
  return {
    id: "pub-1",
    displayName: "Published One",
    reasoning: true,
    toolCall: true,
    strategy: "single",
    enabled: true,
    targets: [target],
    ...overrides,
  } as AggregateModel;
}

/** 一个上游目录模型：effortOptions 就是它报的档位。 */
function upstreamModel(overrides: Partial<CatalogModel> = {}): CatalogModel {
  return {
    id: "m1",
    displayName: "Upstream One",
    reasoning: true,
    toolCall: true,
    ...overrides,
  } as CatalogModel;
}

/** 跑一遍目录，返回公布形状里该模型的 capabilities.reasoning。 */
function publishedReasoning(
  model: AggregateModel,
  groups: CatalogGroup[],
): { supported?: boolean; effort?: string[] } | undefined {
  const entries = aggregateCatalog(groups, [model]);
  const listing = aggregateOpenAICatalog(entries);
  const entry = (listing.data ?? [])[0] as
    | { capabilities?: { reasoning?: { supported?: boolean; effort?: string[] } } }
    | undefined;
  return entry?.capabilities?.reasoning;
}

section("1. 目标没有任何档位信息 → 不公布 effort 键");
{
  const groups: CatalogGroup[] = [{ group: "acme", models: [upstreamModel({ effortOptions: undefined })] }];
  const r = publishedReasoning(configuredModel(), groups);
  check("reasoning.supported 还是 true", r?.supported === true, JSON.stringify(r));
  check("没有 effort 键", r !== undefined && !("effort" in r), JSON.stringify(r));
}

section("1b. 目标报了 effortOptions: [] → 同样不公布 effort 键");
{
  const groups: CatalogGroup[] = [{ group: "acme", models: [upstreamModel({ effortOptions: [] })] }];
  const r = publishedReasoning(configuredModel(), groups);
  check("reasoning.supported 还是 true", r?.supported === true, JSON.stringify(r));
  check("没有 effort 键", r !== undefined && !("effort" in r), JSON.stringify(r));
}

section("2. 目标有 [low, high] → 公布 [off, low, high]，off 在首位且只有一次");
{
  const groups: CatalogGroup[] = [{ group: "acme", models: [upstreamModel({ effortOptions: ["low", "high"] })] }];
  const r = publishedReasoning(configuredModel(), groups);
  check("effort 是 [off, low, high]", JSON.stringify(r?.effort) === JSON.stringify(["off", "low", "high"]), JSON.stringify(r));
  check("off 只出现一次", (r?.effort ?? []).filter((v) => v === "off").length === 1, JSON.stringify(r));
}

section("3. 目标档位里本来就含 off → off 仍然只有一次且在首位");
{
  const groups: CatalogGroup[] = [{ group: "acme", models: [upstreamModel({ effortOptions: ["low", "off", "high"] })] }];
  const r = publishedReasoning(configuredModel(), groups);
  check("effort 是 [off, low, high]", JSON.stringify(r?.effort) === JSON.stringify(["off", "low", "high"]), JSON.stringify(r));
}

section("4. reasoning: false → 不公布 effort 键");
{
  const groups: CatalogGroup[] = [{ group: "acme", models: [upstreamModel({ effortOptions: ["low", "high"] })] }];
  const r = publishedReasoning(configuredModel({ reasoning: false }), groups);
  check("没有 effort 键", r !== undefined && !("effort" in r), JSON.stringify(r));
}

fs.rmSync(tmp, { recursive: true, force: true });
finish();
