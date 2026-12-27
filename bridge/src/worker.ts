import { BackendClient } from "./client.js";
import { loadBridgeConfig, validateConfigForDemo } from "./config.js";
import { RedactedLogger } from "./logger.js";
import { evaluateRealSendSafety, OpenClawCliTransport, OutboxProcessor } from "./outbox.js";
import { loadRouteStoreFromFile } from "./routes.js";

async function main(): Promise<void> {
  const logger = new RedactedLogger();
  const config = loadBridgeConfig();

  const errors = validateConfigForDemo(config);
  if (errors.length > 0) {
    logger.log({
      event: "worker_startup",
      status: "refused_invalid_config",
      error_code: "config_invalid",
      detail: { errorCount: errors.length },
    });
    process.exitCode = 1;
    return;
  }

  // Real outbound worker must never run in fixture mode or with push disabled.
  const precheck = evaluateRealSendSafety(config, config.mode);
  if (!precheck.allowed) {
    logger.log({
      event: "worker_startup",
      status: "refused_safety_gate",
      error_code: precheck.reason,
    });
    process.exitCode = 1;
    return;
  }

  const routes = loadRouteStoreFromFile(config.routesPath, "demo");
  const client = new BackendClient({
    apiBaseUrl: config.apiBaseUrl,
    localToken: config.localToken,
    turnTimeoutMs: config.turnTimeoutMs,
  });

  const health = await client.getHealth();
  if (!health.ok || !health.health.ok || health.health.mode !== "demo") {
    logger.log({
      event: "worker_startup",
      status: "refused_backend_health",
      error_code: health.ok ? `mode_${health.health.mode}` : health.kind,
    });
    process.exitCode = 1;
    return;
  }

  const transport = new OpenClawCliTransport({
    openclawBin: config.openclawBin,
    stateDir: config.openclawStateDir,
  });

  const processor = new OutboxProcessor({
    config,
    client,
    routes,
    transport,
    logger,
  });

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  logger.log({
    event: "worker_startup",
    status: "started",
    detail: {
      mode: config.mode,
      routeCount: routes.size(),
      pollIntervalMs: config.outboxPollIntervalMs,
    },
  });

  while (!stopping) {
    await processor.processNext();
    if (!stopping) {
      await new Promise((r) => setTimeout(r, config.outboxPollIntervalMs));
    }
  }

  logger.log({
    event: "worker_shutdown",
    status: "stopped",
  });
}

main().catch(() => {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), event: "worker_fatal", status: "error" })}\n`);
  process.exitCode = 1;
});
