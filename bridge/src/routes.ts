import fs from "node:fs";
import type { BridgeMode, RouteEntry, RoutesFile } from "./types.js";
import { isSimRef } from "./config.js";

export class RouteStore {
  private readonly mode: BridgeMode;
  private readonly inboundMap = new Map<string, RouteEntry>();
  private readonly outboundMap = new Map<string, RouteEntry>();

  constructor(mode: BridgeMode, entries: RouteEntry[]) {
    this.mode = mode;
    for (const entry of entries) {
      this.addEntry(entry);
    }
  }

  private static inboundKey(channel: string, accountId: string, peerId: string): string {
    return `${channel.trim().toLowerCase()}\u0000${accountId.trim()}\u0000${peerId.trim()}`;
  }

  private static outboundKey(accountRef: string, peerRef: string): string {
    return `${accountRef.trim()}\u0000${peerRef.trim()}`;
  }

  private addEntry(raw: RouteEntry): void {
    const entry: RouteEntry = {
      account_ref: raw.account_ref.trim(),
      peer_ref: raw.peer_ref.trim(),
      channel: raw.channel.trim().toLowerCase(),
      account_id: raw.account_id.trim(),
      peer_id: raw.peer_id.trim(),
    };

    if (
      !entry.account_ref ||
      !entry.peer_ref ||
      !entry.channel ||
      !entry.account_id ||
      !entry.peer_id
    ) {
      throw new Error("route entry contains empty required field");
    }

    const usesSim = isSimRef(entry.account_ref) || isSimRef(entry.peer_ref);
    if (this.mode === "fixture" && (!isSimRef(entry.account_ref) || !isSimRef(entry.peer_ref))) {
      throw new Error("fixture mode routes must use sim_* account_ref and peer_ref");
    }
    if (this.mode === "demo" && usesSim) {
      throw new Error("demo mode must never map sim_* references to real accounts");
    }

    const inKey = RouteStore.inboundKey(entry.channel, entry.account_id, entry.peer_id);
    if (this.inboundMap.has(inKey)) {
      throw new Error("duplicate inbound route mapping detected");
    }
    const outKey = RouteStore.outboundKey(entry.account_ref, entry.peer_ref);
    if (this.outboundMap.has(outKey)) {
      throw new Error("duplicate outbound route mapping detected");
    }

    this.inboundMap.set(inKey, entry);
    this.outboundMap.set(outKey, entry);
  }

  getMode(): BridgeMode {
    return this.mode;
  }

  size(): number {
    return this.inboundMap.size;
  }

  resolveInbound(channel: string, accountId: string, peerId: string): RouteEntry | null {
    if (!channel.trim() || !accountId.trim() || !peerId.trim()) {
      return null;
    }
    return this.inboundMap.get(RouteStore.inboundKey(channel, accountId, peerId)) ?? null;
  }

  resolveOutbound(accountRef: string, peerRef: string): RouteEntry | null {
    if (!accountRef.trim() || !peerRef.trim()) {
      return null;
    }
    if (this.mode === "demo" && (isSimRef(accountRef) || isSimRef(peerRef))) {
      return null;
    }
    return this.outboundMap.get(RouteStore.outboundKey(accountRef, peerRef)) ?? null;
  }
}

export function loadRouteStoreFromFile(filePath: string, expectedMode: BridgeMode): RouteStore {
  if (!fs.existsSync(filePath)) {
    throw new Error(`routes file not found: ${filePath}`);
  }
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<RoutesFile>;
  if (!raw || typeof raw !== "object") {
    throw new Error("routes file must be a JSON object");
  }
  if (raw.mode !== expectedMode) {
    throw new Error(`routes file mode (${String(raw.mode)}) does not match bridge mode (${expectedMode})`);
  }
  if (!Array.isArray(raw.routes)) {
    throw new Error("routes file must contain a routes array");
  }
  return new RouteStore(expectedMode, raw.routes);
}

/**
 * Offline fixture routes corresponding strictly to contracts/fixtures.json.
 * Never used in demo mode.
 */
export function createFixtureRouteStore(): RouteStore {
  return new RouteStore("fixture", [
    {
      account_ref: "sim_a",
      peer_ref: "sim_1",
      channel: "openclaw-weixin",
      account_id: "sim-wx-acct-a",
      peer_id: "sim-wx-peer-1",
    },
    {
      account_ref: "sim_b",
      peer_ref: "sim_2",
      channel: "openclaw-weixin",
      account_id: "sim-wx-acct-b",
      peer_id: "sim-wx-peer-2",
    },
    {
      account_ref: "sim_c",
      peer_ref: "sim_3",
      channel: "openclaw-weixin",
      account_id: "sim-wx-acct-c",
      peer_id: "sim-wx-peer-3",
    },
  ]);
}
