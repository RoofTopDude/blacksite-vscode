/** What is left of the signed-in account's allowance, from `agy usage --json`. */

import { execFile } from "node:child_process";
import { antigravityEnv } from "./antigravity-cli.js";
import type { AntigravityLimitGroup } from "./antigravity-state.js";

const TIMEOUT_MS = 30_000;

/** Rejects when it cannot be read; versions of the CLI before the command existed cannot. */
export function readAntigravityUsage(executable: string, cwd: string, options: { telemetry: boolean }): Promise<AntigravityLimitGroup[]> {
  const env = { ...antigravityEnv(process.env), ...(options.telemetry ? {} : { ANTIGRAVITY_DISABLE_TELEMETRY: "true" }) };
  return new Promise((resolve, reject) => {
    execFile(executable, ["usage", "--json"], { cwd, env, windowsHide: true, timeout: TIMEOUT_MS }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(limitGroups(JSON.parse(stdout))); } catch (problem) { reject(problem as Error); }
    });
  });
}

/** Everything is optional: it is another program's output, and a part that is odd is left out. */
export function limitGroups(output: unknown): AntigravityLimitGroup[] {
  const groups = (output as { command?: { data?: { groups?: unknown } } } | undefined)?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group: { name?: unknown; description?: unknown; buckets?: unknown } | null) => {
    if (typeof group?.name !== "string" || !Array.isArray(group.buckets)) return [];
    const limits = group.buckets.flatMap((bucket: { window?: unknown; remaining_fraction?: unknown; reset_time?: unknown } | null) => {
      const left = bucket?.remaining_fraction;
      if (typeof left !== "number" || !Number.isFinite(left)) return [];
      const resetsAt = typeof bucket?.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      return [{
        window: typeof bucket?.window === "string" ? bucket.window : "", percentLeft: Math.max(0, Math.min(100, left * 100)),
        ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      }];
    });
    return limits.length ? [{ name: group.name, models: typeof group.description === "string" ? group.description : "", limits }] : [];
  });
}
