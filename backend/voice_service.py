"""V2–V4 backend voice adapters (ASR + TTS), strict audio validation, idempotency, and reply binding.

Ordinary chat audio is processed ephemerally in memory and never persisted to disk, SQLite, or logs.
Credentials are loaded strictly from environment or local untracked keyfiles, never exposed to browsers.
"""

from __future__ import annotations

import base64
import hashlib
import os
import re
import secrets
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import httpx

from . import identity, voice_guard
from . import upstream
from .model import APP_NAME

MAX_AUDIO_BYTES = 5 * 1024 * 1024
MAX_AUDIO_DURATION_MS = 30_000
MIN_AUDIO_DURATION_MS = 350
TRANSCRIBE_TIMEOUT_S = 15.0
TRANSCODE_TIMEOUT_S = 6
UPLOAD_GRACE_S = 6
SPEAK_TIMEOUT_S = 15.0
REPLY_BINDING_TTL_S = 180.0
TRANSCRIBE_CACHE_TTL_S = 120.0
MAX_CACHE_ENTRIES = 32

ALLOWED_AUDIO_MIMES = frozenset(
    {
        "audio/mp4",
        "audio/m4a",
        "audio/x-m4a",
        "audio/webm",
        "audio/ogg",
        "audio/wav",
        "audio/x-wav",
        "audio/mpeg",
        "audio/mp3",
    }
)

# Curated cute, natural Chinese Qwen3-TTS preset voices (never clones real family members)
CURATED_VOICES = (
    {
        "id": "Bella",
        "label": f"{APP_NAME}·萌宝童声",
        "desc": "软萌可爱的童声小团子（默认）",
        "rate": 1.0,
    },
    {
        "id": "Momo",
        "label": f"{APP_NAME}·茉兔撒娇",
        "desc": "俏皮撒娇、元气活泼的陪伴声线",
        "rate": 1.0,
    },
    {
        "id": "Chelsie",
        "label": f"{APP_NAME}·千雪甜美",
        "desc": "清甜灵动、自然轻快的二次元声线",
        "rate": 1.0,
    },
    {
        "id": "Serena",
        "label": f"{APP_NAME}·柔和暖心",
        "desc": "温和清楚、适合老人和睡前聊天",
        "rate": 0.96,
    },
)


# Legacy CosyVoice v2 preset catalog (kept only when explicitly configured with cosyvoice-*)
LEGACY_COSYVOICE_VOICES = (
    {
        "id": "longxiaochun_v2",
        "label": f"{APP_NAME}·温暖轻快",
        "desc": "自然清晰、温暖轻快的日常陪伴声线（旧版）",
        "rate": 1.0,
    },
    {
        "id": "longwan_v2",
        "label": f"{APP_NAME}·柔和亲切",
        "desc": "语速略缓、吐字清楚，适合老人和睡前聊天（旧版）",
        "rate": 0.94,
    },
    {
        "id": "longshu_v2",
        "label": f"{APP_NAME}·故事讲述",
        "desc": "平稳舒缓、适合讲故事和玩声音照片（旧版）",
        "rate": 0.96,
    },
)
LEGACY_COSYVOICE_IDS = frozenset(v["id"] for v in LEGACY_COSYVOICE_VOICES)


class VoiceError(Exception):
    """Structured voice service error mapped cleanly to HTTP responses."""

    def __init__(self, status: int, code: str, retryable: bool = False):
        super().__init__(code)
        self.status = status
        self.code = code
        self.retryable = retryable

    def to_dict(self) -> dict[str, object]:
        return {"code": self.code, "retryable": self.retryable}


@dataclass(frozen=True)
class TranscribeResult:
    text: str
    confidence: float | None = None
    duration_ms: int = 0


@dataclass(frozen=True)
class SynthesizeResult:
    audio: bytes
    mime: str
    duration_ms: int = 0


class ASRAdapter(Protocol):
    name: str

    def transcribe(
        self, audio: bytes, mime: str, locale: str = "zh-CN"
    ) -> TranscribeResult: ...


class TTSAdapter(Protocol):
    name: str

    def synthesize(self, text: str, voice: str = "") -> SynthesizeResult: ...


def normalize_mime(content_type: str) -> str:
    raw = (content_type or "").split(";", 1)[0].strip().lower()
    if raw == "audio/x-wav":
        return "audio/wav"
    if raw in ("audio/m4a", "audio/x-m4a"):
        return "audio/mp4"
    if raw == "audio/mp3":
        return "audio/mpeg"
    return raw


