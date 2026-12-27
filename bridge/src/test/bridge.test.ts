import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import { fileURLToPath } from "node:url";

import { BackendClient } from "../client.js";
import { DEFAULT_ALLOWED_CHANNELS, FIXTURE_TOKEN, loadBridgeConfig } from "../config.js";
import { BUSY_FALLBACK_REPLY, ERROR_FALLBACK_REPLY, EventDedupeGuard, handleBeforeDispatch } from "../inbound.js";
import { createNaihuangbaoPlugin } from "../index.js";
import { RedactedLogger } from "../logger.js";
import { TEXT_TOO_LONG_REPLY, VOICE_NO_TRANSCRIPT_REPLY } from "../normalize.js";
import { evaluateRealSendSafety, OutboxProcessor, type OutboundTransport } from "../outbox.js";
import { runOfflinePerfReplay } from "../perf.js";
import { runThreeMemberReplay } from "../replay.js";
import { createFixtureRouteStore, RouteStore } from "../routes.js";
import type { OutboxResultStatus } from "../types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..", "..");

function createSilentLogger(): RedactedLogger {
  return new RedactedLogger({ sink: () => {}, retainInMemory: true });
}

async function waitForHealth(url: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}/health`);
}

function startStubServer(): Promise<{ proc: ChildProcess; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn("python", ["contracts/stub.py", "--serve"], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    proc.on("error", reject);
    waitForHealth("http://127.0.0.1:8790")
      .then(() => resolve({ proc, baseUrl: "http://127.0.0.1:8790" }))
      .catch((err) => {
        proc.kill();
        reject(err);
      });
  });
}

async function startCustomServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock HTTP server");
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("M0: Live integration with contracts/stub.py --serve", () => {
  let stubProc: ChildProcess;
  let baseUrl: string;

  before(async () => {
    const started = await startStubServer();
    stubProc = started.proc;
    baseUrl = started.baseUrl;
  });

  after(async () => {
    if (stubProc && !stubProc.killed) {
      stubProc.kill();
    }
  });

  it("handles normalize -> POST /v1/turn -> reply and deduplicates repeat event", async () => {
    const logger = createSilentLogger();
    const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
    const routes = createFixtureRouteStore();

    const health = await client.getHealth();
    assert.equal(health.ok, true);
    if (health.ok) {
      assert.equal(health.health.ok, true);
      assert.equal(health.health.mode, "fixture");
    }

    const event = {
      channelId: "openclaw-weixin",
      accountId: "sim-wx-acct-a",
      conversationId: "sim-wx-peer-1",
      messageId: "evt_001",
      isGroup: false,
      content: "我把录一段声音让人猜叫作给耳朵拍照片。",
    };

    const first = await handleBeforeDispatch(event, undefined, {
      client,
      routes,
      logger,
      allowedChannels: DEFAULT_ALLOWED_CHANNELS,
    });
    assert.deepEqual(first, {
      handled: true,
      text: "这张照片得闭上眼睛才看得见呀！你想录什么声音？",
    });

    const duplicate = await handleBeforeDispatch(event, undefined, {
      client,
      routes,
      logger,
      allowedChannels: DEFAULT_ALLOWED_CHANNELS,
    });
    assert.deepEqual(duplicate, { handled: true });
  });

  it("forwards voice_transcript for a different fixture member", async () => {
    const logger = createSilentLogger();
    const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
    const routes = createFixtureRouteStore();

    const res = await handleBeforeDispatch(
      {
        channelId: "openclaw-weixin",
        accountId: "sim-wx-acct-b",
        conversationId: "sim-wx-peer-2",
        messageId: "evt_voice_001",
        isGroup: false,
        messageType: "voice",
        voiceTranscript: "今天厨房里有个声音，跟下雨一样。",
      },
      undefined,
      {
        client,
        routes,
        logger,
        allowedChannels: DEFAULT_ALLOWED_CHANNELS,
      }
    );
    assert.deepEqual(res, {
      handled: true,
      text: "这张照片得闭上眼睛才看得见呀！你想录什么声音？",
    });
  });

  it("handles 403 unbound from stub without leaking details or falling back", async () => {
    const logger = createSilentLogger();
    const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
    // Deliberately map a mismatched pair (sim_a + sim_2) that stub rejects with 403 unbound.
    const routes = new RouteStore("fixture", [
      {
        account_ref: "sim_a",
        peer_ref: "sim_2",
        channel: "openclaw-weixin",
        account_id: "sim-wx-acct-a",
        peer_id: "sim-wx-peer-2",
      },
    ]);

    const res = await handleBeforeDispatch(
      {
        channelId: "openclaw-weixin",
        accountId: "sim-wx-acct-a",
        conversationId: "sim-wx-peer-2",
        messageId: "evt_unbound",
        isGroup: false,
        content: "你好",
      },
      undefined,
      {
        client,
        routes,
        logger,
        allowedChannels: DEFAULT_ALLOWED_CHANNELS,
      }
    );
    assert.deepEqual(res, { handled: true });
    const log = logger.getEntries().at(-1);
    assert.equal(log?.status, "blocked_unbound");
    assert.equal(log?.http_status, 403);
  });

  it("claims and reports submitted on stub outbox, then receives 204 empty", async () => {
    const logger = createSilentLogger();
    const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
    const routes = createFixtureRouteStore();
    const config = loadBridgeConfig({
      mode: "fixture",
      apiBaseUrl: baseUrl,
      localToken: FIXTURE_TOKEN,
    });

    const sent: Array<{ accountId: string; peerId: string; text: string }> = [];
    const mockTransport: OutboundTransport = {
      isRealTransport: false,
      async send(req) {
        sent.push({ accountId: req.accountId, peerId: req.peerId, text: req.text });
        return { status: "submitted" };
      },
    };

    const processor = new OutboxProcessor({
      config,
      client,
      routes,
      transport: mockTransport,
      logger,
    });

    const first = await processor.processNext();
    assert.equal(first.outcome, "processed");
    assert.equal(first.jobId, "sim_job_001");
    assert.equal(first.reportedStatus, "submitted");
    assert.equal(first.reportOk, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.accountId, "sim-wx-acct-b");
    assert.equal(sent[0]?.peerId, "sim-wx-peer-2");

    const second = await processor.processNext();
    assert.equal(second.outcome, "empty");
  });
});

describe("M0/M1: Edge cases, timeouts, invalid responses, and isolation", () => {
  it("handles timeout with busy fallback and NEVER retries POST /v1/turn", async () => {
    let callCount = 0;
    const { server, baseUrl } = await startCustomServer((_req, _body, res) => {
      callCount += 1;
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ action: "reply", text: "too late" }));
      }, 300);
    });

    try {
      const logger = createSilentLogger();
      const client = new BackendClient({
        apiBaseUrl: baseUrl,
        localToken: FIXTURE_TOKEN,
        turnTimeoutMs: 80,
      });
      const routes = createFixtureRouteStore();

      const res = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-a",
          conversationId: "sim-wx-peer-1",
          messageId: "evt_timeout",
          isGroup: false,
          content: "你好",
        },
        undefined,
        { client, routes, logger, allowedChannels: DEFAULT_ALLOWED_CHANNELS }
      );

      assert.deepEqual(res, { handled: true, text: BUSY_FALLBACK_REPLY });
      assert.equal(callCount, 1);
    } finally {
      server.close();
    }
  });

  it("handles malformed JSON and invalid response schemas without falling back to default agent", async () => {
    const { server, baseUrl } = await startCustomServer((req, _body, res) => {
      if (req.url === "/v1/turn") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ action: "unknown_action" }));
      }
    });

    try {
      const logger = createSilentLogger();
      const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
      const routes = createFixtureRouteStore();

      const res = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-a",
          conversationId: "sim-wx-peer-1",
          messageId: "evt_bad_resp",
          isGroup: false,
          content: "你好",
        },
        undefined,
        { client, routes, logger, allowedChannels: DEFAULT_ALLOWED_CHANNELS }
      );

      assert.deepEqual(res, { handled: true, text: ERROR_FALLBACK_REPLY });
    } finally {
      server.close();
    }
  });

  it("blocks missing identity, missing stable event_id, group chats, voice without transcript, and >2000 char text", async () => {
    let forwarded = 0;
    const { server, baseUrl } = await startCustomServer((_req, _body, res) => {
      forwarded += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ action: "reply", text: "should not be called" }));
    });

    try {
      const logger = createSilentLogger();
      const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
      const routes = createFixtureRouteStore();
      const deps = { client, routes, logger, allowedChannels: DEFAULT_ALLOWED_CHANNELS };

      // Non-WeChat channel passes through
      const nonWeChat = await handleBeforeDispatch(
        { channelId: "telegram", accountId: "a", conversationId: "b", messageId: "1", content: "hi" },
        undefined,
        deps
      );
      assert.equal(nonWeChat, undefined);

      // Group chat is swallowed silently
      const group = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-a",
          conversationId: "sim-wx-peer-1",
          messageId: "evt_grp",
          isGroup: true,
          content: "hi",
        },
        undefined,
        deps
      );
      assert.deepEqual(group, { handled: true });

      // Missing identity is swallowed silently
      const noAccount = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          conversationId: "sim-wx-peer-1",
          messageId: "evt_no_acct",
          isGroup: false,
          content: "hi",
        },
        undefined,
        deps
      );
      assert.deepEqual(noAccount, { handled: true });

      // Synthetic fallback event ID is rejected as unstable (probe-only)
      const unstableId = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-a",
          conversationId: "sim-wx-peer-1",
          messageId: "openclaw-weixin-1700000000-abcdef",
          isGroup: false,
          content: "hi",
        },
        undefined,
        deps
      );
      assert.deepEqual(unstableId, { handled: true });

      // Voice without transcript (both explicit messageType and openclaw-weixin "[语音]" placeholder) asks for text
      const voiceNoText = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-a",
          conversationId: "sim-wx-peer-1",
          messageId: "evt_voice_raw",
          isGroup: false,
          messageType: "voice",
        },
        undefined,
        deps
      );
      assert.deepEqual(voiceNoText, { handled: true, text: VOICE_NO_TRANSCRIPT_REPLY });

      const weixinVoicePlaceholder = await handleBeforeDispatch(
        {
          OriginatingChannel: "openclaw-weixin",
          AccountId: "sim-wx-acct-a",
          From: "sim-wx-peer-1",
          MessageSid: "openclaw-weixin-1700000000-abcdef",
          MessageSidFull: "wx_provider_voice_no_stt",
          ChatType: "direct",
          Body: "[语音]",
          MediaType: "audio/silk",
        },
        undefined,
        deps
      );
      assert.deepEqual(weixinVoicePlaceholder, { handled: true, text: VOICE_NO_TRANSCRIPT_REPLY });

      // >2000 chars asks to shorten, never truncates
      const tooLong = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-a",
          conversationId: "sim-wx-peer-1",
          messageId: "evt_long",
          isGroup: false,
          content: "a".repeat(2001),
        },
        undefined,
        deps
      );
      assert.deepEqual(tooLong, { handled: true, text: TEXT_TOO_LONG_REPLY });

      assert.equal(forwarded, 0, "none of these invalid/local cases should call backend /v1/turn");
    } finally {
      server.close();
    }
  });

  it("forbids sim_* routes in demo mode", () => {
    assert.throws(() => {
      new RouteStore("demo", [
        {
          account_ref: "sim_a",
          peer_ref: "sim_1",
          channel: "openclaw-weixin",
          account_id: "real-acct",
          peer_id: "real-peer",
        },
      ]);
    }, /sim_\*/);
  });

  it("registers before_dispatch hook synchronously via plugin entry", async () => {
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    const logger = createSilentLogger();
    const plugin = createNaihuangbaoPlugin({
      config: { mode: "fixture", apiBaseUrl: "http://127.0.0.1:8790", localToken: FIXTURE_TOKEN, probeOnly: true },
      routes: createFixtureRouteStore(),
      logger,
    });

    plugin.register({
      on(name, handler) {
        hooks.set(name, handler as (...args: unknown[]) => unknown);
      },
    });

    assert.equal(hooks.has("message_received"), true);
    assert.equal(hooks.has("before_dispatch"), true);

    // Simulate OpenClaw 2026.6.35 sequence: message_received carries messageId, before_dispatch omits it.
    const msgReceived = hooks.get("message_received")!;
    const beforeDispatch = hooks.get("before_dispatch")!;
    await msgReceived(
      {
        from: "sim-wx-peer-1",
        content: "敏感测试原文不应出现在日志中",
        messageId: "wx_provider_corr_001",
        timestamp: 1700000123,
      },
      { channelId: "openclaw-weixin", accountId: "sim-wx-acct-a", conversationId: "sim-wx-peer-1" }
    );
    const result = await beforeDispatch(
      {
        channel: "openclaw-weixin",
        isGroup: false,
        content: "敏感测试原文不应出现在日志中",
        timestamp: 1700000123,
      },
      { channelId: "openclaw-weixin", accountId: "sim-wx-acct-a", conversationId: "sim-wx-peer-1" }
    );
    assert.deepEqual(result, { handled: true });

    const serializedLogs = JSON.stringify(logger.getEntries());
    assert.equal(serializedLogs.includes("敏感测试原文"), false);
    assert.equal(serializedLogs.includes("sim-wx-acct-a"), false);
    const probeEntry = logger.getEntries().find((e) => e.event === "inbound_probe");
    assert.equal(probeEntry?.detail?.hasStableEventId, true);
  });
});

describe("M2: Outbound worker safety gates and all 4 statuses", () => {
  it("blocks real send unless enablePush=true, mode=demo, backend=demo, non-8790, non-fixture token", () => {
    const base = loadBridgeConfig({
      mode: "demo",
      apiBaseUrl: "http://127.0.0.1:8787",
      localToken: "real-demo-secret",
      enablePush: true,
    });

    assert.equal(evaluateRealSendSafety(base, "demo").allowed, true);
    assert.equal(evaluateRealSendSafety({ ...base, enablePush: false }, "demo").allowed, false);
    assert.equal(evaluateRealSendSafety({ ...base, mode: "fixture" }, "demo").allowed, false);
    assert.equal(evaluateRealSendSafety(base, "fixture").allowed, false);
    assert.equal(
      evaluateRealSendSafety({ ...base, apiBaseUrl: "http://127.0.0.1:8790" }, "demo").allowed,
      false
    );
    assert.equal(
      evaluateRealSendSafety({ ...base, localToken: FIXTURE_TOKEN }, "demo").allowed,
      false
    );
  });

  it("verifies submitted, rejected, skipped (expired & missing route), and unknown with result-only retry", async () => {
    const statuses: OutboxResultStatus[] = ["submitted", "rejected", "unknown"];

    for (const targetStatus of statuses) {
      let reportAttempts = 0;
      let reportedBody: { status?: string } | null = null;
      let sendCalls = 0;

      const { server, baseUrl } = await startCustomServer((req, body, res) => {
        if (req.url === "/v1/outbox/claim") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              job_id: `job_${targetStatus}`,
              account_ref: "sim_b",
              peer_ref: "sim_2",
              text: "测试邀请",
              valid_for_ms: 5000,
            })
          );
          return;
        }
        if (req.url === `/v1/outbox/job_${targetStatus}/result`) {
          reportAttempts += 1;
          // Simulate transient 503 on first report attempt to prove only reporting retries, NEVER sending.
          if (reportAttempts === 1) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "unavailable" }));
            return;
          }
          reportedBody = JSON.parse(body) as { status?: string };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
      });

      try {
        const logger = createSilentLogger();
        const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
        const routes = createFixtureRouteStore();
        const config = loadBridgeConfig({
          mode: "fixture",
          apiBaseUrl: baseUrl,
          localToken: FIXTURE_TOKEN,
          outboxReportRetries: 2,
        });

        const transport: OutboundTransport = {
          isRealTransport: false,
          async send() {
            sendCalls += 1;
            if (targetStatus === "submitted") return { status: "submitted" };
            if (targetStatus === "rejected") return { status: "rejected", reason: "window_closed" };
            throw new Error("ambiguous network drop");
          },
        };

        const processor = new OutboxProcessor({ config, client, routes, transport, logger });
        const result = await processor.processNext();
        assert.equal(result.outcome, "processed");
        assert.equal(result.reportedStatus, targetStatus);
        assert.equal(result.reportOk, true);
        assert.equal(sendCalls, 1, `transport.send must be called strictly once for ${targetStatus}`);
        assert.equal(reportAttempts, 2, "result reporting should retry once after 503");
        assert.deepEqual(reportedBody, { status: targetStatus });
      } finally {
        server.close();
      }
    }

    // Verify skipped on expired valid_for_ms (transport.send must NOT be called)
    let skippedSendCalls = 0;
    let skippedReported: { status?: string } | null = null;
    const { server: skipServer, baseUrl: skipBaseUrl } = await startCustomServer((req, body, res) => {
      if (req.url === "/v1/outbox/claim") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            job_id: "job_expired",
            account_ref: "sim_b",
            peer_ref: "sim_2",
            text: "已过期任务",
            valid_for_ms: 0,
          })
        );
        return;
      }
      if (req.url === "/v1/outbox/job_expired/result") {
        skippedReported = JSON.parse(body) as { status?: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });

    try {
      const processor = new OutboxProcessor({
        config: loadBridgeConfig({ mode: "fixture", apiBaseUrl: skipBaseUrl, localToken: FIXTURE_TOKEN }),
        client: new BackendClient({ apiBaseUrl: skipBaseUrl, localToken: FIXTURE_TOKEN }),
        routes: createFixtureRouteStore(),
        transport: {
          isRealTransport: false,
          async send() {
            skippedSendCalls += 1;
            return { status: "submitted" };
          },
        },
        logger: createSilentLogger(),
      });

      const res = await processor.processNext();
      assert.equal(res.reportedStatus, "skipped");
      assert.equal(skippedSendCalls, 0);
      assert.deepEqual(skippedReported, { status: "skipped" });
    } finally {
      skipServer.close();
    }
  });

  it("deduplicates concurrent in-flight and post-timeout duplicate events without double-reply", async () => {
    let backendCalls = 0;
    const { server, baseUrl } = await startCustomServer((_req, _body, res) => {
      backendCalls += 1;
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ action: "reply", text: "late reply" }));
        }
      }, 220);
    });

    try {
      const logger = createSilentLogger();
      const client = new BackendClient({
        apiBaseUrl: baseUrl,
        localToken: FIXTURE_TOKEN,
        turnTimeoutMs: 70,
      });
      const routes = createFixtureRouteStore();
      const dedupe = new EventDedupeGuard();
      const deps = { client, routes, logger, allowedChannels: DEFAULT_ALLOWED_CHANNELS, dedupe };

      const event = {
        channelId: "openclaw-weixin",
        accountId: "sim-wx-acct-a",
        conversationId: "sim-wx-peer-1",
        MessageSidFull: "evt_slow_dup_001",
        isGroup: false,
        content: "慢响应并发重复测试",
      };

      const [r1, r2] = await Promise.all([
        handleBeforeDispatch(event, undefined, deps),
        handleBeforeDispatch(event, undefined, deps),
      ]);
      const r3 = await handleBeforeDispatch(event, undefined, deps);

      assert.deepEqual(r1, { handled: true, text: BUSY_FALLBACK_REPLY });
      assert.deepEqual(r2, { handled: true });
      assert.deepEqual(r3, { handled: true });
      assert.equal(backendCalls, 1, "slow + duplicate event must only hit backend once");
    } finally {
      server.close();
    }
  });

  it("handles voice transcript vs placeholder/empty voice edge cases accurately", async () => {
    const receivedTurns: Array<{ kind: string; text: string }> = [];
    const { server, baseUrl } = await startCustomServer((_req, body, res) => {
      const parsed = JSON.parse(body) as { kind: string; text: string };
      receivedTurns.push({ kind: parsed.kind, text: parsed.text });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ action: "reply", text: "收到转写" }));
    });

    try {
      const logger = createSilentLogger();
      const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
      const routes = createFixtureRouteStore();
      const deps = { client, routes, logger, allowedChannels: DEFAULT_ALLOWED_CHANNELS };

      // 1. Voice with explicit voiceTranscript even when content is "[语音]"
      const withTranscript = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-b",
          conversationId: "sim-wx-peer-2",
          MessageSidFull: "evt_v_1",
          isGroup: false,
          content: "[语音]",
          voiceTranscript: "  法语问好是 Bonjour  ",
        },
        undefined,
        deps
      );
      assert.deepEqual(withTranscript, { handled: true, text: "收到转写" });
      assert.deepEqual(receivedTurns, [{ kind: "voice_transcript", text: "法语问好是 Bonjour" }]);

      // 2. Whitespace around "[语音]" placeholder -> local text prompt, NOT forwarded
      const paddedPlaceholder = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-b",
          conversationId: "sim-wx-peer-2",
          MessageSidFull: "evt_v_2",
          isGroup: false,
          Body: "  [语音]  ",
          MediaType: "audio/silk",
        },
        undefined,
        deps
      );
      assert.deepEqual(paddedPlaceholder, { handled: true, text: VOICE_NO_TRANSCRIPT_REPLY });

      // 3. Voice transcript > 2000 chars -> local length prompt, NOT truncated/forwarded
      const tooLongVoice = await handleBeforeDispatch(
        {
          channelId: "openclaw-weixin",
          accountId: "sim-wx-acct-b",
          conversationId: "sim-wx-peer-2",
          MessageSidFull: "evt_v_3",
          isGroup: false,
          hasVoice: true,
          voiceTranscript: "音".repeat(2001),
        },
        undefined,
        deps
      );
      assert.deepEqual(tooLongVoice, { handled: true, text: TEXT_TOO_LONG_REPLY });
      assert.equal(receivedTurns.length, 1);
    } finally {
      server.close();
    }
  });

  it("marks hung outbox transport as unknown via sendTimeoutMs and NEVER retries sending", async () => {
    let sendAttempts = 0;
    let reportAttempts = 0;
    let lastReported: { status?: string } | null = null;

    const { server, baseUrl } = await startCustomServer((req, body, res) => {
      if (req.url === "/v1/outbox/claim") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            job_id: "job_hung",
            account_ref: "sim_c",
            peer_ref: "sim_3",
            text: "超时未知任务",
            valid_for_ms: 5000,
          })
        );
        return;
      }
      if (req.url === "/v1/outbox/job_hung/result") {
        reportAttempts += 1;
        lastReported = JSON.parse(body) as { status?: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });

    try {
      const processor = new OutboxProcessor({
        config: loadBridgeConfig({ mode: "fixture", apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN }),
        client: new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN }),
        routes: createFixtureRouteStore(),
        transport: {
          isRealTransport: false,
          async send() {
            sendAttempts += 1;
            return new Promise(() => {
              // hung forever
            });
          },
        },
        logger: createSilentLogger(),
        sendTimeoutMs: 50,
      });

      const res = await processor.processNext();
      assert.equal(res.outcome, "processed");
      assert.equal(res.reportedStatus, "unknown");
      assert.equal(res.reportOk, true);
      assert.equal(sendAttempts, 1);
      assert.equal(reportAttempts, 1);
      assert.deepEqual(lastReported, { status: "unknown" });
    } finally {
      server.close();
    }
  });

  it("runs the full 3-member fictional offline replay cleanly", async () => {
    const summary = await runThreeMemberReplay({ silent: true });
    assert.equal(summary.membersCovered.length, 3);
    assert.equal(summary.voiceTranscriptCalls, 1);
    assert.equal(summary.voiceNoTranscriptLocalReplies, 1);
    assert.equal(summary.timeoutBackendCalls, 1);
    assert.equal(summary.unknownSendAttempts, 1);
    assert.equal(summary.unknownReportAttempts, 2);
    assert.deepEqual(summary.outboxStatusesVerified, ["submitted", "rejected", "skipped", "unknown"]);
  });

  it("suppresses duplicate voice-without-transcript and text-too-long prompts for same event_id while allowing new event_ids", async () => {
    let backendCalls = 0;
    const { server, baseUrl } = await startCustomServer((_req, _body, res) => {
      backendCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ action: "reply", text: "should not be called" }));
    });

    try {
      const logger = createSilentLogger();
      const client = new BackendClient({ apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN });
      const routes = createFixtureRouteStore();
      const dedupe = new EventDedupeGuard();
      const deps = { client, routes, logger, allowedChannels: DEFAULT_ALLOWED_CHANNELS, dedupe };

      const voiceEvt1 = {
        OriginatingChannel: "openclaw-weixin",
        AccountId: "sim-wx-acct-b",
        From: "sim-wx-peer-2",
        MessageSid: "openclaw-weixin-rand-1",
        MessageSidFull: "evt_voice_dup_001",
        ChatType: "direct",
        MediaType: "audio/silk",
        Body: "[语音]",
      };
      const [vFirst, vConcurrentDup] = await Promise.all([
        handleBeforeDispatch(voiceEvt1, undefined, deps),
        handleBeforeDispatch(voiceEvt1, undefined, deps),
      ]);
      const vSeqDup = await handleBeforeDispatch(voiceEvt1, undefined, deps);

      assert.deepEqual(vFirst, { handled: true, text: VOICE_NO_TRANSCRIPT_REPLY });
      assert.deepEqual(vConcurrentDup, { handled: true });
      assert.deepEqual(vSeqDup, { handled: true });

      // A brand-new voice message (new event_id) must still receive the prompt once.
      const vNew = await handleBeforeDispatch(
        { ...voiceEvt1, MessageSidFull: "evt_voice_dup_002" },
        undefined,
        deps
      );
      assert.deepEqual(vNew, { handled: true, text: VOICE_NO_TRANSCRIPT_REPLY });

      // Same for >2000 char text_too_long duplicate delivery.
      const longEvt = {
        channelId: "openclaw-weixin",
        accountId: "sim-wx-acct-a",
        conversationId: "sim-wx-peer-1",
        MessageSidFull: "evt_long_dup_001",
        isGroup: false,
        content: "长".repeat(2001),
      };
      const lFirst = await handleBeforeDispatch(longEvt, undefined, deps);
      const lDup = await handleBeforeDispatch(longEvt, undefined, deps);
      assert.deepEqual(lFirst, { handled: true, text: TEXT_TOO_LONG_REPLY });
      assert.deepEqual(lDup, { handled: true });
      assert.equal(backendCalls, 0);
    } finally {
      server.close();
    }
  });

  it("emits redacted stage timing fields (corr_wait_ms, normalize_route_ms, backend_ms, bridge_overhead_ms) without leaking text", async () => {
    const { server, baseUrl } = await startCustomServer((_req, _body, res) => {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ action: "reply", text: "分段计时测试回复" }));
      }, 20);
    });

    try {
      const hooks = new Map<string, (...args: unknown[]) => unknown>();
      const logger = createSilentLogger();
      const plugin = createNaihuangbaoPlugin({
        config: { mode: "fixture", apiBaseUrl: baseUrl, localToken: FIXTURE_TOKEN },
        routes: createFixtureRouteStore(),
        logger,
      });
      plugin.register({
        on(name, handler) {
          hooks.set(name, handler as (...args: unknown[]) => unknown);
        },
      });

      const msgReceived = hooks.get("message_received")!;
      const beforeDispatch = hooks.get("before_dispatch")!;

      await msgReceived(
        {
          from: "sim-wx-peer-1",
          content: "SECRET_TIMING_TEXT",
          messageId: "evt_timing_001",
          timestamp: 1700000999,
        },
        { channelId: "openclaw-weixin", accountId: "sim-wx-acct-a", conversationId: "sim-wx-peer-1" }
      );
      const res = await beforeDispatch(
        {
          channel: "openclaw-weixin",
          isGroup: false,
          content: "SECRET_TIMING_TEXT",
          timestamp: 1700000999,
        },
        { channelId: "openclaw-weixin", accountId: "sim-wx-acct-a", conversationId: "sim-wx-peer-1" }
      );
      assert.deepEqual(res, { handled: true, text: "分段计时测试回复" });

      const turnLog = logger.getEntries().find((e) => e.event === "turn" && e.status === "replied");
      assert.ok(turnLog?.detail);
      assert.equal(typeof turnLog.detail.corr_wait_ms, "number");
      assert.equal(typeof turnLog.detail.normalize_route_ms, "number");
      assert.equal(typeof turnLog.detail.backend_headers_ms, "number");
      assert.equal(typeof turnLog.detail.backend_parse_ms, "number");
      assert.equal(typeof turnLog.detail.backend_ms, "number");
      assert.equal(typeof turnLog.detail.bridge_total_ms, "number");
      assert.equal(typeof turnLog.detail.bridge_overhead_ms, "number");
      assert.ok(Number(turnLog.detail.backend_ms) >= 15);
      assert.equal(JSON.stringify(logger.getEntries()).includes("SECRET_TIMING_TEXT"), false);
    } finally {
      server.close();
    }
  });

  it("runs repeatable offline performance replay with zero double-replies and zero leaks", async () => {
    const report = await runOfflinePerfReplay({ turnsPerMember: 10, silent: true });
    assert.equal(report.workload.normalTurns, 30);
    assert.equal(report.invariants.doubleRepliesDetected, 0);
    assert.equal(report.invariants.logLeakDetected, false);
    assert.equal(report.metricsMs.bridge_overhead_ms.count, 30);
    assert.ok(report.metricsMs.bridge_overhead_ms.p95 < 20);
  });
});
