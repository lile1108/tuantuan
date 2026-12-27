export type BridgeMode = "fixture" | "demo";

export type TurnKind = "text" | "voice_transcript";

export interface HealthResponse {
  ok: boolean;
  mode: BridgeMode;
}

export interface TurnRequest {
  account_ref: string;
  peer_ref: string;
  event_id: string;
  kind: TurnKind;
  text: string;
}

export interface TurnReplyResponse {
  action: "reply";
  text: string;
}

export interface TurnIgnoreResponse {
  action: "ignore";
}

export type TurnResponse = TurnReplyResponse | TurnIgnoreResponse;

export interface OutboxClaim {
  job_id: string;
  account_ref: string;
  peer_ref: string;
  text: string;
  valid_for_ms: number;
}

export type OutboxResultStatus = "submitted" | "rejected" | "skipped" | "unknown";

export interface RouteEntry {
  /** Local reference sent to backend (sim_* only in fixture mode). */
  account_ref: string;
  /** Local peer reference sent to backend (sim_* only in fixture mode). */
  peer_ref: string;
  /** OpenClaw channel ID (e.g. "openclaw-weixin"). */
  channel: string;
  /** Real or simulated OpenClaw accountId. */
  account_id: string;
  /** Real or simulated WeChat peer/session target ID. */
  peer_id: string;
}

export interface RoutesFile {
  mode: BridgeMode;
  routes: RouteEntry[];
}

export interface BridgeConfig {
  mode: BridgeMode;
  apiBaseUrl: string;
  localToken: string;
  routesPath: string;
  enablePush: boolean;
  turnTimeoutMs: number;
  outboxReportRetries: number;
  outboxPollIntervalMs: number;
  allowedChannels: string[];
  probeOnly: boolean;
  openclawBin: string;
  openclawStateDir?: string;
}

export interface RedactedLogEntry {
  ts: string;
  event: string;
  status: string;
  duration_ms?: number;
  account_ref?: string;
  peer_ref?: string;
  job_id?: string;
  http_status?: number;
  error_code?: string;
  detail?: Record<string, string | number | boolean>;
}
