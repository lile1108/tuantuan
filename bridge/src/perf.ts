/**
 * Repeatable offline performance replay for bridge/ using ONLY fictional sim_* identities.
 * Never connects to real WeChat, never reads .local/, never sends real messages.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { fileURLToPath } from "node:url";

import { BackendClient } from "./client.js";
import { DEFAULT_ALLOWED_CHANNELS, FIXTURE_TOKEN } from "./config.js";
import { BUSY_FALLBACK_REPLY, EventDedupeGuard, handleBeforeDispatch } from "./inbound.js";
import { RedactedLogger } from "./logger.js";
import { VOICE_NO_TRANSCRIPT_REPLY } from "./normalize.js";
import { createFixtureRouteStore } from "./routes.js";
import type { TurnRequest } from "./types.js";

export interface LatencyStats {
  count: number;
  min: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface PerfReplayReport {
  workload: {
    normalTurns: number;
    duplicateTurns: number;
    voiceNoTranscriptUnique: number;
    voiceNoTranscriptDuplicates: number;
    slowTimeoutEvents: number;
    slowTimeoutReplays: number;
  };
  invariants: {
    backendNormalCalls: number;
    backendTimeoutCalls: number;
    doubleRepliesDetected: number;
    logLeakDetected: boolean;
  };
  metricsMs: {
    normalize_route_ms: LatencyStats;
    backend_headers_ms: LatencyStats;
    backend_parse_ms: LatencyStats;
    backend_ms: LatencyStats;
    bridge_total_ms: LatencyStats;
    bridge_overhead_ms: LatencyStats;
    duplicate_swallow_ms: LatencyStats;
    voice_local_reply_ms: LatencyStats;
  };
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

export function computeLatencyStats(samples: readonly number[]): LatencyStats {
  if (samples.length === 0) {
    return { count: 0, min: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return round2(sorted[idx]!);
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: round2(sorted[0]!),
    avg: round2(sum / sorted.length),
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
    max: round2(sorted[sorted.length - 1]!),
  };
}

export async function runOfflinePerfReplay(
  options: { turnsPerMember?: number; silent?: boolean } = {}
): Promise<PerfReplayReport> {
  const turnsPerMember = options.turnsPerMember ?? 30;
  const members = [
    { accountId: "sim-wx-acct-a", peerId: "sim-wx-peer-1", accountRef: "sim_a" },
    { accountId: "sim-wx-acct-b", peerId: "sim-wx-peer-2", accountRef: "sim_b" },
    { accountId: "sim-wx-acct-c", peerId: "sim-wx-peer-3", accountRef: "sim_c" },
  ] as const;

  // Deterministic backend latency buckets (ms): fast, medium, slower
  const delayBucketsMs = [0, 15, 35] as const;
  let backendNormalCalls = 0;
  let backendTimeoutCalls = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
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
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as TurnRequest;
        if (body.event_id.startsWith("perf_slow_")) {
          backendTimeoutCalls += 1;
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ action: "reply", text: "不应到达的延迟回复" }));
            }
          }, 200);
          return;
        }
        backendNormalCalls += 1;
        const bucketIdx = backendNormalCalls % delayBucketsMs.length;
        const delayMs = delayBucketsMs[bucketIdx]!;
        const respond = () => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ action: "reply", text: "收到虚构性能回放消息" }));
          }
        };
        if (delayMs > 0) {
          setTimeout(respond, delayMs);
        } else {
          respond();
        }
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind perf replay loopback server");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const logger = new RedactedLogger({ sink: () => {}, retainInMemory: true });
    const routes = createFixtureRouteStore();
    const dedupe = new EventDedupeGuard();
    const client = new BackendClient({
      apiBaseUrl: baseUrl,
      localToken: FIXTURE_TOKEN,
      turnTimeoutMs: 75,
    });
    const deps = {
      client,
      routes,
      logger,
      allowedChannels: DEFAULT_ALLOWED_CHANNELS,
      dedupe,
    };

    let doubleRepliesDetected = 0;
    const secretSentinel = "SECRET_PERF_TEXT_SHOULD_NOT_LOG";

    // 1. Normal turns across 3 fictional members + 1 duplicate per 3rd turn
    let normalTurns = 0;
    let duplicateTurns = 0;
    for (let i = 0; i < turnsPerMember; i++) {
      for (const m of members) {
        const eventId = `perf_${m.accountRef}_${i}`;
        const evt = {
          channelId: "openclaw-weixin",
          accountId: m.accountId,
          conversationId: m.peerId,
          MessageSidFull: eventId,
          isGroup: false,
          content: `${secretSentinel} #${i}`,
        };
        const r1 = await handleBeforeDispatch(evt, undefined, deps);
        normalTurns += 1;
        assert.equal(r1?.handled, true);
        assert.ok(r1?.text);

        if (i % 3 === 0) {
          const rDup = await handleBeforeDispatch(evt, undefined, deps);
          duplicateTurns += 1;
          if (rDup?.text) doubleRepliesDetected += 1;
          assert.deepEqual(rDup, { handled: true });
        }
      }
    }

    // 2. Voice-without-transcript unique + duplicate replay
    const voiceNoTranscriptUnique = 6;
    let voiceNoTranscriptDuplicates = 0;
    for (let i = 0; i < voiceNoTranscriptUnique; i++) {
      const m = members[i % members.length]!;
      const voiceEvt = {
        OriginatingChannel: "openclaw-weixin",
        AccountId: m.accountId,
        From: m.peerId,
        MessageSid: `openclaw-weixin-rand-${i}`,
        MessageSidFull: `perf_voice_no_stt_${i}`,
        ChatType: "direct",
        MediaType: "audio/silk",
        Body: "[语音]",
      };
      const [v1, vConcurrentDup] = await Promise.all([
        handleBeforeDispatch(voiceEvt, undefined, deps),
        handleBeforeDispatch(voiceEvt, undefined, deps),
      ]);
      const vLateDup = await handleBeforeDispatch(voiceEvt, undefined, deps);
      voiceNoTranscriptDuplicates += 2;
      assert.deepEqual(v1, { handled: true, text: VOICE_NO_TRANSCRIPT_REPLY });
      if (vConcurrentDup?.text || vLateDup?.text) doubleRepliesDetected += 1;
      assert.deepEqual(vConcurrentDup, { handled: true });
      assert.deepEqual(vLateDup, { handled: true });
    }

    // 3. Slow-response timeout + concurrent & post-timeout replay
    const slowTimeoutEvents = 3;
    let slowTimeoutReplays = 0;
    for (let i = 0; i < slowTimeoutEvents; i++) {
      const m = members[i % members.length]!;
      const slowEvt = {
        channelId: "openclaw-weixin",
        accountId: m.accountId,
        conversationId: m.peerId,
        MessageSidFull: `perf_slow_${i}`,
        isGroup: false,
        content: `慢请求回放 ${i}`,
      };
      const [s1, sConcurrent] = await Promise.all([
        handleBeforeDispatch(slowEvt, undefined, deps),
        handleBeforeDispatch(slowEvt, undefined, deps),
      ]);
      const sLate = await handleBeforeDispatch(slowEvt, undefined, deps);
      slowTimeoutReplays += 2;
      assert.deepEqual(s1, { handled: true, text: BUSY_FALLBACK_REPLY });
      if (sConcurrent?.text || sLate?.text) doubleRepliesDetected += 1;
      assert.deepEqual(sConcurrent, { handled: true });
      assert.deepEqual(sLate, { handled: true });
    }

    // Extract redacted stage timing samples from logger
    const entries = logger.getEntries();
    const serialized = JSON.stringify(entries);
    const logLeakDetected =
      serialized.includes(secretSentinel) ||
      serialized.includes("sim-wx-acct-a") ||
      serialized.includes(FIXTURE_TOKEN);

    const normalizeSamples: number[] = [];
    const headersSamples: number[] = [];
    const parseSamples: number[] = [];
    const backendSamples: number[] = [];
    const totalSamples: number[] = [];
    const overheadSamples: number[] = [];
    const dupSwallowSamples: number[] = [];
    const voiceLocalSamples: number[] = [];

    for (const entry of entries) {
      const d = entry.detail;
      if (!d) continue;
      if (entry.event === "turn" && entry.status === "replied") {
        if (typeof d.normalize_route_ms === "number") normalizeSamples.push(d.normalize_route_ms);
        if (typeof d.backend_headers_ms === "number") headersSamples.push(d.backend_headers_ms);
        if (typeof d.backend_parse_ms === "number") parseSamples.push(d.backend_parse_ms);
        if (typeof d.backend_ms === "number") backendSamples.push(d.backend_ms);
        if (typeof d.bridge_total_ms === "number") totalSamples.push(d.bridge_total_ms);
        if (typeof d.bridge_overhead_ms === "number") overheadSamples.push(d.bridge_overhead_ms);
      } else if (
        entry.status === "ignored_local_duplicate" ||
        entry.status === "ignored_inflight_duplicate" ||
        entry.status.startsWith("ignored_duplicate_local_reply_")
      ) {
        if (typeof d.bridge_total_ms === "number") dupSwallowSamples.push(d.bridge_total_ms);
      } else if (entry.status === "local_reply_voice_without_transcript") {
        if (typeof d.bridge_total_ms === "number") voiceLocalSamples.push(d.bridge_total_ms);
      }
    }

    assert.equal(backendNormalCalls, normalTurns);
    assert.equal(backendTimeoutCalls, slowTimeoutEvents);
    assert.equal(doubleRepliesDetected, 0);
    assert.equal(logLeakDetected, false);

    const report: PerfReplayReport = {
      workload: {
        normalTurns,
        duplicateTurns,
        voiceNoTranscriptUnique,
        voiceNoTranscriptDuplicates,
        slowTimeoutEvents,
        slowTimeoutReplays,
      },
      invariants: {
        backendNormalCalls,
        backendTimeoutCalls,
        doubleRepliesDetected,
        logLeakDetected,
      },
      metricsMs: {
        normalize_route_ms: computeLatencyStats(normalizeSamples),
        backend_headers_ms: computeLatencyStats(headersSamples),
        backend_parse_ms: computeLatencyStats(parseSamples),
        backend_ms: computeLatencyStats(backendSamples),
        bridge_total_ms: computeLatencyStats(totalSamples),
        bridge_overhead_ms: computeLatencyStats(overheadSamples),
        duplicate_swallow_ms: computeLatencyStats(dupSwallowSamples),
        voice_local_reply_ms: computeLatencyStats(voiceLocalSamples),
      },
    };

    if (!options.silent) {
      console.log("PASS: Offline performance replay (fictional sim_* only, no WeChat):");
      console.log(JSON.stringify(report, null, 2));
    }
    return report;
  } finally {
    server.close();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runOfflinePerfReplay().catch((err) => {
    console.error("FAIL:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
