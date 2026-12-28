/* How a Google plan's allowance reads in the interface. */
import type { AntigravityLimit, AntigravityLimitGroup } from "../../../external-agent/antigravity-state";
import { joinParts } from "./format";

export function limitName(limit: AntigravityLimit): string {
  const hours = /^(\d+)h$/.exec(limit.window)?.[1];
  return hours ? `${hours}-hour` : limit.window;
}

/** Whole percent. The last bit of an allowance is not shown as none. */
export function percentShown(limit: AntigravityLimit): number {
  return limit.percentLeft > 0 && limit.percentLeft < 1 ? 1 : Math.round(limit.percentLeft);
}

/** The allowance a model draws on. Google names the models of each in a sentence. */
export function groupOf(groups: readonly AntigravityLimitGroup[], modelName: string): AntigravityLimitGroup | undefined {
  const plain = modelName.replace(/\s*\([^)]*\)$/, "");
  const names = (name: string) => (name ? groups.find((group) => group.models.includes(name)) : undefined);
  return names(modelName) ?? names(plain) ?? groups[0];
}

/** "91% of 5-hour · 96% of weekly", or "" before the account has reported anything. */
export function googlePlanLeft(groups: readonly AntigravityLimitGroup[], modelName: string): string {
  const limits = groupOf(groups, modelName)?.limits ?? [];
  return joinParts([...limits].reverse().map((limit) => [`${percentShown(limit)}%`, limitName(limit)].filter(Boolean).join(" of ")));
}
