import type {
  HealthResponse,
  OutboxClaim,
  OutboxResultStatus,
  TurnRequest,
  TurnResponse,
} from "./types.js";
import { isLoopbackUrl } from "./config.js";

export interface TurnTimingBreakdown {
  backendHeadersMs: number;
  backendParseMs: number;
  backendTotalMs: number;
}

export type TurnCallResult =
  | {
      ok: true;
      response: TurnResponse;
      httpStatus: number;
      durationMs: number;
      timing: TurnTimingBreakdown;
    }
  | {
      ok: false;
      kind:
        | "unauthorized"
        | "unbound"
        | "invalid"
        | "unavailable"
        | "http_error"
        | "invalid_response"
        | "timeout"
        | "network_error";
      httpStatus?: number;
      errorCode?: string;
      durationMs: number;
      timing: TurnTimingBreakdown;
    };

export type OutboxClaimResult =
  | { ok: true; claim: OutboxClaim | null; httpStatus: number }
  | { ok: false; kind: string; httpStatus?: number; errorCode?: string };

export type OutboxReportResult =
  | { ok: true; httpStatus: number }
  | { ok: false; kind: string; httpStatus?: number; errorCode?: string };

export interface BackendClientOptions {
  apiBaseUrl: string;
  localToken: string;
  turnTimeoutMs?: number;
  outboxTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function parseErrorCode(payload: unknown): string | undefined {
  if (payload && typeof payload === "object" && "error" in payload) {
    const err = (payload as Record<string, unknown>).error;
    if (typeof err === "string") return err;
  }
  return undefined;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

export class BackendClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly turnTimeoutMs: number;
  private readonly outboxTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BackendClientOptions) {
    if (!isLoopbackUrl(options.apiBaseUrl)) {
      throw new Error("BackendClient only permits loopback URLs (127.0.0.1 / localhost)");
    }
    this.baseUrl = options.apiBaseUrl.replace(/\/+$/, "");
    this.token = options.localToken;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 12_000;
    this.outboxTimeoutMs = options.outboxTimeoutMs ?? 5_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  async getHealth(): Promise<{ ok: true; health: HealthResponse } | { ok: false; kind: string; httpStatus?: number }> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(this.outboxTimeoutMs),
      });
      if (!res.ok) {
        return { ok: false, kind: "http_error", httpStatus: res.status };
      }
      const data: unknown = await res.json();
      if (
        !data ||
        typeof data !== "object" ||
        typeof (data as Record<string, unknown>).ok !== "boolean" ||
        ((data as Record<string, unknown>).mode !== "fixture" &&
          (data as Record<string, unknown>).mode !== "demo")
      ) {
        return { ok: false, kind: "invalid_response", httpStatus: res.status };
      }
      return { ok: true, health: data as HealthResponse };
    } catch (err) {
      if (isAbortError(err)) return { ok: false, kind: "timeout" };
      return { ok: false, kind: "network_error" };
    }
  }

  /**
   * Sends POST /v1/turn once. Never retries automatically on timeout or failure.
   * Captures monotonic stage timings (headers TTFB + JSON parse).
   */
  async postTurn(req: TurnRequest): Promise<TurnCallResult> {
    const t0 = performance.now();
    let headersMs = 0;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/turn`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(this.turnTimeoutMs),
      });

      const tHeaders = performance.now();
      headersMs = Number((tHeaders - t0).toFixed(2));
      let data: unknown = null;
      try {
        data = await res.json();
      } catch {
        const tEnd = performance.now();
        const parseMs = Number((tEnd - tHeaders).toFixed(2));
        const totalMs = Number((tEnd - t0).toFixed(2));
        return {
          ok: false,
          kind: "invalid_response",
          httpStatus: res.status,
          durationMs: Math.round(totalMs),
          timing: { backendHeadersMs: headersMs, backendParseMs: parseMs, backendTotalMs: totalMs },
        };
      }

      const tEnd = performance.now();
      const parseMs = Number((tEnd - tHeaders).toFixed(2));
      const totalMs = Number((tEnd - t0).toFixed(2));
      const timing: TurnTimingBreakdown = {
        backendHeadersMs: headersMs,
        backendParseMs: parseMs,
        backendTotalMs: totalMs,
      };
      const durationMs = Math.round(totalMs);

      if (!res.ok) {
        const errorCode = parseErrorCode(data);
        if (res.status === 401) {
          return { ok: false, kind: "unauthorized", httpStatus: 401, errorCode, durationMs, timing };
        }
        if (res.status === 403) {
          return { ok: false, kind: "unbound", httpStatus: 403, errorCode, durationMs, timing };
        }
        if (res.status === 422) {
          return { ok: false, kind: "invalid", httpStatus: 422, errorCode, durationMs, timing };
        }
        if (res.status === 503) {
          return { ok: false, kind: "unavailable", httpStatus: 503, errorCode, durationMs, timing };
        }
        return { ok: false, kind: "http_error", httpStatus: res.status, errorCode, durationMs, timing };
      }

      if (!data || typeof data !== "object") {
        return { ok: false, kind: "invalid_response", httpStatus: res.status, durationMs, timing };
      }

      const obj = data as Record<string, unknown>;
      if (obj.action === "ignore") {
        return { ok: true, response: { action: "ignore" }, httpStatus: res.status, durationMs, timing };
      }
      if (obj.action === "reply" && isNonEmptyString(obj.text)) {
        return {
          ok: true,
          response: { action: "reply", text: obj.text },
          httpStatus: res.status,
          durationMs,
          timing,
        };
      }

      return { ok: false, kind: "invalid_response", httpStatus: res.status, durationMs, timing };
    } catch (err) {
      const tEnd = performance.now();
      const totalMs = Number((tEnd - t0).toFixed(2));
      const timing: TurnTimingBreakdown = {
        backendHeadersMs: headersMs || totalMs,
        backendParseMs: 0,
        backendTotalMs: totalMs,
      };
      const durationMs = Math.round(totalMs);
      if (isAbortError(err)) {
        return { ok: false, kind: "timeout", durationMs, timing };
      }
      return { ok: false, kind: "network_error", durationMs, timing };
    }
  }

  async claimOutbox(): Promise<OutboxClaimResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/outbox/claim`, {
        method: "POST",
        headers: this.authHeaders(),
        body: "{}",
        signal: AbortSignal.timeout(this.outboxTimeoutMs),
      });

      if (res.status === 204) {
        return { ok: true, claim: null, httpStatus: 204 };
      }

      let data: unknown = null;
      try {
        data = await res.json();
      } catch {
        return { ok: false, kind: "invalid_response", httpStatus: res.status };
      }

      if (!res.ok) {
        return {
          ok: false,
          kind: res.status === 401 ? "unauthorized" : "http_error",
          httpStatus: res.status,
          errorCode: parseErrorCode(data),
        };
      }

      if (!data || typeof data !== "object") {
        return { ok: false, kind: "invalid_response", httpStatus: res.status };
      }
      const obj = data as Record<string, unknown>;
      if (
        !isNonEmptyString(obj.job_id) ||
        !isNonEmptyString(obj.account_ref) ||
        !isNonEmptyString(obj.peer_ref) ||
        !isNonEmptyString(obj.text) ||
        typeof obj.valid_for_ms !== "number" ||
        !Number.isFinite(obj.valid_for_ms) ||
        obj.valid_for_ms < 0
      ) {
        return { ok: false, kind: "invalid_response", httpStatus: res.status };
      }

      return {
        ok: true,
        httpStatus: res.status,
        claim: {
          job_id: obj.job_id,
          account_ref: obj.account_ref,
          peer_ref: obj.peer_ref,
          text: obj.text,
          valid_for_ms: obj.valid_for_ms,
        },
      };
    } catch (err) {
      if (isAbortError(err)) return { ok: false, kind: "timeout" };
      return { ok: false, kind: "network_error" };
    }
  }

  /**
   * Reports outbox delivery result. Safe to retry with the same status.
   */
  async reportOutboxResult(
    jobId: string,
    status: OutboxResultStatus,
    retries = 3,
    retryDelayMs = 250
  ): Promise<OutboxReportResult> {
    const encodedId = encodeURIComponent(jobId);
    let lastError: OutboxReportResult = { ok: false, kind: "network_error" };

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/v1/outbox/${encodedId}/result`, {
          method: "POST",
          headers: this.authHeaders(),
          body: JSON.stringify({ status }),
          signal: AbortSignal.timeout(this.outboxTimeoutMs),
        });

        let data: unknown = null;
        try {
          data = await res.json();
        } catch {
          lastError = { ok: false, kind: "invalid_response", httpStatus: res.status };
          if (attempt < retries) await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }

        if (res.ok && data && typeof data === "object" && (data as Record<string, unknown>).ok === true) {
          return { ok: true, httpStatus: res.status };
        }

        const errorCode = parseErrorCode(data);
        // 404/409/422/401 are terminal; do not retry.
        if (res.status >= 400 && res.status < 500) {
          return {
            ok: false,
            kind:
              res.status === 409
                ? "conflict"
                : res.status === 404
                  ? "not_found"
                  : res.status === 401
                    ? "unauthorized"
                    : "http_error",
            httpStatus: res.status,
            errorCode,
          };
        }

        lastError = { ok: false, kind: "http_error", httpStatus: res.status, errorCode };
      } catch (err) {
        lastError = { ok: false, kind: isAbortError(err) ? "timeout" : "network_error" };
      }

      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }

    return lastError;
  }
}