def _detect_container(audio: bytes) -> str:
    if len(audio) < 4:
        return ""
    if len(audio) >= 12 and audio[:4] == b"RIFF" and audio[8:12] == b"WAVE":
        return "audio/wav"
    if len(audio) >= 8 and audio[4:8] == b"ftyp":
        return "audio/mp4"
    if audio[:4] == b"\x1a\x45\xdf\xa3":
        return "audio/webm"
    if audio[:4] == b"OggS":
        return "audio/ogg"
    if audio[:3] == b"ID3" or (audio[0] == 0xFF and (audio[1] & 0xE0) == 0xE0):
        return "audio/mpeg"
    return ""


def _parse_wav_duration_ms(audio: bytes) -> int | None:
    if len(audio) < 44 or audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
        return None
    offset = 12
    byte_rate = 0
    data_size = 0
    while offset + 8 <= len(audio):
        chunk_id = audio[offset : offset + 4]
        chunk_size = struct.unpack_from("<I", audio, offset + 4)[0]
        body_start = offset + 8
        if chunk_id == b"fmt " and chunk_size >= 16 and body_start + 16 <= len(audio):
            byte_rate = struct.unpack_from("<I", audio, body_start + 8)[0]
        elif chunk_id == b"data":
            data_size = min(chunk_size, max(0, len(audio) - body_start))
        offset = body_start + chunk_size + (chunk_size % 2)
    if byte_rate > 0 and data_size > 0:
        return round(data_size * 1000 / byte_rate)
    return None


def validate_audio_upload(audio: bytes, content_type: str) -> tuple[str, int | None]:
    """Validate audio size, MIME whitelist, container magic bytes, and WAV duration."""
    if not audio:
        raise VoiceError(422, "NO_SPEECH", retryable=True)
    if len(audio) > MAX_AUDIO_BYTES:
        raise VoiceError(413, "AUDIO_TOO_LARGE", retryable=False)

    base_mime = normalize_mime(content_type)
    if base_mime not in ALLOWED_AUDIO_MIMES:
        raise VoiceError(415, "UNSUPPORTED_FORMAT", retryable=False)

    detected = _detect_container(audio)
    if not detected:
        raise VoiceError(415, "INVALID_CONTAINER", retryable=False)

    compatible = (
        detected == base_mime
        or (detected == "audio/webm" and base_mime == "audio/ogg")
        or (detected == "audio/ogg" and base_mime == "audio/webm")
    )
    if not compatible:
        raise VoiceError(415, "INVALID_CONTAINER", retryable=False)

    wav_ms = _parse_wav_duration_ms(audio) if detected == "audio/wav" else None
    if wav_ms is not None and wav_ms > MAX_AUDIO_DURATION_MS + 2500:
        raise VoiceError(413, "AUDIO_TOO_LONG", retryable=False)
    return detected, wav_ms


def transcode_to_wav_16k(audio: bytes, detected_mime: str) -> bytes:
    """Convert non-WAV container to 16 kHz mono PCM WAV via ffmpeg with fixed safe args."""
    if detected_mime == "audio/wav":
        return audio
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return audio
    ext = {
        "audio/mp4": ".m4a",
        "audio/webm": ".webm",
        "audio/ogg": ".ogg",
        "audio/mpeg": ".mp3",
    }.get(detected_mime, ".bin")
    with tempfile.TemporaryDirectory(prefix="nhb-asr-") as tmp:
        src = Path(tmp) / ("in" + ext)
        dst = Path(tmp) / "out.wav"
        src.write_bytes(audio)
        try:
            subprocess.run(
                [
                    ffmpeg_bin,
                    "-v",
                    "error",
                    "-y",
                    "-i",
                    str(src),
                    "-ac",
                    "1",
                    "-ar",
                    "16000",
                    "-t",
                    "32",
                    "-f",
                    "wav",
                    str(dst),
                ],
                check=True,
                timeout=TRANSCODE_TIMEOUT_S,
                capture_output=True,
            )
            if dst.is_file() and dst.stat().st_size > 44:
                return dst.read_bytes()
        except (subprocess.SubprocessError, OSError):
            return audio
    return audio


def sanitize_for_speech(raw_text: str) -> str:
    """Strip Markdown, code/technical markers, and excess symbols while keeping natural punctuation."""
    text = (raw_text or "").strip()
    if not text:
        return ""
    # Replace markdown links [label](url) -> label
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    # Remove fenced/inline code markers and markdown emphasis/headings/bullets
    text = re.sub(r"```[\s\S]*?```", "", text)
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = re.sub(r"(?m)^\s{0,3}(?:#{1,6}\s*|[-*+]\s+)", "", text)
    text = re.sub(r"[*_~|>]+", "", text)
    # Remove raw URLs
    text = re.sub(r"https?://\S+", "", text)
    # Remove emoji / pictograph ranges cleanly while keeping Chinese/ASCII/punctuation
    text = re.sub(
        r"[\U0001F300-\U0001FAFF\u2600-\u27BF]+",
        "",
        text,
    )
    # Collapse repeated whitespace/newlines into gentle pause punctuation
    text = re.sub(r"\n+", "。", text)
    text = re.sub(r"\s{2,}", " ", text)
    text = re.sub(r"[。]{2,}", "。", text)
    return text.strip()[:400]


