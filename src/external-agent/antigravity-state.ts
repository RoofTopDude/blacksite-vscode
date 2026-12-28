/** What the settings page shows about Antigravity. Types only: the webview imports this too. */

export type AntigravityStatus = "unknown" | "missing" | "disconnected" | "connecting" | "connected";

/** How much of one allowance is left. */
export interface AntigravityLimit {
  /** "5h" or "weekly", as Google calls it. */
  window: string;
  percentLeft: number;
  resetsAt?: number;
}

/** Models that share their allowances. */
export interface AntigravityLimitGroup {
  name: string;
  /** Google's own sentence naming the models. */
  models: string;
  limits: AntigravityLimit[];
}

export interface AntigravityState {
  status: AntigravityStatus;
  version?: string;
  /** Being asked right now whether an account is signed in. */
  refreshing?: boolean;
  error?: string;
  /** What is left of the account's allowance, when the CLI could say, and when it said so. */
  limits?: AntigravityLimitGroup[];
  limitsAt?: number;
}
