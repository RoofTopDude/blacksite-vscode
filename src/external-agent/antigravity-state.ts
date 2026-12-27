/** What the settings page shows about Antigravity. Types only: the webview imports this too. */

export type AntigravityStatus = "unknown" | "missing" | "disconnected" | "connecting" | "connected";

export interface AntigravityState {
  status: AntigravityStatus;
  version?: string;
  /** Being asked right now whether an account is signed in. */
  refreshing?: boolean;
  error?: string;
}
