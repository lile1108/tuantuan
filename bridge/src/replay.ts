/**
 * Offline 3-member fictional family replay (小满 / 王奶奶 / 爸爸).
 * Purely offline using loopback mock HTTP implementing the 4 contracts V1 endpoints.
 * Never accesses .local, never connects to real WeChat, never sends real messages.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { fileURLToPath } from "node:url";

import { BackendClient } from "./client.js";
import { DEFAULT_ALLOWED_CHANNELS, FIXTURE_TOKEN, loadBridgeConfig } from "./config.js";
import { BUSY_FALLBACK_REPLY, EventDedupeGuard, handleBeforeDispatch } from "./inbound.js";
import { RedactedLogger } from "./logger.js";
import { VOICE_NO_TRANSCRIPT_REPLY } from "./normalize.js";
import { OutboxProcessor, type OutboundTransport } from "./outbox.js";
import { createFixtureRouteStore } from "./routes.js";
import type { OutboxClaim, OutboxResultStatus, TurnRequest } from "./types.js";

export interface ReplaySummary {
  membersCovered: string[];
  turnBackendCalls: number;
  voiceTranscriptCalls: number;
  voiceNoTranscriptLocalReplies: number;
  duplicateEventsSwallowed: number;
  timeoutBackendCalls: number;
  timeoutReplies: number;
  outboxStatusesVerified: OutboxResultStatus[];
  unknownSendAttempts: number;
  unknownReportAttempts: number;
}

export async function runThreeMemberReplay(options: { silent?: boolean } = {}): Promise<ReplaySummary> {
  const seenTurns = new Set<string>();
  let turnBackendCalls = 0;
  let voiceTranscriptCalls = 0;
  let timeoutBackendCalls = 0;

  const claimsQueue: OutboxClaim[] = [
    {
      job_id: "replay_job_submitted",
      account_ref: "sim_b",
      peer_ref: "sim_2",
      text: "小满想请王奶奶出一道声音谜题，您愿意吗？",
      valid_for_ms: 5000,
    },
    {
      job_id: "replay_job_rejected",
      account_ref: "sim_c",
      peer_ref: "sim_3",
      text: "小满发来一道月亮球门谜题，您想猜猜看吗？",
      valid_for_ms: 5000,
    },
    {
      job_id: "replay_job_skipped",
      account_ref: "sim_b",
      peer_ref: "sim_2",
      text: "已过期的测试任务",
      valid_for_ms: 0,
    },
    {
      job_id: "replay_job_unknown",
      account_ref: "sim_c",
      peer_ref: "sim_3",
      text: "测试结果不明的出站任务",
      valid_for_ms: 5000,
    },
  ];

  const reportedResults = new Map<string, OutboxResultStatus>();
  let unknownReportAttempts = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, mode: "fixture" }));
        return;
      }

      if (req.headers.authorization !== `Bearer ${FIXTURE_TOKEN}`) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (req.method === "POST" && req.url === "/v1/turn") {
        const body = JSON.parse(raw) as TurnRequest;
        turnBackendCalls += 1;
        if (body.kind === "voice_transcript") {
          voiceTranscriptCalls += 1;
        }

        // Simulate slow backend (> timeout) for 爸爸's timeout scenario.
        if (body.event_id === "replay_dad_slow_001") {
          timeoutBackendCalls += 1;
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ action: "reply", text: "延迟回复（不应到达）" }));
            }
          }, 260);
          return;
        }

        const key = `${body.account_ref}:${body.peer_ref}:${body.event_id}`;
        if (seenTurns.has(key)) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ action: "ignore" }));
          return;
        }
        seenTurns.add(key);

        const replyByMember: Record<string, string> = {
          sim_a: "好呀小满，给耳朵拍照片这个名字真有意思！",
          sim_b: "收到王奶奶的语音转写啦，厨房的声音听起来很温暖！",
          sim_c: "记住爸爸定下的家规啦，猜错只提示一次！",
        };
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ action: "reply", text: replyByMember[body.account_ref] ?? "收到啦！" }));
        return;
      }

      if (req.method === "POST" && req.url === "/v1/outbox/claim") {
        const next = claimsQueue.shift();
        if (!next) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(next));
        return;
      }

      const match = req.url?.match(/^\/v1\/outbox\/([^/]+)\/result$/);
      if (req.method === "POST" && match) {
        const jobId = decodeURIComponent(match[1]!);
        const body = JSON.parse(raw) as { status: OutboxResultStatus };
        if (jobId === "replay_job_unknown") {
          unknownReportAttempts += 1;
          if (unknownReportAttempts === 1) {
            res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "unavailable" }));
            return;
          }
        }
        reportedResults.set(jobId, body.status);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind replay loopback server");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const logger = new RedactedLogger({
      sink: options.silent ? () => {} : (entry) => process.stderr.write(`${JSON.stringify(entry)}\n`),
      retainInMemory: true,
    });
    const routes = createFixtureRouteStore();
    const dedupe = new EventDedupeGuard();
    const client = new BackendClient({
      apiBaseUrl: baseUrl,
      localToken: FIXTURE_TOKEN,
      turnTimeoutMs: 90,
    });

    const health = await client.getHealth();
    assert.equal(health.ok, true);

    const deps = {
      client,
      routes,
      logger,
      allowedChannels: DEFAULT_ALLOWED_CHANNELS,
      dedupe,
    };

    // 1. 小满 (sim_a / sim_1): text turn + concurrent duplicate + sequential duplicate
    const xiaomanEvent = {
      channelId: "openclaw-weixin",
      accountId: "sim-wx-acct-a",
      conversationId: "sim-wx-peer-1",
      MessageSidFull: "replay_xm_001",
      isGroup: false,
      content: "我把录一段声音让人猜叫作给耳朵拍照片。",
    };
    const [xmFirst, xmConcurrentDup] = await Promise.all([
      handleBeforeDispatch(xiaomanEvent, undefined, deps),
      handleBeforeDispatch(xiaomanEvent, undefined, deps),
    ]);
    const xmSeqDup = await handleBeforeDispatch(xiaomanEvent, undefined, deps);

    assert.equal(xmFirst?.handled, true);
    assert.ok(xmFirst?.text && xmFirst.text.includes("小满"));
    assert.deepEqual(xmConcurrentDup, { handled: true });
    assert.deepEqual(xmSeqDup, { handled: true });

    // 2. 王奶奶 (sim_b / sim_2): voice with transcript + voice without transcript ("[语音]")
    const grandmaVoiceTranscript = await handleBeforeDispatch(
      {
        OriginatingChannel: "openclaw-weixin",
        AccountId: "sim-wx-acct-b",
        From: "sim-wx-peer-2",
        MessageSid: "openclaw-weixin-random-ignore",
        MessageSidFull: "replay_gn_voice_001",
        ChatType: "direct",
        MediaType: "audio/silk",
        Body: "今天厨房里有个声音，跟下雨一样。",
      },
      undefined,
      deps
    );
    assert.equal(grandmaVoiceTranscript?.handled, true);
    assert.ok(grandmaVoiceTranscript?.text && grandmaVoiceTranscript.text.includes("语音转写"));

    const grandmaVoiceNoText = await handleBeforeDispatch(
      {
        OriginatingChannel: "openclaw-weixin",
        AccountId: "sim-wx-acct-b",
        From: "sim-wx-peer-2",
        MessageSid: "openclaw-weixin-random-ignore-2",
        MessageSidFull: "replay_gn_voice_002",
        ChatType: "direct",
        MediaType: "audio/silk",
        Body: "[语音]",
      },
      undefined,
      deps
    );
    assert.deepEqual(grandmaVoiceNoText, { handled: true, text: VOICE_NO_TRANSCRIPT_REPLY });

    // 3. 爸爸 (sim_c / sim_3): normal turn + slow-response timeout with concurrent duplicate (no double-reply)
    const dadNormal = await handleBeforeDispatch(
      {
        channelId: "openclaw-weixin",
        accountId: "sim-wx-acct-c",
        conversationId: "sim-wx-peer-3",
        MessageSidFull: "replay_dad_001",
        isGroup: false,
        content: "教给全家：猜错只提示一次",
      },
      undefined,
      deps
    );
    assert.equal(dadNormal?.handled, true);
    assert.ok(dadNormal?.text && dadNormal.text.includes("爸爸"));

    const dadSlowEvent = {
      channelId: "openclaw-weixin",
      accountId: "sim-wx-acct-c",
      conversationId: "sim-wx-peer-3",
      MessageSidFull: "replay_dad_slow_001",
      isGroup: false,
      content: "测试慢响应超时",
    };
    const [dadSlowFirst, dadSlowConcurrentDup] = await Promise.all([
      handleBeforeDispatch(dadSlowEvent, undefined, deps),
      handleBeforeDispatch(dadSlowEvent, undefined, deps),
    ]);
    const dadSlowLateDup = await handleBeforeDispatch(dadSlowEvent, undefined, deps);

    assert.deepEqual(dadSlowFirst, { handled: true, text: BUSY_FALLBACK_REPLY });
    assert.deepEqual(dadSlowConcurrentDup, { handled: true });
    assert.deepEqual(dadSlowLateDup, { handled: true });
    assert.equal(timeoutBackendCalls, 1);

    // 4. Outbox 4 statuses across 王奶奶 & 爸爸 (submitted, rejected, skipped, unknown without retry)
    let unknownSendAttempts = 0;
    const config = loadBridgeConfig({
      mode: "fixture",
      apiBaseUrl: baseUrl,
      localToken: FIXTURE_TOKEN,
      outboxReportRetries: 2,
    });

    let sendStep = 0;
    const mockTransport: OutboundTransport = {
      isRealTransport: false,
      async send(req) {
        sendStep += 1;
        if (sendStep === 1) {
          assert.equal(req.accountId, "sim-wx-acct-b");
          return { status: "submitted" };
        }
        if (sendStep === 2) {
          assert.equal(req.accountId, "sim-wx-acct-c");
          return { status: "rejected", reason: "window_closed" };
        }
        // Step 3: simulate hung transport for replay_job_unknown (must time out to unknown and NEVER retry)
        unknownSendAttempts += 1;
        return new Promise(() => {
          // intentionally never resolves; OutboxProcessor sendTimeoutMs handles it
        });
      },
    };

    const processor = new OutboxProcessor({
      config,
      client,
      routes,
      transport: mockTransport,
      logger,
      sendTimeoutMs: 60,
    });

    const out1 = await processor.processNext();
    const out2 = await processor.processNext();
    const out3 = await processor.processNext();
    const out4 = await processor.processNext();
    const out5 = await processor.processNext();

    assert.equal(out1.reportedStatus, "submitted");
    assert.equal(out2.reportedStatus, "rejected");
    assert.equal(out3.reportedStatus, "skipped");
    assert.equal(out4.reportedStatus, "unknown");
    assert.equal(out4.reportOk, true);
    assert.equal(out5.outcome, "empty");
    assert.equal(unknownSendAttempts, 1);
    assert.equal(unknownReportAttempts, 2);

    return {
      membersCovered: ["sim_a/sim_1(小满)", "sim_b/sim_2(王奶奶)", "sim_c/sim_3(爸爸)"],
      turnBackendCalls,
      voiceTranscriptCalls,
      voiceNoTranscriptLocalReplies: 1,
      duplicateEventsSwallowed: 4,
      timeoutBackendCalls,
      timeoutReplies: 1,
      outboxStatusesVerified: [
        reportedResults.get("replay_job_submitted")!,
        reportedResults.get("replay_job_rejected")!,
        reportedResults.get("replay_job_skipped")!,
        reportedResults.get("replay_job_unknown")!,
      ],
      unknownSendAttempts,
      unknownReportAttempts,
    };
  } finally {
    server.close();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runThreeMemberReplay()
    .then((summary) => {
      console.log(
        `PASS: 3-member offline replay verified (${summary.membersCovered.join(", ")}; ` +
          `outbox=${summary.outboxStatusesVerified.join("/")}; ` +
          `timeoutCalls=${summary.timeoutBackendCalls}; unknownSendAttempts=${summary.unknownSendAttempts}).`
      );
    })
    .catch((err) => {
      console.error("FAIL:", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
