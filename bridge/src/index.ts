import { BackendClient } from "./client.js";
import { loadBridgeConfig, validateConfigForDemo } from "./config.js";
import { EventDedupeGuard, handleBeforeDispatch, type BeforeDispatchResult } from "./inbound.js";
import { RedactedLogger } from "./logger.js";
import {
  extractAccountId,
  extractChannel,
  extractPeerId,
  extractStableEventId,
  type InboundContextLike,
  type InboundEventLike,
} from "./normalize.js";
import { createFixtureRouteStore, loadRouteStoreFromFile, type RouteStore } from "./routes.js";
import type { BridgeConfig } from "./types.js";

export interface OpenClawPluginApiLike {
  pluginConfig?: Record<string, unknown>;
  on(
    hookName: string,
    handler: (
      event: InboundEventLike,
      ctx?: InboundContextLike
    ) => Promise<BeforeDispatchResult | undefined> | BeforeDispatchResult | undefined
  ): void;
}

export interface CreatePluginOptions {
  config?: Partial<BridgeConfig>;
  routes?: RouteStore;
  client?: BackendClient;
  logger?: RedactedLogger;
}

function extractPluginConfigOverrides(raw: Record<string, unknown> | undefined): Partial<BridgeConfig> {
  if (!raw) return {};
  const overrides: Partial<BridgeConfig> = {};
  if (typeof raw.apiBaseUrl === "string" && raw.apiBaseUrl.trim()) {
    overrides.apiBaseUrl = raw.apiBaseUrl.trim();
  }
  if (typeof raw.routesPath === "string" && raw.routesPath.trim()) {
    overrides.routesPath = raw.routesPath.trim();
  }
  if (typeof raw.turnTimeoutMs === "number" && Number.isFinite(raw.turnTimeoutMs) && raw.turnTimeoutMs > 0) {
    overrides.turnTimeoutMs = raw.turnTimeoutMs;
  }
  if (typeof raw.probeOnly === "boolean") {
    overrides.probeOnly = raw.probeOnly;
  }
  if (Array.isArray(raw.allowedChannels)) {
    const channels = raw.allowedChannels
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim().toLowerCase());
    if (channels.length > 0) {
      overrides.allowedChannels = channels;
    }
  }
  return overrides;
}

const EVENT_ID_CACHE_TTL_MS = 30_000;

interface CachedEventId {
  eventId: string;
  expiresAt: number;
  receivedAtMonotonic: number;
}

function buildCorrelationKey(
  event: InboundEventLike & { timestamp?: number },
  ctx?: InboundContextLike
): string | null {
  const channel = extractChannel(event, ctx);
  const accountId = extractAccountId(event, ctx);
  const peerId = extractPeerId(event, ctx);
  const content = (event.content ?? event.body ?? event.Body ?? "").trim();
  const ts = typeof event.timestamp === "number" ? String(event.timestamp) : "";
  if (!channel || !accountId || !peerId) return null;
  if (!content && !ts) return null;
  return `${channel}\u0000${accountId}\u0000${peerId}\u0000${ts}\u0000${content}`;
}

export function createNaihuangbaoPlugin(options: CreatePluginOptions = {}) {
  return {
    id: "naihuangbao-bridge",
    name: "Naihuangbao WeChat Bridge",
    description:
      "Intercepts whitelisted WeChat private messages via before_dispatch and forwards them to the local Naihuangbao backend.",

    register(api: OpenClawPluginApiLike): void {
      const logger = options.logger ?? new RedactedLogger();
      const pluginOverrides = extractPluginConfigOverrides(api.pluginConfig);
      const config = loadBridgeConfig({ ...pluginOverrides, ...options.config });

      const configErrors = validateConfigForDemo(config);
      let routes: RouteStore | null = options.routes ?? null;
      let routeLoadError: string | null = null;

      if (!routes) {
        try {
          routes = loadRouteStoreFromFile(config.routesPath, config.mode);
        } catch (err) {
          routeLoadError = err instanceof Error ? err.message : "route_load_failed";
          if (config.mode === "fixture" && config.probeOnly) {
            routes = createFixtureRouteStore();
            routeLoadError = null;
          }
        }
      }

      const client =
        options.client ??
        (configErrors.length === 0
          ? new BackendClient({
              apiBaseUrl: config.apiBaseUrl,
              localToken: config.localToken,
              turnTimeoutMs: config.turnTimeoutMs,
            })
          : null);

      logger.log({
        event: "plugin_register",
        status: configErrors.length === 0 && !routeLoadError ? "ready" : "degraded",
        detail: {
          mode: config.mode,
          probeOnly: config.probeOnly,
          routeCount: routes?.size() ?? 0,
          hasConfigError: configErrors.length > 0,
          hasRouteError: Boolean(routeLoadError),
        },
      });

      // OpenClaw 2026.6.35 passes MessageSidFull as event.messageId to `message_received`,
      // but omits messageId from `before_dispatch`. Correlate them briefly in memory.
      const recentEventIds = new Map<string, CachedEventId>();
      const dedupe = new EventDedupeGuard();

      const pruneExpired = (now: number) => {
        for (const [k, v] of recentEventIds) {
          if (v.expiresAt <= now) recentEventIds.delete(k);
        }
      };

      api.on("message_received", (event, ctx) => {
        const channel = extractChannel(event, ctx);
        if (!channel || !config.allowedChannels.includes(channel)) return undefined;
        const stableId = extractStableEventId(event);
        if (!stableId) return undefined;
        const key = buildCorrelationKey(event as InboundEventLike & { timestamp?: number }, ctx);
        if (!key) return undefined;
        const now = Date.now();
        pruneExpired(now);
        recentEventIds.set(key, {
          eventId: stableId,
          expiresAt: now + EVENT_ID_CACHE_TTL_MS,
          receivedAtMonotonic: performance.now(),
        });
        return undefined;
      });

      api.on("before_dispatch", async (event, ctx) => {
        if (!client || !routes) {
          // Still intercept WeChat messages so they never fall back to default agent on misconfiguration.
          const channel = (ctx?.channelId ?? event.channelId ?? event.channel ?? "").toLowerCase();
          if (config.allowedChannels.includes(channel)) {
            logger.log({
              event: "inbound",
              status: "blocked_misconfigured_bridge",
              error_code: routeLoadError ? "routes_unavailable" : "config_invalid",
            });
            return { handled: true };
          }
          return undefined;
        }

        let enrichedEvent = event;
        let corrWaitMs: number | undefined;
        if (!extractStableEventId(event)) {
          const key = buildCorrelationKey(event as InboundEventLike & { timestamp?: number }, ctx);
          if (key) {
            const now = Date.now();
            pruneExpired(now);
            const cached = recentEventIds.get(key);
            if (cached && cached.expiresAt > now) {
              recentEventIds.delete(key);
              enrichedEvent = { ...event, vendorMessageId: cached.eventId };
              corrWaitMs = Math.max(0, performance.now() - cached.receivedAtMonotonic);
            }
          }
        }

        return handleBeforeDispatch(enrichedEvent, ctx, {
          client,
          routes,
          logger,
          allowedChannels: config.allowedChannels,
          probeOnly: config.probeOnly,
          dedupe,
          corrWaitMs,
        });
      });
    },
  };
}

export default createNaihuangbaoPlugin();

export * from "./types.js";
export * from "./config.js";
export * from "./routes.js";
export * from "./client.js";
export * from "./normalize.js";
export * from "./inbound.js";
export * from "./outbox.js";
export * from "./logger.js";
