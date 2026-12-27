/**
 * Offline driver for M0/M1/M2 verification against `python contracts/stub.py --serve` (http://127.0.0.1:8790).
 * Uses ONLY fixture identities (sim_a/sim_1, sim_b/sim_2, sim_c/sim_3). Never connects to real WeChat.
 */
import assert from "node:assert/strict";
import { BackendClient } from "./client.js";
import { DEFAULT_ALLOWED_CHANNELS, FIXTURE_TOKEN, loadBridgeConfig } from "./config.js";
import { handleBeforeDispatch } from "./inbound.js";
import { RedactedLogger } from "./logger.js";
import { OutboxProcessor, type OutboundTransport } from "./outbox.js";
import { createFixtureRouteStore } from "./routes.js";

async function main(): Promise<void> {
  const apiBaseUrl = process.env.NHB_API ?? "http://127.0.0.1:8790";
  const localToken = process.env.NHB_LOCAL_TOKEN ?? FIXTURE_TOKEN;

  const logger = new RedactedLogger({ retainInMemory: true });
  const routes = createFixtureRouteStore();
  const client = new BackendClient({ apiBaseUrl, localToken, turnTimeoutMs: 12_000 });

  const health = await client.getHealth();
  assert.equal(health.ok, true, "GET /health failed — is `python contracts/stub.py --serve` running on 8790?");
  assert.equal(health.health.ok, true);
  assert.equal(health.health.mode, "fixture");

  const deps = {
    client,
    routes,
    logger,
    allowedChannels: DEFAULT_ALLOWED_CHANNELS,
  };

  // 1. First turn -> expected reply
  const first = await handleBeforeDispatch(
    {
      channelId: "openclaw-weixin",
      accountId: "sim-wx-acct-a",
      conversationId: "sim-wx-peer-1",
      messageId: "evt_001",
      isGroup: false,
      content: "我把录一段声音让人猜叫作给耳朵拍照片。",
    },
    undefined,
    deps
  );
  assert.deepEqual(first, {
    handled: true,
    text: "这张照片得闭上眼睛才看得见呀！你想录什么声音？",
  });

  // 2. Duplicate event -> ignore (handled: true, no text)
  const dup = await handleBeforeDispatch(
    {
      channelId: "openclaw-weixin",
      accountId: "sim-wx-acct-a",
      conversationId: "sim-wx-peer-1",
      messageId: "evt_001",
      isGroup: false,
      content: "我把录一段声音让人猜叫作给耳朵拍照片。",
    },
    undefined,
    deps
  );
  assert.deepEqual(dup, { handled: true });

  // 3. Missing identity -> handled silently, not forwarded
  const missingId = await handleBeforeDispatch(
    {
      channelId: "openclaw-weixin",
      accountId: "",
      conversationId: "sim-wx-peer-1",
      messageId: "evt_002",
      isGroup: false,
      content: "测试无身份",
    },
    undefined,
    deps
  );
  assert.deepEqual(missingId, { handled: true });

  // 4. Outbox claim + simulated submitted report
  const mockTransport: OutboundTransport = {
    isRealTransport: false,
    async send() {
      return { status: "submitted" };
    },
  };
  const config = loadBridgeConfig({
    mode: "fixture",
    apiBaseUrl,
    localToken,
    enablePush: false,
  });
  const processor = new OutboxProcessor({
    config,
    client,
    routes,
    transport: mockTransport,
    logger,
  });
  const outbox1 = await processor.processNext();
  assert.equal(outbox1.outcome, "processed");
  assert.equal(outbox1.jobId, "sim_job_001");
  assert.equal(outbox1.reportedStatus, "submitted");
  assert.equal(outbox1.reportOk, true);

  // 5. Second claim -> 204 empty
  const outbox2 = await processor.processNext();
  assert.equal(outbox2.outcome, "empty");

  console.log("PASS: Offline driver verified M0/M1/M2 flows against contracts/stub.py (no real WeChat calls).");
}

main().catch((err) => {
  console.error("FAIL:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
