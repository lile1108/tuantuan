import type { TurnKind } from "./types.js";

export const MAX_TURN_TEXT_LENGTH = 2000;
export const VOICE_NO_TRANSCRIPT_REPLY = "我暂时没听清这条语音，麻烦改发文字告诉我吧。";
export const TEXT_TOO_LONG_REPLY = "这条消息太长啦，麻烦分成简短一点的话再发给我吧。";

/**
 * Subset of OpenClaw before_dispatch event fields (supports both official
 * PluginHookBeforeDispatchEvent and raw/simulated WeChat channel fields).
 */
export interface InboundEventLike {
  channel?: string;
  channelId?: string;
  OriginatingChannel?: string;
  Provider?: string;
  accountId?: string;
  AccountId?: string;
  conversationId?: string;
  senderId?: string;
  from?: string;
  From?: string;
  OriginatingTo?: string;
  to?: string;
  isGroup?: boolean;
  chatType?: string;
  ChatType?: string;
  content?: string;
  body?: string;
  Body?: string;
  cleanedBody?: string;
  messageId?: string;
  messageSid?: string;
  MessageSid?: string;
  messageSidFull?: string;
  MessageSidFull?: string;
  vendorMessageId?: string;
  messageType?: "text" | "voice" | "audio" | "image" | "other" | string;
  mediaType?: string;
  MediaType?: string;
  hasVoice?: boolean;
  voiceTranscript?: string;
  transcript?: string;
  sessionKey?: string;
  metadata?: Record<string, unknown>;
}

export interface InboundContextLike {
  channelId?: string;
  accountId?: string;
  conversationId?: string;
  sessionKey?: string;
}

export interface InboundFieldPresence {
  hasChannelId: boolean;
  hasAccountId: boolean;
  hasConversationId: boolean;
  hasSenderId: boolean;
  hasFrom: boolean;
  hasMessageId: boolean;
  hasVendorMessageId: boolean;
  hasStableEventId: boolean;
  isGroup: boolean;
  hasContent: boolean;
  isVoice: boolean;
  hasVoiceTranscript: boolean;
}

export type NormalizedInbound =
  | {
      status: "not_target_channel";
      reason: string;
    }
  | {
      status: "not_private_chat";
      reason: string;
    }
  | {
      status: "missing_identity";
      reason: string;
      channel: string;
      fields: InboundFieldPresence;
    }
  | {
      status: "missing_event_id";
      reason: string;
      channel: string;
      accountId: string;
      peerId: string;
      fields: InboundFieldPresence;
    }
  | {
      status: "local_reply";
      reason: "voice_without_transcript" | "text_too_long";
      channel: string;
      accountId: string;
      peerId: string;
      eventId: string;
      replyText: string;
    }
  | {
      status: "ignore_local";
      reason: "empty_text" | "unsupported_media";
      channel: string;
      accountId: string;
      peerId: string;
    }
  | {
      status: "ready";
      channel: string;
      accountId: string;
      peerId: string;
      eventId: string;
      kind: TurnKind;
      text: string;
      fields: InboundFieldPresence;
    };

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Rejects clearly synthetic/random fallback IDs that are not stable vendor IDs.
 * WeChat iLink message IDs are numeric/string vendor IDs; local random UUIDs or
 * synthetic prefixes (e.g. "openclaw-weixin:" random fallback) must not be treated
 * as stable deduplication keys.
 */
export function isStableVendorEventId(raw: string | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("openclaw-weixin:") ||
    lower.startsWith("openclaw-weixin-") ||
    lower.startsWith("local-") ||
    lower.startsWith("rand-") ||
    lower.startsWith("tmp-") ||
    lower.startsWith("generated-")
  ) {
    return false;
  }
  return true;
}

export function extractChannel(
  event: InboundEventLike,
  ctx?: InboundContextLike
): string | undefined {
  const raw =
    nonEmptyString(ctx?.channelId) ??
    nonEmptyString(event.channelId) ??
    nonEmptyString(event.channel) ??
    nonEmptyString(event.OriginatingChannel) ??
    nonEmptyString(event.Provider);
  return raw?.toLowerCase();
}

export function extractAccountId(
  event: InboundEventLike,
  ctx?: InboundContextLike
): string | undefined {
  return (
    nonEmptyString(ctx?.accountId) ??
    nonEmptyString(event.accountId) ??
    nonEmptyString(event.AccountId)
  );
}

export function extractPeerId(
  event: InboundEventLike,
  ctx?: InboundContextLike
): string | undefined {
  // Never assume senderId is always populated (openclaw-weixin inbound.ts sets From/OriginatingTo, not SenderId).
  return (
    nonEmptyString(ctx?.conversationId) ??
    nonEmptyString(event.conversationId) ??
    nonEmptyString(event.senderId) ??
    nonEmptyString(event.from) ??
    nonEmptyString(event.From) ??
    nonEmptyString(event.OriginatingTo)
  );
}

