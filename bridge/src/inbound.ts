import type { BackendClient } from "./client.js";
import type { RedactedLogger } from "./logger.js";
import {
  inspectInboundFields,
  normalizeInboundEvent,
  type InboundContextLike,
  type InboundEventLike,
} from "./normalize.js";
import type { RouteStore } from "./routes.js";

export const BUSY_FALLBACK_REPLY = "奶黄包刚刚有点忙，没来得及回你，请稍后再发一次吧。";
export const ERROR_FALLBACK_REPLY = "奶黄包刚刚开小差了，请稍后再试试吧。";

/**
 * OpenClaw before_dispatch claim return value.
 * - { handled: true, text } replies directly and blocks default agent dispatch.
 * - { handled: true } swallows silently and blocks default agent dispatch.
 * - undefined passes through (ONLY used for non-WeChat channels).
 */
export interface BeforeDispatchResult {
  handled: boolean;
  text?: string;
}

export interface InboundHandlerDeps {
  client: BackendClient;
  routes: RouteStore;
  logger: RedactedLogger;
  allowedChannels: readonly string[];
  probeOnly?: boolean;
  /** Optional local in-flight & recent event_id guard to prevent concurrent or post-timeout double replies. */
  dedupe?: EventDedupeGuard;
  /** Optional monotonic delay (ms) between message_received and before_dispatch inside OpenClaw. */
  corrWaitMs?: number;
}

/**
 * Lightweight bridge-side guard for (account_ref, peer_ref, event_id).
 * Prevents concurrent duplicate deliveries, repeated local replies (e.g. voice without transcript),
 * and post-timeout re-deliveries from triggering a second /v1/turn call or a second reply.
 */
export class EventDedupeGuard {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly inFlight = new Set<string>();
  private readonly completed = new Map<string, number>();

  constructor(options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
    this.maxEntries = options.maxEntries ?? 5_000;
    this.now = options.now ?? (() => Date.now());
  }

  private static makeKey(accountRef: string, peerRef: string, eventId: string): string {
    return `${accountRef}\u0000${peerRef}\u0000${eventId}`;
  }

  private prune(currentTime: number): void {
    for (const [k, expiresAt] of this.completed) {
      if (expiresAt <= currentTime) {
        this.completed.delete(k);
      }
    }
    while (this.completed.size > this.maxEntries) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey === undefined) break;
      this.completed.delete(oldestKey);
    }
  }

  /**
   * Attempts to acquire processing rights for an event key.
   * Returns "acquired" if new, "in_flight" if currently executing, or "duplicate" if recently completed.
   */
  tryAcquire(accountRef: string, peerRef: string, eventId: string): "acquired" | "in_flight" | "duplicate" {
    const key = EventDedupeGuard.makeKey(accountRef, peerRef, eventId);
    const currentTime = this.now();
    this.prune(currentTime);
    if (this.inFlight.has(key)) {
      return "in_flight";
    }
    const expiresAt = this.completed.get(key);
    if (expiresAt !== undefined && expiresAt > currentTime) {
      return "duplicate";
    }
    this.inFlight.add(key);
    return "acquired";
  }

  markCompleted(accountRef: string, peerRef: string, eventId: string): void {
    const key = EventDedupeGuard.makeKey(accountRef, peerRef, eventId);
    this.inFlight.delete(key);
    const currentTime = this.now();
    this.completed.set(key, currentTime + this.ttlMs);
    this.prune(currentTime);
  }
}

function roundMs(value: number): number {
  return Number(Math.max(0, value).toFixed(2));
}

