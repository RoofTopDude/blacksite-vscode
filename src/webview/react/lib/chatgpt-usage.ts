/* How ChatGPT plan usage reads in the interface: a chat's estimated credits, and what is left. */
import type { ChatGptLimit, ChatGptLimitWindow } from "@blacksite-agent/llm";
import { joinParts } from "./format";

export function limitWindowName(window: ChatGptLimitWindow): string {
  const minutes = window.windowDurationMins;
  if (!minutes) return "";
  return minutes % 1440 === 0 ? `${minutes / 1440}-day` : minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`;
}

export function percentLeft(window: ChatGptLimitWindow): number {
  return Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)));
}

/** "62% of 5-hour · 81% of 7-day", or "" before the account has reported anything. */
export function planLeft(limits: readonly ChatGptLimit[]): string {
  const limit = limits.find((entry) => entry.limitId === "codex") ?? limits[0];
  return joinParts([limit?.primary, limit?.secondary].map((window) =>
    window && Number.isFinite(window.usedPercent) ? [`${percentLeft(window)}%`, limitWindowName(window)].filter(Boolean).join(" of ") : ""));
}

export function chatCredits(usage: { credits: number; partial: boolean }): string {
  const { credits, partial } = usage;
  if (credits <= 0) return partial ? "no rate known" : "0 credits";
  const amount = credits < 0.1 ? "under 0.1" : credits < 10 ? credits.toFixed(1) : Math.round(credits).toLocaleString("en-US");
  return `${partial ? "at least " : credits < 0.1 ? "" : "about "}${amount} credits`;
}
