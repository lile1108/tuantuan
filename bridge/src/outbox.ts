import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BackendClient } from "./client.js";
import { FIXTURE_TOKEN, isFixtureStubUrl, isSimRef } from "./config.js";
import type { RedactedLogger } from "./logger.js";
import type { RouteStore } from "./routes.js";
import type { BridgeConfig, BridgeMode, OutboxResultStatus } from "./types.js";

const execFileAsync = promisify(execFile);

export interface OutboundSendRequest {
  channel: string;
  accountId: string;
  peerId: string;
  text: string;
}

export type OutboundSendOutcome =
  | { status: "submitted" }
  | { status: "rejected"; reason: string }
  | { status: "unknown"; reason: string };

export interface OutboundTransport {
  readonly isRealTransport: boolean;
  send(req: OutboundSendRequest): Promise<OutboundSendOutcome>;
}

export interface SafetyCheckResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Enforces M2 safety gates before attempting real outbound delivery.
 */
export function evaluateRealSendSafety(
  config: BridgeConfig,
  backendHealthMode: BridgeMode | null
): SafetyCheckResult {
  if (!config.enablePush) {
    return { allowed: false, reason: "push_disabled_by_default" };
  }
  if (config.mode !== "demo") {
    return { allowed: false, reason: "bridge_not_in_demo_mode" };
  }
  if (backendHealthMode !== "demo") {
    return { allowed: false, reason: "backend_not_in_demo_mode" };
  }
  if (isFixtureStubUrl(config.apiBaseUrl)) {
    return { allowed: false, reason: "fixture_port_8790_forbidden_for_real_worker" };
  }
  if (!config.localToken || config.localToken === FIXTURE_TOKEN) {
    return { allowed: false, reason: "invalid_or_fixture_token" };
  }
  return { allowed: true };
}

/**
 * OpenClaw CLI outbound transport.
 * Always invokes `openclaw` via argument array (`shell: false`), never concatenating message text into a shell command.
 */
export class OpenClawCliTransport implements OutboundTransport {
  readonly isRealTransport = true;
  private readonly openclawBin: string;
  private readonly stateDir?: string;
  private readonly timeoutMs: number;

  constructor(options: { openclawBin?: string; stateDir?: string; timeoutMs?: number } = {}) {
    this.openclawBin = options.openclawBin ?? "openclaw";
    this.stateDir = options.stateDir;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async send(req: OutboundSendRequest): Promise<OutboundSendOutcome> {
    const args = [
      "message",
      "send",
      "--channel",
      req.channel,
      "--account",
      req.accountId,
      "--target",
      req.peerId,
      "--message",
      req.text,
    ];

    const env = { ...process.env };
    if (this.stateDir) {
      env.OPENCLAW_STATE_DIR = this.stateDir;
    }

    try {
      await execFileAsync(this.openclawBin, args, {
        shell: false,
        timeout: this.timeoutMs,
        windowsHide: true,
        env,
      });
      return { status: "submitted" };
    } catch (err: unknown) {
      const e = err as { killed?: boolean; signal?: string; code?: string | number; stderr?: string };
      if (e.killed || e.signal === "SIGTERM" || e.code === "ETIMEDOUT") {
        return { status: "unknown", reason: "cli_timeout" };
      }
      const stderr = typeof e.stderr === "string" ? e.stderr.toLowerCase() : "";
      if (
        stderr.includes("not found") ||
        stderr.includes("invalid target") ||
        stderr.includes("rejected") ||
        stderr.includes("forbidden") ||
        stderr.includes("403") ||
        stderr.includes("window") ||
        stderr.includes("context_token")
      ) {
        return { status: "rejected", reason: "channel_rejected" };
      }
      return { status: "unknown", reason: "cli_ambiguous_error" };
    }
  }
}

export interface OutboxProcessResult {
  outcome: "blocked" | "empty" | "claim_error" | "processed";
  reason?: string;
  jobId?: string;
  reportedStatus?: OutboxResultStatus;
  reportOk?: boolean;
}

export interface OutboxProcessorDeps {
  config: BridgeConfig;
  client: BackendClient;
  routes: RouteStore;
  transport: OutboundTransport;
  logger: RedactedLogger;
  now?: () => number;
  /** Hard upper bound for a single transport.send() call before marking status="unknown" without retry. */
  sendTimeoutMs?: number;
}

export class OutboxProcessor {
  private readonly deps: OutboxProcessorDeps;
  private readonly now: () => number;
  private readonly sendTimeoutMs: number;

  constructor(deps: OutboxProcessorDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.sendTimeoutMs = deps.sendTimeoutMs ?? 20_000;
  }