export async function handleBeforeDispatch(
  event: InboundEventLike,
  ctx: InboundContextLike | undefined,
  deps: InboundHandlerDeps
): Promise<BeforeDispatchResult | undefined> {
  const tStart = performance.now();
  const baseTimingDetail = (): Record<string, number> => {
    const d: Record<string, number> = {};
    if (deps.corrWaitMs !== undefined) {
      d.corr_wait_ms = roundMs(deps.corrWaitMs);
    }
    return d;
  };

  try {
    const normalized = normalizeInboundEvent(event, ctx, deps.allowedChannels);

    if (normalized.status === "not_target_channel") {
      return undefined;
    }

    // From this point on, the event belongs to a WeChat channel.
    // We ALWAYS return { handled: true, ... } so OpenClaw never falls back to a default agent.
    if (normalized.status === "not_private_chat") {
      const bridgeTotalMs = roundMs(performance.now() - tStart);
      deps.logger.log({
        event: "inbound",
        status: "ignored_group_chat",
        duration_ms: Math.round(bridgeTotalMs),
        detail: { ...baseTimingDetail(), bridge_total_ms: bridgeTotalMs },
      });
      return { handled: true };
    }

    if (deps.probeOnly) {
      const fields = inspectInboundFields(event, ctx);
      const bridgeTotalMs = roundMs(performance.now() - tStart);
      deps.logger.log({
        event: "inbound_probe",
        status: "probed_only",
        duration_ms: Math.round(bridgeTotalMs),
        detail: { ...fields, ...baseTimingDetail(), bridge_total_ms: bridgeTotalMs },
      });
      return { handled: true };
    }

    if (normalized.status === "missing_identity") {
      const bridgeTotalMs = roundMs(performance.now() - tStart);
      deps.logger.log({
        event: "inbound",
        status: "rejected_missing_identity",
        error_code: normalized.reason,
        duration_ms: Math.round(bridgeTotalMs),
        detail: { ...normalized.fields, ...baseTimingDetail(), bridge_total_ms: bridgeTotalMs },
      });
      return { handled: true };
    }

    if (normalized.status === "missing_event_id") {
      // M1: Without a reliable deduplication key, probe only without side effects.
      const bridgeTotalMs = roundMs(performance.now() - tStart);
      deps.logger.log({
        event: "inbound",
        status: "probe_missing_event_id",
        error_code: normalized.reason,
        duration_ms: Math.round(bridgeTotalMs),
        detail: { ...normalized.fields, ...baseTimingDetail(), bridge_total_ms: bridgeTotalMs },
      });
      return { handled: true };
    }

    // Resolve private route mapping BEFORE any backend call or reply.
    const route = deps.routes.resolveInbound(
      normalized.channel,
      normalized.accountId,
      normalized.peerId
    );
    const normalizeRouteMs = roundMs(performance.now() - tStart);

    if (!route) {
      deps.logger.log({
        event: "inbound",
        status: "rejected_unmapped_route",
        duration_ms: Math.round(normalizeRouteMs),
        detail: { ...baseTimingDetail(), normalize_route_ms: normalizeRouteMs, bridge_total_ms: normalizeRouteMs },
      });
      return { handled: true };
    }

    if (normalized.status === "local_reply") {
      // Deduplicate local replies (voice without transcript / text too long) by event_id
      // so repeated webhook deliveries never spam duplicate prompts.
      if (deps.dedupe) {
        const claim = deps.dedupe.tryAcquire(route.account_ref, route.peer_ref, normalized.eventId);
        if (claim !== "acquired") {
          const bridgeTotalMs = roundMs(performance.now() - tStart);
          deps.logger.log({
            event: "inbound",
            status: `ignored_duplicate_local_reply_${normalized.reason}`,
            account_ref: route.account_ref,
            peer_ref: route.peer_ref,
            duration_ms: Math.round(bridgeTotalMs),
            detail: { ...baseTimingDetail(), normalize_route_ms: normalizeRouteMs, bridge_total_ms: bridgeTotalMs },
          });
          return { handled: true };
        }
        deps.dedupe.markCompleted(route.account_ref, route.peer_ref, normalized.eventId);
      }

      const bridgeTotalMs = roundMs(performance.now() - tStart);
      deps.logger.log({
        event: "inbound",
        status: `local_reply_${normalized.reason}`,
        account_ref: route.account_ref,
        peer_ref: route.peer_ref,
        duration_ms: Math.round(bridgeTotalMs),
        detail: { ...baseTimingDetail(), normalize_route_ms: normalizeRouteMs, bridge_total_ms: bridgeTotalMs },
      });
      return { handled: true, text: normalized.replyText };
    }

    if (normalized.status === "ignore_local") {
      const bridgeTotalMs = roundMs(performance.now() - tStart);
      deps.logger.log({
        event: "inbound",
        status: `ignored_${normalized.reason}`,
        account_ref: route.account_ref,
        peer_ref: route.peer_ref,
        duration_ms: Math.round(bridgeTotalMs),
        detail: { ...baseTimingDetail(), normalize_route_ms: normalizeRouteMs, bridge_total_ms: bridgeTotalMs },
      });
      return { handled: true };
    }

    if (deps.dedupe) {
      const claim = deps.dedupe.tryAcquire(route.account_ref, route.peer_ref, normalized.eventId);
      if (claim !== "acquired") {
        const bridgeTotalMs = roundMs(performance.now() - tStart);
        deps.logger.log({
          event: "turn",
          status: claim === "in_flight" ? "ignored_inflight_duplicate" : "ignored_local_duplicate",
          account_ref: route.account_ref,
          peer_ref: route.peer_ref,
          duration_ms: Math.round(bridgeTotalMs),
          detail: { ...baseTimingDetail(), normalize_route_ms: normalizeRouteMs, bridge_total_ms: bridgeTotalMs },
        });
        return { handled: true };
      }
    }

    let result;
    try {
      result = await deps.client.postTurn({
        account_ref: route.account_ref,
        peer_ref: route.peer_ref,
        event_id: normalized.eventId,
        kind: normalized.kind,
        text: normalized.text,
      });
    } finally {
      deps.dedupe?.markCompleted(route.account_ref, route.peer_ref, normalized.eventId);
    }

    const bridgeTotalMs = roundMs(performance.now() - tStart);
    const stageTiming: Record<string, number> = {
      ...baseTimingDetail(),
      normalize_route_ms: normalizeRouteMs,
      backend_headers_ms: result.timing.backendHeadersMs,
      backend_parse_ms: result.timing.backendParseMs,
      backend_ms: result.timing.backendTotalMs,
      bridge_total_ms: bridgeTotalMs,
      bridge_overhead_ms: roundMs(bridgeTotalMs - result.timing.backendTotalMs),
    };

    if (result.ok) {
      if (result.response.action === "ignore") {
        deps.logger.log({
          event: "turn",
          status: "ignored_duplicate",
          account_ref: route.account_ref,
          peer_ref: route.peer_ref,
          http_status: result.httpStatus,
          duration_ms: Math.round(bridgeTotalMs),
          detail: stageTiming,
        });
        return { handled: true };
      }

      deps.logger.log({
        event: "turn",
        status: "replied",
        account_ref: route.account_ref,
        peer_ref: route.peer_ref,
        http_status: result.httpStatus,
        duration_ms: Math.round(bridgeTotalMs),
        detail: stageTiming,
      });
      return { handled: true, text: result.response.text };
    }

    // Explicit error handling: never fall back to default agent, never echo internal details.
    if (result.kind === "timeout") {
      deps.logger.log({
        event: "turn",
        status: "timeout",
        account_ref: route.account_ref,
        peer_ref: route.peer_ref,
        error_code: "timeout",
        duration_ms: Math.round(bridgeTotalMs),
        detail: stageTiming,
      });
      return { handled: true, text: BUSY_FALLBACK_REPLY };
    }

    if (result.kind === "unbound" || result.kind === "unauthorized") {
      // Stop forwarding silently; do not expose internal config errors.
      deps.logger.log({
        event: "turn",
        status: `blocked_${result.kind}`,
        account_ref: route.account_ref,
        peer_ref: route.peer_ref,
        http_status: result.httpStatus,
        error_code: result.errorCode ?? result.kind,
        duration_ms: Math.round(bridgeTotalMs),
        detail: stageTiming,
      });
      return { handled: true };
    }

    deps.logger.log({
      event: "turn",
      status: `error_${result.kind}`,
      account_ref: route.account_ref,
      peer_ref: route.peer_ref,
      http_status: result.httpStatus,
      error_code: result.errorCode ?? result.kind,
      duration_ms: Math.round(bridgeTotalMs),
      detail: stageTiming,
    });
    return { handled: true, text: ERROR_FALLBACK_REPLY };
  } catch {
    // Catch-all so an unexpected exception never leaks to OpenClaw's default agent.
    const bridgeTotalMs = roundMs(performance.now() - tStart);
    deps.logger.log({
      event: "inbound",
      status: "unexpected_exception",
      error_code: "internal_error",
      duration_ms: Math.round(bridgeTotalMs),
      detail: { ...baseTimingDetail(), bridge_total_ms: bridgeTotalMs },
    });
    return { handled: true, text: ERROR_FALLBACK_REPLY };
  }
}