def make_silent_wav(duration_ms: int = 320, sample_rate: int = 8000) -> bytes:
    """Generate a tiny valid PCM WAV tone/envelope for offline fixture TTS testing."""
    num_samples = max(400, int(sample_rate * duration_ms / 1000))
    # Gentle low-amplitude sine pulse so Web Audio RMS envelope can measure real amplitude > 0
    import math

    pcm = bytearray(num_samples * 2)
    for i in range(num_samples):
        env = math.sin(math.pi * i / num_samples)
        val = round(3600 * env * math.sin(2 * math.pi * 440 * i / sample_rate))
        struct.pack_into("<h", pcm, i * 2, val)
    data_len = len(pcm)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_len,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        data_len,
    )
    return header + bytes(pcm)


class DashScopeASRAdapter:
    """Aliyun DashScope qwen3-asr-flash direct sync HTTP adapter (no public OSS needed)."""

    name = "dashscope"

    def __init__(
        self,
        api_key: str,
        model: str = "qwen3-asr-flash",
        base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
    ):
        self._key = api_key
        self._model = model or "qwen3-asr-flash"
        self._url = base_url

    def transcribe(
        self, audio: bytes, mime: str, locale: str = "zh-CN"
    ) -> TranscribeResult:
        started = time.monotonic()
        send_bytes = audio
        send_mime = mime
        if mime in ("audio/webm", "audio/ogg", "audio/mp4"):
            converted = transcode_to_wav_16k(audio, mime)
            if converted != audio:
                send_bytes = converted
                send_mime = "audio/wav"
        data_uri = (
            f"data:{send_mime};base64,{base64.b64encode(send_bytes).decode('ascii')}"
        )
        try:
            resp = upstream.post(
                self._url,
                headers={"Authorization": f"Bearer {self._key}"},
                timeout=TRANSCRIBE_TIMEOUT_S,
                json={
                    "model": self._model,
                    "messages": [
                        {
                            "role": "user",
                            "content": [
                                {"type": "input_audio", "input_audio": {"data": data_uri}}
                            ],
                        }
                    ],
                    "extra_body": {"asr_options": {"language": "zh"}},
                },
            )
        except httpx.TimeoutException as exc:
            raise VoiceError(504, "UPSTREAM_TIMEOUT", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise VoiceError(503, "ASR_UPSTREAM_ERROR", retryable=True) from exc

        if resp.status_code == 429:
            raise VoiceError(429, "RATE_LIMITED", retryable=True)
        if resp.status_code >= 400:
            raise VoiceError(503, "ASR_UPSTREAM_ERROR", retryable=True)
        try:
            text = (
                resp.json()["choices"][0]["message"]["content"] or ""
            ).strip()
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise VoiceError(503, "ASR_BAD_RESPONSE", retryable=True) from exc
        elapsed = round((time.monotonic() - started) * 1000)
        return TranscribeResult(text=text, confidence=None, duration_ms=elapsed)


class DoubaoASRAdapter:
    """Volcengine Doubao Flash ASR direct sync HTTP base64 adapter."""

    name = "doubao"

    def __init__(
        self,
        api_key: str,
        resource_id: str = "volc.bigasr.auc_turbo",
        url: str = "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash",
    ):
        self._key = api_key
        self._resource_id = resource_id or "volc.bigasr.auc_turbo"
        self._url = url

    def transcribe(
        self, audio: bytes, mime: str, locale: str = "zh-CN"
    ) -> TranscribeResult:
        started = time.monotonic()
        send_bytes = audio
        send_mime = mime
        if mime in ("audio/webm", "audio/ogg", "audio/mp4"):
            converted = transcode_to_wav_16k(audio, mime)
            if converted != audio:
                send_bytes = converted
                send_mime = "audio/wav"
        fmt = {
            "audio/wav": "wav",
            "audio/mpeg": "mp3",
            "audio/mp4": "m4a",
            "audio/ogg": "ogg",
        }.get(send_mime, "wav")
        try:
            resp = upstream.post(
                self._url,
                headers={
                    "Content-Type": "application/json",
                    "X-Api-Key": self._key,
                    "X-Api-Resource-Id": self._resource_id,
                    "X-Api-Request-Id": str(uuid.uuid4()),
                    "X-Api-Sequence": "-1",
                },
                timeout=TRANSCRIBE_TIMEOUT_S,
                json={
                    "user": {"uid": "nhb-demo"},
                    "audio": {
                        "format": fmt,
                        "data": base64.b64encode(send_bytes).decode("ascii"),
                    },
                    "request": {"model_name": "bigmodel"},
                },
            )
        except httpx.TimeoutException as exc:
            raise VoiceError(504, "UPSTREAM_TIMEOUT", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise VoiceError(503, "ASR_UPSTREAM_ERROR", retryable=True) from exc

        if resp.status_code == 429:
            raise VoiceError(429, "RATE_LIMITED", retryable=True)
        if resp.status_code >= 400:
            raise VoiceError(503, "ASR_UPSTREAM_ERROR", retryable=True)
        try:
            payload = resp.json()
            text = (payload.get("result") or {}).get("text", "").strip()
        except (ValueError, AttributeError) as exc:
            raise VoiceError(503, "ASR_BAD_RESPONSE", retryable=True) from exc
        elapsed = round((time.monotonic() - started) * 1000)
        return TranscribeResult(text=text, confidence=None, duration_ms=elapsed)


def fix_streaming_wav_header(audio: bytes) -> bytes:
    """Repair streaming placeholder RIFF/data chunk sizes (e.g. 0x7FFFFFBF) for iOS Safari."""
    if len(audio) < 44 or audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
        return audio
    expected_riff = len(audio) - 8
    cur_riff = struct.unpack_from("<I", audio, 4)[0]
    offset = 12
    data_size_pos = -1
    expected_data = 0
    cur_data = 0
    while offset + 8 <= len(audio):
        cid = audio[offset : offset + 4]
        csize = struct.unpack_from("<I", audio, offset + 4)[0]
        body_start = offset + 8
        if cid == b"data":
            data_size_pos = offset + 4
            cur_data = csize
            expected_data = max(0, len(audio) - body_start)
            break
        if csize > len(audio) - body_start:
            break
        offset = body_start + csize + (csize % 2)
    if cur_riff == expected_riff and (data_size_pos < 0 or cur_data == expected_data):
        return audio
    patched = bytearray(audio)
    struct.pack_into("<I", patched, 4, expected_riff)
    if data_size_pos >= 0:
        struct.pack_into("<I", patched, data_size_pos, expected_data)
    return bytes(patched)


def _normalize_dashscope_audio_url(url: str) -> str:
    try:
        parsed = httpx.URL(url)
    except (httpx.InvalidURL, ValueError, TypeError):
        return ""
    host = (parsed.host or "").lower()
    if parsed.scheme not in ("https", "http"):
        return ""
    if not (host == "aliyuncs.com" or host.endswith(".aliyuncs.com")):
        return ""
    return str(parsed.copy_with(scheme="https"))


class DashScopeTTSAdapter:
    """Aliyun DashScope Qwen3-TTS (default) & legacy CosyVoice HTTP synthesis adapter."""

    name = "dashscope"

    def __init__(
        self,
        api_key: str,
        model: str = "qwen3-tts-flash",
        default_voice: str = "Bella",
        url: str = "",
    ):
        self._key = api_key
        self._model = model or "qwen3-tts-flash"
        self.uses_qwen_tts = self._model.startswith("qwen") or (
            bool(url) and "multimodal-generation" in url
        )
        default_catalog = (
            CURATED_VOICES if self.uses_qwen_tts else LEGACY_COSYVOICE_VOICES
        )
        self.voices = default_catalog
        self.default_voice = default_voice or default_catalog[0]["id"]
        if url:
            self._url = url
        elif self.uses_qwen_tts:
            self._url = (
                "https://dashscope.aliyuncs.com/api/v1/services/aigc/"
                "multimodal-generation/generation"
            )
        else:
            self._url = (
                "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/"
                "SpeechSynthesizer"
            )

    def synthesize(self, text: str, voice: str = "") -> SynthesizeResult:
        started = time.monotonic()
        chosen = voice or self.default_voice
        preset = next((v for v in self.voices if v["id"] == chosen), self.voices[0])

        if self.uses_qwen_tts:
            return self._synthesize_qwen_tts(text, preset, started)
        return self._synthesize_legacy_cosyvoice(text, chosen, preset, started)

    def _synthesize_qwen_tts(
        self, text: str, preset: dict[str, object], started: float
    ) -> SynthesizeResult:
        try:
            resp = upstream.post(
                self._url,
                headers={
                    "Authorization": f"Bearer {self._key}",
                    "Content-Type": "application/json",
                },
                timeout=SPEAK_TIMEOUT_S,
                json={
                    "model": self._model,
                    "input": {
                        "text": text,
                        "voice": preset["id"],
                        "language_type": "Chinese",
                    },
                },
            )
        except httpx.TimeoutException as exc:
            raise VoiceError(504, "UPSTREAM_TIMEOUT", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise VoiceError(503, "TTS_UPSTREAM_ERROR", retryable=True) from exc

        if resp.status_code == 429:
            raise VoiceError(429, "RATE_LIMITED", retryable=True)
        if resp.status_code >= 400:
            raise VoiceError(503, "TTS_UPSTREAM_ERROR", retryable=True)

        try:
            payload = resp.json()
            audio_obj = (payload.get("output") or {}).get("audio") or {}
        except (ValueError, AttributeError) as exc:
            raise VoiceError(503, "TTS_BAD_RESPONSE", retryable=True) from exc

        audio_url = str(audio_obj.get("url") or "").strip()
        audio_b64 = str(audio_obj.get("data") or "").strip()
        raw_audio = b""
        header_mime = ""
        if audio_url:
            safe_url = _normalize_dashscope_audio_url(audio_url)
            if not safe_url:
                raise VoiceError(503, "TTS_BAD_RESPONSE", retryable=False)
            try:
                dl = upstream.get(
                    safe_url,
                    timeout=SPEAK_TIMEOUT_S,
                    follow_redirects=False,
                )
            except httpx.TimeoutException as exc:
                raise VoiceError(504, "UPSTREAM_TIMEOUT", retryable=True) from exc
            except httpx.HTTPError as exc:
                raise VoiceError(503, "TTS_UPSTREAM_ERROR", retryable=True) from exc
            if dl.status_code >= 400 or not dl.content:
                raise VoiceError(503, "TTS_UPSTREAM_ERROR", retryable=True)
            raw_audio = dl.content
            header_mime = normalize_mime(dl.headers.get("content-type", ""))
        elif audio_b64:
            try:
                raw_audio = base64.b64decode(audio_b64, validate=True)
            except ValueError as exc:
                raise VoiceError(503, "TTS_BAD_RESPONSE", retryable=True) from exc
        else:
            raise VoiceError(503, "TTS_BAD_RESPONSE", retryable=True)

        detected = _detect_container(raw_audio)
        mime = detected or (header_mime if header_mime.startswith("audio/") else "audio/wav")
        if mime == "audio/wav":
            raw_audio = fix_streaming_wav_header(raw_audio)
        elapsed = round((time.monotonic() - started) * 1000)
        return SynthesizeResult(audio=raw_audio, mime=mime, duration_ms=elapsed)

    def _synthesize_legacy_cosyvoice(
        self, text: str, requested_voice: str, preset: dict[str, object], started: float
    ) -> SynthesizeResult:
        try:
            resp = upstream.post(
                self._url,
                headers={
                    "Authorization": f"Bearer {self._key}",
                    "Content-Type": "application/json",
                },
                timeout=SPEAK_TIMEOUT_S,
                json={
                    "model": self._model,
                    "input": {"text": text},
                    "parameters": {
                        "voice": requested_voice or preset["id"],
                        "format": "mp3",
                        "sample_rate": 22050,
                        "volume": 55,
                        "rate": preset["rate"],
                    },
                },
            )
        except httpx.TimeoutException as exc:
            raise VoiceError(504, "UPSTREAM_TIMEOUT", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise VoiceError(503, "TTS_UPSTREAM_ERROR", retryable=True) from exc

        if resp.status_code == 429:
            raise VoiceError(429, "RATE_LIMITED", retryable=True)
        if resp.status_code >= 400 or not resp.content:
            raise VoiceError(503, "TTS_UPSTREAM_ERROR", retryable=True)
        ct = normalize_mime(resp.headers.get("content-type", "audio/mpeg"))
        mime = ct if ct.startswith("audio/") else "audio/mpeg"
        elapsed = round((time.monotonic() - started) * 1000)
        return SynthesizeResult(audio=resp.content, mime=mime, duration_ms=elapsed)


class FixtureASRAdapter:
    """Explicit offline test-only ASR adapter (never enabled automatically in live mode)."""

    name = "fixture"

    def __init__(self, script: list[str | dict | Exception] | None = None):
        self._script = list(script or [])
        self._index = 0
        self.calls = 0

    def transcribe(
        self, audio: bytes, mime: str, locale: str = "zh-CN"
    ) -> TranscribeResult:
        self.calls += 1
        if self._script:
            item = self._script[min(self._index, len(self._script) - 1)]
            self._index += 1
            if isinstance(item, Exception):
                raise item
            if isinstance(item, dict):
                return TranscribeResult(
                    text=str(item.get("text", "")),
                    confidence=item.get("confidence"),
                    duration_ms=int(item.get("duration_ms", 18)),
                )
            return TranscribeResult(text=str(item), confidence=None, duration_ms=18)
        return TranscribeResult(text="今天天气真好", confidence=None, duration_ms=15)


class FixtureTTSAdapter:
    """Explicit offline test-only TTS adapter returning valid audible-envelope WAV."""

    name = "fixture"

    def __init__(self, fail_next: Exception | None = None):
        self.fail_next = fail_next
        self.calls = 0
        self.spoken_texts: list[str] = []

    def synthesize(self, text: str, voice: str = "") -> SynthesizeResult:
        self.calls += 1
        if self.fail_next is not None:
            err = self.fail_next
            self.fail_next = None
            raise err
        self.spoken_texts.append(text)
        duration = min(1400, max(280, len(text) * 40))
        return SynthesizeResult(
            audio=make_silent_wav(duration_ms=duration),
            mime="audio/wav",
            duration_ms=12,
        )


CLIPS = {
    "preview": "你好呀，我是团团。今天，想和我聊点什么呀？",
    "wake": "嗯～伸个懒腰，我醒啦，随时可以和我聊天。",
    "night": "晚安，好好休息。",
    "pet0": "嘿嘿，摸到我的小芽啦！",
    "pet1": "面团软软的，像刚出炉一样暖和。",
    "pet2": "叮铃铃～红领巾上的小铃铛响啦。",
    "pet3": "再长高一点，我就能看见窗外的屋顶了。",
    "pet4": "咔嚓！这一下，算一张声音照片吗？",
}


class VoiceService:
    """Coordinates capabilities, transcribe idempotency, short-lived reply binding, and TTS."""

    def __init__(
        self,
        *,
        asr: ASRAdapter | None = None,
        tts: TTSAdapter | None = None,
        build_version: str = "tuantuan-api-v1",
        clip_dir: Path | None = None,
        clock=time.time,
    ):
        self._asr = asr
        self._clip_dir = clip_dir
        self._clips = {}
        self._clip_locks = {}
        self._tts = tts
        self._voices = (
            tts.voices
            if isinstance(tts, DashScopeTTSAdapter)
            else CURATED_VOICES
        )
        self._default_voice = self._voices[0]["id"]
        if isinstance(tts, DashScopeTTSAdapter) and tts.default_voice in {
            v["id"] for v in self._voices
        }:
            self._default_voice = tts.default_voice
        self._build_version = build_version
        self._clock = clock
        self._lock = threading.Lock()
        # Cancelling playback on a phone cannot interrupt a provider that's
        # already synthesizing. Do not block that person's next ASR request.
        self._asr_inflight: set[int] = set()
        self._tts_inflight: set[int] = set()
        # (role, event) -> (digest, result_dict, expires_at)
        self._transcribe_cache: dict[tuple[int, str], tuple[str, dict, float]] = {}
        # reply_id -> (role, event, speakable_text, expires_at)
        self._reply_bindings: dict[str, tuple[int, str, str, float]] = {}
        # (reply_id, voice_id) -> (audio_bytes, mime, expires_at)
        self._speak_cache: dict[tuple[str, str], tuple[bytes, str, float]] = {}

    def clip(self, name: str, voice: str) -> tuple[bytes, str]:
        if name not in CLIPS or voice not in {v["id"] for v in self._voices}:
            raise VoiceError(422, "INVALID_CLIP", retryable=False)
        if not self._tts:
            raise VoiceError(503, "PROVIDER_UNAVAILABLE", retryable=False)
        key = (voice, name)
        with self._lock:
            lock = self._clip_locks.setdefault(key, threading.Lock())
        with lock:
            if key in self._clips:
                return self._clips[key]
            path = None
            if self._clip_dir and isinstance(self._tts, DashScopeTTSAdapter):
                tag = f"{self._tts._model}:{voice}:{CLIPS[name]}"
                path = self._clip_dir / (hashlib.sha256(tag.encode()).hexdigest() + ".wav")
                if path.is_file():
                    audio = path.read_bytes()
                    if audio.startswith(b"RIFF") and len(audio) > 44:
                        self._clips[key] = (audio, "audio/wav")
                        return self._clips[key]
            result = self._tts.synthesize(CLIPS[name], voice=voice)
            if not result.audio:
                raise VoiceError(503, "TTS_EMPTY_AUDIO", retryable=True)
            if path and result.audio.startswith(b"RIFF"):
                try:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    tmp = path.with_suffix(f".{uuid.uuid4().hex}.tmp")
                    tmp.write_bytes(result.audio)
                    tmp.replace(path)
                except OSError:
                    pass
            self._clips[key] = (result.audio, result.mime)
            return self._clips[key]

    def capabilities(self) -> dict[str, object]:
        return {
            "buildVersion": self._build_version,
            "voiceEnabled": bool(self._asr or self._tts),
            "asrAvailable": self._asr is not None,
            "ttsAvailable": self._tts is not None,
            "asrProvider": self._asr.name if self._asr else "unavailable",
            "ttsProvider": self._tts.name if self._tts else "unavailable",
            "ttsVoices": list(self._voices),
            "defaultVoice": self._default_voice,
            "limits": {
                "maxDurationMs": MAX_AUDIO_DURATION_MS,
                "minDurationMs": MIN_AUDIO_DURATION_MS,
                "maxBytes": MAX_AUDIO_BYTES,
            },
            "timeouts": {
                "transcribeMs": int(
                    (TRANSCRIBE_TIMEOUT_S + TRANSCODE_TIMEOUT_S + UPLOAD_GRACE_S) * 1000
                ),
                "chatMs": 15000,
                "speakMs": int(SPEAK_TIMEOUT_S * 1000),
            },
        }

    def _prune(self, now: float) -> None:
        self._transcribe_cache = {
            k: v for k, v in self._transcribe_cache.items() if v[2] > now
        }
        self._reply_bindings = {
            k: v for k, v in self._reply_bindings.items() if v[3] > now
        }
        self._speak_cache = {
            k: v for k, v in self._speak_cache.items() if v[2] > now
        }
        if len(self._speak_cache) > MAX_CACHE_ENTRIES:
            oldest = sorted(self._speak_cache.items(), key=lambda kv: kv[1][2])
            for k, _ in oldest[: len(self._speak_cache) - MAX_CACHE_ENTRIES]:
                self._speak_cache.pop(k, None)

    def bind_reply(self, role: int, event: str, reply_text: str) -> str:
        role = identity.voice_owner(role)
        """Bind a server-produced reply to (role, event) for authorized TTS synthesis only."""
        speakable = sanitize_for_speech(reply_text)
        if not speakable or not event:
            return ""
        now = self._clock()
        reply_id = "rep-" + secrets.token_urlsafe(12)
        with self._lock:
            self._prune(now)
            self._reply_bindings[reply_id] = (
                role,
                event,
                speakable,
                now + REPLY_BINDING_TTL_S,
            )
        return reply_id

    def transcribe(
        self, role: int, event: str, audio: bytes, content_type: str
    ) -> dict[str, object]:
        if (not identity.current.get() and role not in (0, 1, 2)) or not re.fullmatch(r"[a-zA-Z0-9-]{1,80}", event or ""):
            raise VoiceError(422, "INVALID_REQUEST", retryable=False)
        role = identity.voice_owner(role)
        if self._asr is None:
            raise VoiceError(503, "PROVIDER_UNAVAILABLE", retryable=False)

        detected_mime, _ = validate_audio_upload(audio, content_type)
        digest = hashlib.sha256(audio).hexdigest()
        now = self._clock()
        key = (role, event)

        with self._lock:
            self._prune(now)
            cached = self._transcribe_cache.get(key)
            if cached is not None:
                cached_digest, cached_payload, _ = cached
                if cached_digest != digest:
                    raise VoiceError(409, "EVENT_CONFLICT", retryable=False)
                return dict(cached_payload)
            if role in self._asr_inflight:
                raise VoiceError(429, "ROLE_BUSY", retryable=True)
            self._asr_inflight.add(role)

        try:
            res = self._asr.transcribe(audio, detected_mime, locale="zh-CN")
        finally:
            with self._lock:
                self._asr_inflight.discard(role)

        raw_text = (res.text or "").strip()
        verdict = voice_guard.classify_voice_transcript(raw_text)
        if verdict["kind"] == "empty":
            raise VoiceError(422, "NO_SPEECH", retryable=True)

        low_conf = res.confidence is not None and res.confidence < 0.65
        needs_review = verdict["kind"] == "confirm_required" or low_conf
        reason = ""
        if verdict["kind"] == "confirm_required":
            reason = verdict.get("category", "需要文字核对")
        elif low_conf:
            reason = "识别置信度较低，请先核对"

        payload: dict[str, object] = {
            "event": event,
            "text": verdict["text"],
            "kind": verdict["kind"],
            "review": needs_review,
            "reason": reason,
            "category": verdict.get("category", ""),
            "impact": verdict.get("impact", ""),
            "suggestedAction": verdict.get("suggestedAction", ""),
            "confidence": res.confidence,
            "durationMs": res.duration_ms,
        }
        with self._lock:
            self._transcribe_cache[key] = (
                digest,
                payload,
                self._clock() + TRANSCRIBE_CACHE_TTL_S,
            )
        return dict(payload)

    def speak(
        self, role: int, event: str, reply_id: str, voice: str = ""
    ) -> tuple[bytes, str]:
        if (
            (not identity.current.get() and role not in (0, 1, 2))
            or not re.fullmatch(r"[a-zA-Z0-9-]{1,80}", event or "")
            or not reply_id
        ):
            raise VoiceError(422, "INVALID_REQUEST", retryable=False)
        role = identity.voice_owner(role)
        if self._tts is None:
            raise VoiceError(503, "PROVIDER_UNAVAILABLE", retryable=False)

        valid_voice_ids = {v["id"] for v in self._voices}
        chosen_voice = voice if voice in valid_voice_ids else self._default_voice
        now = self._clock()

        with self._lock:
            self._prune(now)
            binding = self._reply_bindings.get(reply_id)
            if binding is None:
                raise VoiceError(404, "REPLY_EXPIRED", retryable=False)
            bound_role, bound_event, speakable, _ = binding
            if bound_role != role or bound_event != event:
                raise VoiceError(403, "FORBIDDEN_REPLY", retryable=False)
            cached_audio = self._speak_cache.get((reply_id, chosen_voice))
            if cached_audio is not None:
                return cached_audio[0], cached_audio[1]
            if role in self._tts_inflight:
                raise VoiceError(429, "ROLE_BUSY", retryable=True)
            self._tts_inflight.add(role)

        try:
            res = self._tts.synthesize(speakable, voice=chosen_voice)
        finally:
            with self._lock:
                self._tts_inflight.discard(role)

        if not res.audio:
            raise VoiceError(503, "TTS_EMPTY_AUDIO", retryable=True)
        with self._lock:
            self._speak_cache[(reply_id, chosen_voice)] = (
                res.audio,
                res.mime,
                self._clock() + REPLY_BINDING_TTL_S,
            )
        return res.audio, res.mime


def _read_local_key(root: Path, filename: str, env_name: str, env: dict[str, str]) -> str:
    direct = env.get(env_name, "").strip()
    if direct:
        return direct
    candidate = root / ".local" / filename
    if candidate.is_file():
        return candidate.read_text("utf-8-sig").strip()
    return ""


def from_env(root: Path, env: dict[str, str] | None = None) -> VoiceService:
    """Build VoiceService from environment/local opt-in marker & keyfiles. Never fakes ASR/TTS."""
    cfg = os.environ if env is None else env
    voice_marker = (root / ".local" / "voice.enabled").is_file()
    raw_enabled = cfg.get("NHB_VOICE_ENABLED", "").strip().lower()
    if raw_enabled:
        enabled = raw_enabled in ("1", "true", "yes")
    else:
        enabled = voice_marker
    asr_provider = cfg.get(
        "NHB_ASR_PROVIDER", "dashscope" if voice_marker else ""
    ).strip().lower()
    tts_provider = cfg.get(
        "NHB_TTS_PROVIDER", "dashscope" if voice_marker else ""
    ).strip().lower()

    asr: ASRAdapter | None = None
    tts: TTSAdapter | None = None

    if enabled:
        ds_key = _read_local_key(root, "dashscope.key", "DASHSCOPE_API_KEY", cfg)
        volc_key = _read_local_key(root, "volc_speech.key", "VOLC_SPEECH_API_KEY", cfg)
        if asr_provider == "dashscope" and ds_key:
            asr = DashScopeASRAdapter(
                ds_key, model=cfg.get("NHB_ASR_MODEL", "qwen3-asr-flash")
            )
        elif asr_provider == "doubao" and volc_key:
            asr = DoubaoASRAdapter(
                volc_key, resource_id=cfg.get("NHB_ASR_MODEL", "volc.bigasr.auc_turbo")
            )

        if tts_provider == "dashscope" and ds_key:
            req_voice = cfg.get("NHB_TTS_VOICE", "").strip()
            req_model = cfg.get("NHB_TTS_MODEL", "").strip()
            if not req_model:
                req_model = (
                    "cosyvoice-v2"
                    if req_voice in LEGACY_COSYVOICE_IDS
                    else "qwen3-tts-flash"
                )
            default_voice = req_voice or (
                LEGACY_COSYVOICE_VOICES[0]["id"]
                if not req_model.startswith("qwen")
                else CURATED_VOICES[0]["id"]
            )
            tts = DashScopeTTSAdapter(
                ds_key,
                model=req_model,
                default_voice=default_voice,
            )

    return VoiceService(asr=asr, tts=tts, clip_dir=root / ".local" / "tuantuan-clips")