  private async invokeTransportOnce(req: OutboundSendRequest): Promise<OutboxResultStatus> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race<OutboundSendOutcome>([
        this.deps.transport.send(req),
        new Promise<OutboundSendOutcome>((resolve) => {
          timer = setTimeout(() => resolve({ status: "unknown", reason: "transport_timeout" }), this.sendTimeoutMs);
        }),
      ]);
      if (outcome && (outcome.status === "submitted" || outcome.status === "rejected" || outcome.status === "unknown")) {
        return outcome.status;
      }
      return "unknown";
    } catch {
      return "unknown";
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async processNext(): Promise<OutboxProcessResult> {
    const { config, client, routes, transport, logger } = this.deps;

    // For real transport, check health and all M2 safety gates BEFORE claiming anything.
    if (transport.isRealTransport) {
      const healthRes = await client.getHealth();
      const healthMode = healthRes.ok && healthRes.health.ok ? healthRes.health.mode : null;
      const safety = evaluateRealSendSafety(config, healthMode);
      if (!safety.allowed) {
        logger.log({
          event: "outbox_gate",
          status: "blocked",
          error_code: safety.reason,
        });
        return { outcome: "blocked", reason: safety.reason };
      }
    }

    const claimedAt = this.now();
    const claimRes = await client.claimOutbox();
    if (!claimRes.ok) {
      logger.log({
        event: "outbox_claim",
        status: "error",
        http_status: claimRes.httpStatus,
        error_code: claimRes.errorCode ?? claimRes.kind,
      });
      return { outcome: "claim_error", reason: claimRes.kind };
    }

    if (!claimRes.claim) {
      return { outcome: "empty" };
    }

    const claim = claimRes.claim;

    // Check local deadline before attempting send.
    const elapsedBeforeSend = this.now() - claimedAt;
    if (claim.valid_for_ms <= 0 || elapsedBeforeSend >= claim.valid_for_ms) {
      const report = await client.reportOutboxResult(
        claim.job_id,
        "skipped",
        config.outboxReportRetries
      );
      logger.log({
        event: "outbox_send",
        status: "skipped_expired",
        job_id: claim.job_id,
        account_ref: claim.account_ref,
        peer_ref: claim.peer_ref,
        duration_ms: this.now() - claimedAt,
      });
      return {
        outcome: "processed",
        jobId: claim.job_id,
        reportedStatus: "skipped",
        reportOk: report.ok,
      };
    }

    // Never allow sim_* references in real transport or demo mode.
    if (
      (transport.isRealTransport || config.mode === "demo") &&
      (isSimRef(claim.account_ref) || isSimRef(claim.peer_ref))
    ) {
      const report = await client.reportOutboxResult(
        claim.job_id,
        "skipped",
        config.outboxReportRetries
      );
      logger.log({
        event: "outbox_send",
        status: "skipped_sim_ref_blocked",
        job_id: claim.job_id,
        account_ref: claim.account_ref,
        peer_ref: claim.peer_ref,
      });
      return {
        outcome: "processed",
        jobId: claim.job_id,
        reportedStatus: "skipped",
        reportOk: report.ok,
      };
    }

    const route = routes.resolveOutbound(claim.account_ref, claim.peer_ref);
    if (!route || !config.allowedChannels.includes(route.channel)) {
      const report = await client.reportOutboxResult(
        claim.job_id,
        "skipped",
        config.outboxReportRetries
      );
      logger.log({
        event: "outbox_send",
        status: "skipped_missing_route",
        job_id: claim.job_id,
        account_ref: claim.account_ref,
        peer_ref: claim.peer_ref,
      });
      return {
        outcome: "processed",
        jobId: claim.job_id,
        reportedStatus: "skipped",
        reportOk: report.ok,
      };
    }

    // Re-check deadline right before invoking transport.
    if (this.now() - claimedAt >= claim.valid_for_ms) {
      const report = await client.reportOutboxResult(
        claim.job_id,
        "skipped",
        config.outboxReportRetries
      );
      logger.log({
        event: "outbox_send",
        status: "skipped_deadline_passed",
        job_id: claim.job_id,
        account_ref: claim.account_ref,
        peer_ref: claim.peer_ref,
      });
      return {
        outcome: "processed",
        jobId: claim.job_id,
        reportedStatus: "skipped",
        reportOk: report.ok,
      };
    }

    // Attempt delivery ONCE with a hard timeout guard. Never retry sending on ambiguity, timeout, or error.
    const status: OutboxResultStatus = await this.invokeTransportOnce({
      channel: route.channel,
      accountId: route.account_id,
      peerId: route.peer_id,
      text: claim.text,
    });

    // Report result; only result reporting is retried idempotently.
    const report = await client.reportOutboxResult(
      claim.job_id,
      status,
      config.outboxReportRetries
    );

    logger.log({
      event: "outbox_send",
      status,
      job_id: claim.job_id,
      account_ref: claim.account_ref,
      peer_ref: claim.peer_ref,
      duration_ms: this.now() - claimedAt,
      http_status: report.httpStatus,
      error_code: report.ok ? undefined : report.errorCode ?? report.kind,
    });

    return {
      outcome: "processed",
      jobId: claim.job_id,
      reportedStatus: status,
      reportOk: report.ok,
    };
  }
}