export function extractStableEventId(event: InboundEventLike): string | undefined {
  const metaMsgId =
    event.metadata && typeof event.metadata === "object"
      ? nonEmptyString(event.metadata.MessageSidFull) ??
        nonEmptyString(event.metadata.messageSidFull) ??
        nonEmptyString(event.metadata.vendorMessageId) ??
        nonEmptyString(event.metadata.message_id) ??
        nonEmptyString(event.metadata.messageId)
      : undefined;

  // In @tencent-weixin/openclaw-weixin@2.4.10, MessageSid is randomly generated via
  // generateId("openclaw-weixin"), while MessageSidFull holds the real provider message_id.
  const candidates = [
    nonEmptyString(event.MessageSidFull),
    nonEmptyString(event.messageSidFull),
    nonEmptyString(event.vendorMessageId),
    metaMsgId,
    nonEmptyString(event.messageSid),
    nonEmptyString(event.MessageSid),
    nonEmptyString(event.messageId),
  ];

  for (const candidate of candidates) {
    if (isStableVendorEventId(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function inspectInboundFields(
  event: InboundEventLike,
  ctx?: InboundContextLike
): InboundFieldPresence {
  const channel = extractChannel(event, ctx);
  const accountId = extractAccountId(event, ctx);
  const convId = nonEmptyString(ctx?.conversationId) ?? nonEmptyString(event.conversationId);
  const senderId = nonEmptyString(event.senderId);
  const from = nonEmptyString(event.from) ?? nonEmptyString(event.From);
  const rawMsgId =
    nonEmptyString(event.messageId) ??
    nonEmptyString(event.messageSid) ??
    nonEmptyString(event.MessageSid);
  const vendorMsgId =
    nonEmptyString(event.MessageSidFull) ??
    nonEmptyString(event.messageSidFull) ??
    nonEmptyString(event.vendorMessageId);
  const stableEventId = extractStableEventId(event);
  const isGroup =
    event.isGroup === true || event.chatType === "group" || event.ChatType === "group";
  const content =
    nonEmptyString(event.content) ??
    nonEmptyString(event.cleanedBody) ??
    nonEmptyString(event.body) ??
    nonEmptyString(event.Body);
  const mediaType = (nonEmptyString(event.mediaType) ?? nonEmptyString(event.MediaType) ?? "").toLowerCase();
  const isVoicePlaceholder = content === "[语音]";
  const isVoice =
    event.hasVoice === true ||
    event.messageType === "voice" ||
    event.messageType === "audio" ||
    mediaType.startsWith("audio/") ||
    isVoicePlaceholder;
  const rawVoiceTranscript =
    nonEmptyString(event.voiceTranscript) ??
    nonEmptyString(event.transcript) ??
    (isVoice && content && !isVoicePlaceholder ? content : undefined);
  const voiceTranscript =
    rawVoiceTranscript && rawVoiceTranscript !== "[语音]" ? rawVoiceTranscript : undefined;

  return {
    hasChannelId: Boolean(channel),
    hasAccountId: Boolean(accountId),
    hasConversationId: Boolean(convId),
    hasSenderId: Boolean(senderId),
    hasFrom: Boolean(from),
    hasMessageId: Boolean(rawMsgId),
    hasVendorMessageId: Boolean(vendorMsgId),
    hasStableEventId: Boolean(stableEventId),
    isGroup,
    hasContent: Boolean(content),
    isVoice,
    hasVoiceTranscript: Boolean(voiceTranscript),
  };
}

export function normalizeInboundEvent(
  event: InboundEventLike,
  ctx: InboundContextLike | undefined,
  allowedChannels: readonly string[]
): NormalizedInbound {
  const fields = inspectInboundFields(event, ctx);
  const channel = extractChannel(event, ctx);
  if (!channel || !allowedChannels.includes(channel)) {
    return { status: "not_target_channel", reason: "channel_not_in_allowlist" };
  }

  if (fields.isGroup) {
    return { status: "not_private_chat", reason: "group_chat_not_supported" };
  }

  const accountId = extractAccountId(event, ctx);
  const peerId = extractPeerId(event, ctx);
  if (!accountId || !peerId) {
    return {
      status: "missing_identity",
      reason: !accountId ? "missing_account_id" : "missing_peer_id",
      channel,
      fields,
    };
  }

  const eventId = extractStableEventId(event);
  if (!eventId) {
    return {
      status: "missing_event_id",
      reason: "missing_stable_vendor_event_id",
      channel,
      accountId,
      peerId,
      fields,
    };
  }

  // Handle voice input: only forward when a trusted transcript exists.
  // In openclaw-weixin@2.4.10, voice without transcript produces Body === "[语音]".
  if (fields.isVoice) {
    const candidates = [
      nonEmptyString(event.voiceTranscript),
      nonEmptyString(event.transcript),
      nonEmptyString(event.cleanedBody),
      nonEmptyString(event.content),
      nonEmptyString(event.body),
      nonEmptyString(event.Body),
    ];
    const transcript = candidates.find((c): c is string => Boolean(c) && c !== "[语音]");

    if (!transcript) {
      return {
        status: "local_reply",
        reason: "voice_without_transcript",
        channel,
        accountId,
        peerId,
        eventId,
        replyText: VOICE_NO_TRANSCRIPT_REPLY,
      };
    }

    if (transcript.length > MAX_TURN_TEXT_LENGTH) {
      return {
        status: "local_reply",
        reason: "text_too_long",
        channel,
        accountId,
        peerId,
        eventId,
        replyText: TEXT_TOO_LONG_REPLY,
      };
    }

    return {
      status: "ready",
      channel,
      accountId,
      peerId,
      eventId,
      kind: "voice_transcript",
      text: transcript,
      fields,
    };
  }

  const text =
    nonEmptyString(event.content) ??
    nonEmptyString(event.cleanedBody) ??
    nonEmptyString(event.body) ??
    nonEmptyString(event.Body);

  if (!text) {
    return {
      status: "ignore_local",
      reason: event.messageType && event.messageType !== "text" ? "unsupported_media" : "empty_text",
      channel,
      accountId,
      peerId,
    };
  }

  if (text.length > MAX_TURN_TEXT_LENGTH) {
    // Never truncate and send as authorization; ask user to shorten.
    return {
      status: "local_reply",
      reason: "text_too_long",
      channel,
      accountId,
      peerId,
      eventId,
      replyText: TEXT_TOO_LONG_REPLY,
    };
  }

  return {
    status: "ready",
    channel,
    accountId,
    peerId,
    eventId,
    kind: "text",
    text,
    fields,
  };
}
