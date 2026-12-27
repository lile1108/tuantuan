import fs from "node:fs";
import path from "node:path";
import type { BridgeConfig, BridgeMode } from "./types.js";

export const DEFAULT_ALLOWED_CHANNELS = ["openclaw-weixin", "weixin", "wechat"];
export const DEFAULT_TURN_TIMEOUT_MS = 12_000;
export const DEFAULT_OUTBOX_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_OUTBOX_REPORT_RETRIES = 3;
export const FIXTURE_TOKEN = "fixture-only";
export const FIXTURE_PORT = 8790;

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function loadEnvFile(envPath: string): Record<string, string> {
  if (!fs.existsSync(envPath)) {
    return {};
  }
  return parseDotEnv(fs.readFileSync(envPath, "utf8"));
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1")
    );
  } catch {
    return false;
  }
}

export function isFixtureStubUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return port === FIXTURE_PORT;
  } catch {
    return false;
  }
}

export function isSimRef(value: string): boolean {
  return value.startsWith("sim_");
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

function parsePositiveInt(value: string | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

export function loadBridgeConfig(
  overrides: Partial<BridgeConfig> = {},
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd()
): BridgeConfig {
  const dotEnv = loadEnvFile(path.resolve(cwd, ".env"));
  const get = (key: string): string | undefined => env[key] ?? dotEnv[key];

  const rawMode = (overrides.mode ?? get("NHB_MODE") ?? "fixture").trim().toLowerCase();
  const mode: BridgeMode = rawMode === "demo" ? "demo" : "fixture";

  const apiBaseUrl = (
    overrides.apiBaseUrl ??
    get("NHB_API") ??
    (mode === "fixture" ? "http://127.0.0.1:8790" : "http://127.0.0.1:8787")
  ).replace(/\/+$/, "");

  const localToken = overrides.localToken ?? get("NHB_LOCAL_TOKEN") ?? "";
  const routesPath = overrides.routesPath ?? get("NHB_ROUTES") ?? "./.local/routes.json";
  const enablePush = overrides.enablePush ?? parseBool(get("NHB_ENABLE_PUSH"), false);
  const turnTimeoutMs =
    overrides.turnTimeoutMs ?? parsePositiveInt(get("NHB_TURN_TIMEOUT_MS"), DEFAULT_TURN_TIMEOUT_MS);
  const outboxReportRetries =
    overrides.outboxReportRetries ??
    parsePositiveInt(get("NHB_OUTBOX_REPORT_RETRIES"), DEFAULT_OUTBOX_REPORT_RETRIES);
  const outboxPollIntervalMs =
    overrides.outboxPollIntervalMs ??
    parsePositiveInt(get("NHB_OUTBOX_POLL_INTERVAL_MS"), DEFAULT_OUTBOX_POLL_INTERVAL_MS);

  const rawChannels = get("NHB_ALLOWED_CHANNELS");
  const allowedChannels =
    overrides.allowedChannels ??
    (rawChannels
      ? rawChannels
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : [...DEFAULT_ALLOWED_CHANNELS]);

  const probeOnly = overrides.probeOnly ?? parseBool(get("NHB_PROBE_ONLY"), false);
  const openclawBin = overrides.openclawBin ?? get("NHB_OPENCLAW_BIN") ?? "openclaw";
  const openclawStateDir = overrides.openclawStateDir ?? get("OPENCLAW_STATE_DIR");

  return {
    mode,
    apiBaseUrl,
    localToken,
    routesPath,
    enablePush,
    turnTimeoutMs,
    outboxReportRetries,
    outboxPollIntervalMs,
    allowedChannels,
    probeOnly,
    openclawBin,
    openclawStateDir,
  };
}

export function validateConfigForDemo(config: BridgeConfig): string[] {
  const errors: string[] = [];
  if (!isLoopbackUrl(config.apiBaseUrl)) {
    errors.push("apiBaseUrl must be a local loopback URL (127.0.0.1 / localhost)");
  }
  if (!config.localToken.trim()) {
    errors.push("NHB_LOCAL_TOKEN is required");
  }
  if (config.mode === "demo") {
    if (isFixtureStubUrl(config.apiBaseUrl)) {
      errors.push("demo mode must not connect to fixture stub port 8790");
    }
    if (config.localToken === FIXTURE_TOKEN) {
      errors.push("demo mode must not use fixture-only token");
    }
  }
  return errors;
}
