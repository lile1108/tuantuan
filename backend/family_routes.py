"""Same-origin POST HTTP routes for B2 (co-creation), B3 (room/feed/sound photos/feedback),
C1 (time/situation pockets), C2 (family challenges & cross-era composites), and authorized media fetch.

All routes run under ``mobile.py``'s ``X-NHB: 1`` + same-origin + ``Cache-Control: no-store`` middleware.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from . import family_media as fm
from . import identity
from . import memory_care as mc
from .app import transaction

HAT_PROVENANCE_PATTERNS = re.compile(
    r"(帽子|小帽|头上的帽).{0,8}(谁画|哪来|来历|谁做|作者|一起画|合画)"
    r"|(谁画|谁做|一起画|合画).{0,8}(帽子|小帽|头上的帽)"
)


class RoleOnly(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor


class MediaFetchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    asset_id: str = Field(min_length=1, max_length=80)


class CreationCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    name: str = Field(min_length=1, max_length=60)
    strokes: list[dict[str, Any]]
    show_attribution: bool = True


class CreationShareRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    creation_id: str = Field(min_length=1, max_length=80)
    target_role: identity.Target | None = None
    target_id: int | None = Field(default=None, ge=1)
    allow_remix: bool = False
    allow_attribution: bool = True
    version_id: str | None = Field(default=None, max_length=80)
    expires: float | None = None


class CreationCollaborateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    creation_id: str = Field(min_length=1, max_length=80)
    parent_version_id: str = Field(min_length=1, max_length=80)
    name: str = Field(default="", max_length=60)
    strokes: list[dict[str, Any]] | None = None
    show_attribution: bool = True
    decline: bool = False


class CreationRevokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    creation_id: str = Field(min_length=1, max_length=80)
    target_role: identity.Target | None = None
    target_id: int | None = Field(default=None, ge=1)
    purpose: str | None = Field(default=None, max_length=20)


class CreationDeleteVersionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    version_id: str = Field(min_length=1, max_length=80)


class FeedRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    food_name: str = Field(default="小奶黄酥", min_length=1, max_length=40)
    note: str = Field(default="", max_length=120)


class EquipRoomItemRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    slot: str = Field(min_length=1, max_length=20)
    item_type: str = Field(min_length=1, max_length=40)
    ref_id: str = Field(min_length=1, max_length=80)
    title: str = Field(default="", max_length=80)


class UnequipRoomItemRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    slot: str = Field(min_length=1, max_length=20)
    item_id: int | None = Field(default=None, ge=1)
    ref_id: str | None = Field(default=None, max_length=80)


class SkillUsageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    grant_version: int = Field(ge=1)


class FeedbackAckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    event_id: int = Field(ge=1)


class SoundPhotoShareRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    sound_photo_id: str = Field(min_length=1, max_length=80)
    target_role: identity.Target | None = None
    target_id: int | None = Field(default=None, ge=1)
    expires: float | None = None


class SoundPhotoRevokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    sound_photo_id: str = Field(min_length=1, max_length=80)
    target_role: identity.Target | None = None
    target_id: int | None = Field(default=None, ge=1)


class SoundPhotoPlayRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    sound_photo_id: str = Field(min_length=1, max_length=80)
    guess: str | None = Field(default=None, max_length=80)
    reveal: bool = False


class PocketOpenRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    pocket_id: str = Field(min_length=1, max_length=80)
    trigger_situation: str | None = Field(default=None, max_length=40)


class PocketActionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    pocket_id: str = Field(min_length=1, max_length=80)
    action: str = Field(default="hide", max_length=20)


class ChallengeCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    prompt: str = Field(min_length=1, max_length=160)


class ChallengeDetailRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    challenge_id: str = Field(min_length=1, max_length=80)


class ChallengeAnswerRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    challenge_id: str = Field(min_length=1, max_length=80)
    guess_text: str = Field(default="", max_length=240)
    answer_text: str = Field(min_length=1, max_length=240)
    consent_reveal: bool = False


class ChallengePhotoGrantRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    photo_id: str = Field(min_length=1, max_length=80)
    target_role: identity.Target | None = None
    target_id: int | None = Field(default=None, ge=1)
    allow_reference: bool = False
    allow_composite: bool = False
    expires: float | None = None


class ChallengePhotoRevokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    photo_id: str = Field(min_length=1, max_length=80)


class CompositeConsentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    composite_id: str = Field(min_length=1, max_length=80)
    consent: bool = True
    family_scope_consent: bool | None = None


class CompositeRevokeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    composite_id: str = Field(min_length=1, max_length=80)


class GlossaryAddRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    term: str = Field(min_length=1, max_length=40)
    meaning: str = Field(min_length=1, max_length=160)
    confirmed: bool = False


class GlossaryUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    term_id: int = Field(ge=1)
    term: str | None = Field(default=None, max_length=40)
    meaning: str | None = Field(default=None, max_length=160)


class GlossaryStatusRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    term_id: int = Field(ge=1)
    status: str = Field(min_length=1, max_length=20)


class HelpOptinRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    topics: list[str] = Field(default_factory=list)
    allow_match: bool = False


class HelpOfferCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    recipient_role: identity.Target | None = None
    recipient_id: int | None = Field(default=None, ge=1)
    topic: str = Field(min_length=1, max_length=60)
    purpose: str = Field(min_length=1, max_length=120)
    wording: str = Field(min_length=1, max_length=240)
    confirmed: bool = False


class HelpOfferRespondRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    offer_id: str = Field(min_length=1, max_length=80)
    decision: str = Field(min_length=1, max_length=20)


class CarePreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    topic: str = Field(min_length=1, max_length=80)
    wording: str = Field(min_length=1, max_length=240)
    due_at: float
    channel: str = Field(default="in_app", max_length=32)


class CareActionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    care_id: str = Field(min_length=1, max_length=80)


class QuietModeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    enabled: bool
    quiet_start: int = Field(default=21, ge=0, le=23)
    quiet_end: int = Field(default=8, ge=0, le=23)


def _mc_err_response(err: Exception) -> JSONResponse:
    if isinstance(err, PermissionError):
        return JSONResponse({"code": str(err) or "forbidden", "message": str(err)}, status_code=403)
    msg = str(err) or "invalid_request"
    if msg.endswith("_not_found"):
        return JSONResponse({"code": msg, "message": msg}, status_code=404)
    return JSONResponse({"code": msg, "message": msg}, status_code=422)


def _err_response(err: fm.FamilyMediaError) -> JSONResponse:
    return JSONResponse(
        {"code": err.code, "message": str(err)},
        status_code=err.status_code,
    )


def _member_row(db, members: list[dict[str, Any]], role_idx: int) -> dict[str, Any]:
    if not isinstance(role_idx, int) or isinstance(role_idx, bool) or not (0 <= role_idx < len(members)):
        raise fm.ValidationError("invalid role index")
    spec = members[role_idx]
    row = db.execute(
        "SELECT * FROM members WHERE account=? AND peer=?",
        (spec["account_ref"], spec["peer_ref"]),
    ).fetchone()
    if not row:
        raise fm.NotFoundError("member not found")
    return dict(row)


def _resolve_target_id(
    db,
    members: list[dict[str, Any]],
    target_role: int | None,
    target_id: int | None,
) -> int:
    if target_id is not None and (type(target_id) is not int or target_id < 1):
        raise fm.ValidationError("invalid target id")
    if target_role is not None:
        resolved = int(_member_row(db, members, target_role)["id"])
        if target_id is not None and target_id != resolved:
            raise fm.ValidationError("target role and id disagree")
        return resolved
    if target_id is not None:
        return target_id
    raise fm.ValidationError("target_role or target_id is required")


def _family_roster(db, members: list[dict[str, Any]], family: str) -> list[dict[str, Any]]:
    roster: list[dict[str, Any]] = []
    for idx, spec in enumerate(members):
        row = db.execute(
            "SELECT id, name, role FROM members WHERE family=? AND account=? AND peer=?",
            (family, spec["account_ref"], spec["peer_ref"]),
        ).fetchone()
        if row:
            roster.append({"role": idx, "id": row["id"], "name": row["name"], "kind": row["role"]})
    return roster


def _enrich_creations(db, member: dict[str, Any], items: list[dict[str, Any]], now: float) -> list[dict[str, Any]]:
    """Attach server-verified ``can_remix`` and owner ``shared_with`` metadata to visible creation versions."""
    uid = member["id"]
    family = member["family"]
    name_rows = db.execute("SELECT id, name FROM members WHERE family=?", (family,)).fetchall()
    names = {r["id"]: r["name"] for r in name_rows}

    enriched: list[dict[str, Any]] = []
    for item in items:
        cid = item["creation_id"]
        vid = item["version_id"]
        can_remix = False
        if not item["is_owner"]:
            row = db.execute(
                """SELECT 1 FROM media_grants
                   WHERE ((resource_type='creation' AND resource_id=?)
                       OR (resource_type='creation_version' AND resource_id=?))
                     AND target=? AND purpose='remix'
                     AND revoked_at IS NULL AND (expires IS NULL OR expires>?)
                   LIMIT 1""",
                (cid, vid, uid, now),
            ).fetchone()
            can_remix = row is not None

        shared_with: list[dict[str, Any]] = []
        if item["is_owner"]:
            g_rows = db.execute(
                """SELECT target, purpose, allow_attribution
                   FROM media_grants
                   WHERE ((resource_type='creation' AND resource_id=?)
                       OR (resource_type='creation_version' AND resource_id=?))
                     AND owner=? AND revoked_at IS NULL AND (expires IS NULL OR expires>?)
                   ORDER BY id ASC""",
                (cid, vid, uid, now),
            ).fetchall()
            by_target: dict[int, dict[str, Any]] = {}
            for g in g_rows:
                tid = g["target"]
                entry = by_target.setdefault(
                    tid,
                    {
                        "target_id": tid,
                        "target_name": names.get(tid, ""),
                        "can_view": False,
                        "can_remix": False,
                        "allow_attribution": bool(g["allow_attribution"]),
                    },
                )
                if g["purpose"] == "view":
                    entry["can_view"] = True
                    entry["allow_attribution"] = bool(g["allow_attribution"])
                elif g["purpose"] == "remix":
                    entry["can_remix"] = True
            shared_with = list(by_target.values())

        enriched.append({**item, "can_remix": can_remix, "shared_with": shared_with})
    return enriched


async def _parse_meta_and_binary(
    request: Request,
    *,
    max_bytes: int,
    binary_field: str = "binary_b64",
) -> tuple[int, dict[str, Any], bytes | None, str]:
    """Read either JSON (with optional base64 payload) or raw binary stream + X-NHB-Role/X-NHB-Meta."""
    ctype = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if ctype == "application/json":
        try:
            body = await request.json()
        except Exception as exc:
            raise fm.ValidationError("invalid JSON body") from exc
        if not isinstance(body, dict):
            raise fm.ValidationError("JSON body must be an object")
        role_val = body.get("role")
        if not isinstance(role_val, int) or isinstance(role_val, bool):
            raise fm.ValidationError("role must be an integer 0..2")
        raw_bytes: bytes | None = None
        claimed_mime = str(body.get("mime") or "")
        b64 = body.get(binary_field)
        if b64 is not None and b64 != "":
            if not isinstance(b64, str):
                raise fm.ValidationError(f"{binary_field} must be a base64 string")
            try:
                raw_bytes = base64.b64decode(b64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise fm.ValidationError("invalid base64 media payload") from exc
            if len(raw_bytes) > max_bytes:
                raise fm.FamilyMediaError("media payload exceeds limit", status_code=413, code="too_large")
        return identity.actor(role_val), body, raw_bytes, claimed_mime

    raw_role = (request.headers.get("x-nhb-role") or "").strip()
    try:
        role_val = int(raw_role)
    except ValueError as exc:
        raise fm.ValidationError("X-NHB-Role header must be 0..2") from exc
    meta_hdr = (request.headers.get("x-nhb-meta") or "").strip()
    meta: dict[str, Any] = {}
    if meta_hdr:
        try:
            pad = "=" * (-len(meta_hdr) % 4)
            decoded = base64.urlsafe_b64decode(meta_hdr + pad).decode("utf-8")
            parsed = json.loads(decoded)
            if not isinstance(parsed, dict):
                raise TypeError("meta must be object")
            meta = parsed
        except Exception as exc:
            raise fm.ValidationError("invalid X-NHB-Meta header") from exc

    buf = bytearray()
    async for chunk in request.stream():
        buf.extend(chunk)
        if len(buf) > max_bytes:
            raise fm.FamilyMediaError("media payload exceeds limit", status_code=413, code="too_large")
    raw_bytes = bytes(buf) if buf else None
    return identity.actor(role_val), meta, raw_bytes, request.headers.get("content-type", "")


def answer_hat_provenance_if_asked(db, member: dict[str, Any], text: str, now: float) -> str | None:
    """Answer '帽子是谁画的' strictly from server-authorized provenance (never unverified text)."""
    if not HAT_PROVENANCE_PATTERNS.search(text or ""):
        return None
    prov = fm.get_hat_provenance_for_model(db, member, now=now)
    if not prov:
        return "我现在还没戴全家共享的帽子呢。你可以去「成长」页画一顶或戴上家人合画的小帽子。"
    hat_name = prov["hat_name"]
    authors = prov.get("visible_authors") or []
    if prov.get("is_co_created"):
        if authors:
            joined = "和".join(authors)
            return f"这顶「{hat_name}」是{joined}一起合画的，我还把每一层都好好留着呢。"
        return f"这顶「{hat_name}」是家人一起合画的作品，按作者选择不显示署名。"
    if authors:
        return f"这顶「{hat_name}」是{authors[0]}画给我的小帽子呀。"
    return f"这顶「{hat_name}」是家人送我的小帽子，作者选择不显示署名。"


def register_family_routes(
    app: FastAPI,
    path: Path | str,
    media_dir: Path | str,
    members: list[dict[str, Any]],
    *,
    clock: Callable[[], float] = time.time,
) -> None:
    """Register all B2, B3, C1, C2 and authorized media routes on ``app``."""

    @app.post("/api/media/fetch")
    async def media_fetch(body: MediaFetchRequest):
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.authorize_media_read(db, media_dir, member, body.asset_id, now=clock())
        except fm.FamilyMediaError as err:
            return _err_response(err)
        return Response(
            content=res["data"],
            media_type=res["mime"],
            headers={
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        )

    # ---------------- B2: Co-Creation ----------------

    @app.post("/api/creations/list")
    async def creations_list(body: RoleOnly):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                items = fm.list_visible_creations(db, member, now=now)
                enriched = _enrich_creations(db, member, items, now)
                room = fm.list_room_items(db, member, now=now)
                roster = _family_roster(db, members, member["family"])
                return {
                    "creations": enriched,
                    "equipped_hat": room.get("equipped_hat"),
                    "roster": roster,
                    "self_id": member["id"],
                }
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/creations/create")
    async def creations_create(body: CreationCreateRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                created = fm.create_hat_creation(
                    db,
                    media_dir,
                    member,
                    body.name,
                    body.strokes,
                    show_attribution=body.show_attribution,
                    now=now,
                )
                return {"creation": created}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/creations/share")
    async def creations_share(body: CreationShareRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                tid = _resolve_target_id(db, members, body.target_role, body.target_id)
                grant = fm.share_creation(
                    db,
                    member,
                    body.creation_id,
                    tid,
                    allow_remix=body.allow_remix,
                    allow_attribution=body.allow_attribution,
                    version_id=body.version_id,
                    expires=body.expires,
                    now=now,
                )
                return {"grant": grant}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/creations/collaborate")
    async def creations_collaborate(body: CreationCollaborateRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.collaborate_creation(
                    db,
                    media_dir,
                    member,
                    body.creation_id,
                    body.parent_version_id,
                    strokes=body.strokes,
                    name=body.name,
                    show_attribution=body.show_attribution,
                    decline=body.decline,
                    now=now,
                )
                return {"result": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/creations/revoke")
    async def creations_revoke(body: CreationRevokeRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                tid = None
                if body.target_id is not None or body.target_role is not None:
                    tid = _resolve_target_id(db, members, body.target_role, body.target_id)
                res = fm.revoke_creation_grant(
                    db,
                    media_dir,
                    member,
                    body.creation_id,
                    target_id=tid,
                    purpose=body.purpose,
                    now=now,
                )
                return {"revoked": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/creations/delete-version")
    async def creations_delete_version(body: CreationDeleteVersionRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.delete_creation_version(db, media_dir, member, body.version_id, now=now)
                return {"deleted": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/creations/provenance")
    async def creations_provenance(body: RoleOnly):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                prov = fm.get_hat_provenance_for_model(db, member, now=now)
                return {"provenance": prov}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    # ---------------- B3: Room, Feeding, Sound Photos & Feedback ----------------

    @app.post("/api/room/state")
    async def room_state(body: RoleOnly):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                room = fm.list_room_items(db, member, now=now)
                sound_photos = fm.list_sound_photos(db, member, now=now)
                feedback = fm.list_usage_feedback(db, member, now=now)
                roster = _family_roster(db, members, member["family"])
                return {
                    "room": room,
                    "sound_photos": sound_photos,
                    "feedback": feedback,
                    "roster": roster,
                    "self_id": member["id"],
                }
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/room/feed")
    async def room_feed(body: FeedRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.feed_bun(db, member, food_name=body.food_name, note=body.note, now=now)
                return {"feed": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/room/equip")
    async def room_equip(body: EquipRoomItemRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                item = fm.equip_room_item(
                    db,
                    member,
                    body.slot,
                    body.item_type,
                    body.ref_id,
                    title=body.title,
                    now=now,
                )
                return {"item": item}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/room/unequip")
    async def room_unequip(body: UnequipRoomItemRequest):
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.unequip_room_item(
                    db,
                    member,
                    body.slot,
                    item_id=body.item_id,
                    ref_id=body.ref_id,
                )
                return {"unequipped": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/room/skill-use")
    async def room_skill_use(body: SkillUsageRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.record_skill_usage(db, member, body.grant_version, now=now)
                return {"usage": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/room/feedback-ack")
    async def room_feedback_ack(body: FeedbackAckRequest):
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.acknowledge_usage_feedback(db, member, body.event_id)
                return {"ack": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/sound-photos/create")
    async def sound_photo_create(request: Request):
        now = clock()
        try:
            role_idx, meta, audio_bytes, claimed_mime = await _parse_meta_and_binary(
                request, max_bytes=fm.MAX_AUDIO_BYTES, binary_field="audio_b64"
            )
            if not audio_bytes:
                raise fm.ValidationError("audio bytes are required for sound photo")
            with transaction(path) as db:
                member = _member_row(db, members, role_idx)
                sp = fm.create_sound_photo(
                    db,
                    media_dir,
                    member,
                    str(meta.get("title") or ""),
                    str(meta.get("clue") or ""),
                    str(meta.get("answer") or ""),
                    str(meta.get("story") or ""),
                    audio_bytes,
                    claimed_mime=claimed_mime,
                    duration_ms=meta.get("duration_ms"),
                    now=now,
                )
                share_roles = meta.get("share_roles")
                if isinstance(share_roles, list):
                    for tr in share_roles:
                        if isinstance(tr, int) and not isinstance(tr, bool) and 0 <= tr < len(members):
                            t_row = _member_row(db, members, tr)
                            if t_row["id"] != member["id"]:
                                fm.share_sound_photo(db, member, sp["id"], t_row["id"], now=now)
                return {"sound_photo": sp}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/sound-photos/share")
    async def sound_photo_share(body: SoundPhotoShareRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                tid = _resolve_target_id(db, members, body.target_role, body.target_id)
                res = fm.share_sound_photo(
                    db, member, body.sound_photo_id, tid, expires=body.expires, now=now
                )
                return {"grant": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/sound-photos/revoke")
    async def sound_photo_revoke(body: SoundPhotoRevokeRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                tid = None
                if body.target_id is not None or body.target_role is not None:
                    tid = _resolve_target_id(db, members, body.target_role, body.target_id)
                res = fm.revoke_sound_photo(
                    db, media_dir, member, body.sound_photo_id, target_id=tid, now=now
                )
                return {"revoked": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/sound-photos/play")
    async def sound_photo_play(body: SoundPhotoPlayRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.play_sound_photo(
                    db,
                    media_dir,
                    member,
                    body.sound_photo_id,
                    guess=body.guess,
                    reveal=body.reveal,
                    now=now,
                )
                return {"play": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    # ---------------- C1: Time & Situation Pockets ----------------

    @app.post("/api/pockets/list")
    async def pockets_list(body: RoleOnly):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                pockets = fm.list_pockets(db, member, now=now)
                roster = _family_roster(db, members, member["family"])
                return {
                    **pockets,
                    "roster": roster,
                    "self_id": member["id"],
                    "server_now": now,
                }
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/pockets/create")
    async def pockets_create(request: Request):
        now = clock()
        try:
            role_idx, meta, audio_bytes, claimed_mime = await _parse_meta_and_binary(
                request, max_bytes=fm.MAX_AUDIO_BYTES, binary_field="audio_b64"
            )
            with transaction(path) as db:
                member = _member_row(db, members, role_idx)
                tid = _resolve_target_id(
                    db, members, meta.get("recipient_role"), meta.get("recipient_id")
                )
                pocket = fm.create_pocket(
                    db,
                    media_dir,
                    member,
                    tid,
                    str(meta.get("title") or ""),
                    text_body=str(meta.get("text_body") or ""),
                    audio_bytes=audio_bytes,
                    claimed_mime=claimed_mime if audio_bytes else None,
                    duration_ms=meta.get("duration_ms"),
                    open_mode=str(meta.get("open_mode") or "time"),
                    unlock_at=meta.get("unlock_at"),
                    sender_tz=str(meta.get("sender_tz") or "Asia/Shanghai"),
                    situation_key=meta.get("situation_key"),
                    now=now,
                )
                return {"pocket": pocket}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/pockets/open")
    async def pockets_open(body: PocketOpenRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                pocket = fm.open_pocket(
                    db,
                    media_dir,
                    member,
                    body.pocket_id,
                    trigger_situation=body.trigger_situation,
                    now=now,
                )
                return {"pocket": pocket}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/pockets/played")
    async def pockets_played(body: PocketActionRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.mark_pocket_played(db, member, body.pocket_id, now=now)
                return {"pocket": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/pockets/reply")
    async def pockets_reply(request: Request):
        now = clock()
        try:
            role_idx, meta, audio_bytes, claimed_mime = await _parse_meta_and_binary(
                request, max_bytes=fm.MAX_AUDIO_BYTES, binary_field="audio_b64"
            )
            with transaction(path) as db:
                member = _member_row(db, members, role_idx)
                res = fm.reply_to_pocket(
                    db,
                    media_dir,
                    member,
                    str(meta.get("pocket_id") or ""),
                    str(meta.get("title") or "后来怎么样了"),
                    text_body=str(meta.get("text_body") or ""),
                    audio_bytes=audio_bytes,
                    claimed_mime=claimed_mime if audio_bytes else None,
                    duration_ms=meta.get("duration_ms"),
                    sender_tz=str(meta.get("sender_tz") or "Asia/Shanghai"),
                    now=now,
                )
                return {"pocket": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/pockets/revoke")
    async def pockets_revoke(body: PocketActionRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.revoke_pocket(db, media_dir, member, body.pocket_id, now=now)
                return {"revoked": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/pockets/decline")
    async def pockets_decline(body: PocketActionRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.decline_or_hide_pocket(
                    db, member, body.pocket_id, action=body.action, now=now
                )
                return {"pocket": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    # ---------------- C2: Family Challenges & Cross-Era Composites ----------------

    @app.post("/api/challenges/list")
    async def challenges_list(body: RoleOnly):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                challenges = fm.list_challenges(db, member, now=now)
                composites = fm.list_visible_composites(db, member, now=now)
                roster = _family_roster(db, members, member["family"])
                return {
                    "challenges": challenges,
                    "composites": composites,
                    "roster": roster,
                    "self_id": member["id"],
                }
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/create")
    async def challenges_create(body: ChallengeCreateRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                ch = fm.create_challenge(db, member, body.prompt, now=now)
                return {"challenge": ch}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/detail")
    async def challenges_detail(body: ChallengeDetailRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                detail = fm.get_challenge_detail(db, member, body.challenge_id, now=now)
                roster = _family_roster(db, members, member["family"])
                return {"detail": detail, "roster": roster, "self_id": member["id"]}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/answer")
    async def challenges_answer(body: ChallengeAnswerRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                ans = fm.submit_challenge_answer(
                    db,
                    member,
                    body.challenge_id,
                    body.guess_text,
                    body.answer_text,
                    consent_reveal=body.consent_reveal,
                    now=now,
                )
                return {"answer": ans}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/photo")
    async def challenges_photo_upload(request: Request):
        now = clock()
        try:
            role_idx, meta, image_bytes, claimed_mime = await _parse_meta_and_binary(
                request, max_bytes=fm.MAX_IMAGE_BYTES, binary_field="image_b64"
            )
            if not image_bytes:
                raise fm.ValidationError("image bytes are required")
            with transaction(path) as db:
                member = _member_row(db, members, role_idx)
                ref_targets: list[int] = []
                raw_roles = meta.get("reference_roles")
                if isinstance(raw_roles, list):
                    for tr in raw_roles:
                        if isinstance(tr, int) and not isinstance(tr, bool) and 0 <= tr < len(members):
                            t_row = _member_row(db, members, tr)
                            if t_row["id"] != member["id"]:
                                ref_targets.append(t_row["id"])
                raw_ids = meta.get("reference_targets")
                if isinstance(raw_ids, list):
                    ref_targets.extend(int(x) for x in raw_ids if isinstance(x, int) and not isinstance(x, bool))
                photo = fm.upload_challenge_photo(
                    db,
                    media_dir,
                    member,
                    str(meta.get("challenge_id") or ""),
                    image_bytes,
                    str(meta.get("age_label") or ""),
                    str(meta.get("story") or ""),
                    claimed_mime=claimed_mime,
                    allow_reference=bool(meta.get("allow_reference", False)),
                    allow_composite=bool(meta.get("allow_composite", False)),
                    reference_targets=ref_targets or None,
                    now=now,
                )
                return {"photo": photo}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/photo-grant")
    async def challenges_photo_grant(body: ChallengePhotoGrantRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                tid = _resolve_target_id(db, members, body.target_role, body.target_id)
                res = fm.grant_challenge_photo_access(
                    db,
                    member,
                    body.photo_id,
                    tid,
                    allow_reference=body.allow_reference,
                    allow_composite=body.allow_composite,
                    expires=body.expires,
                    now=now,
                )
                return {"grant": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/photo-revoke")
    async def challenges_photo_revoke(body: ChallengePhotoRevokeRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.revoke_challenge_photo(db, media_dir, member, body.photo_id, now=now)
                return {"revoked": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/composite")
    async def challenges_composite_create(request: Request):
        now = clock()
        try:
            role_idx, meta, image_bytes, claimed_mime = await _parse_meta_and_binary(
                request, max_bytes=fm.MAX_IMAGE_BYTES, binary_field="image_b64"
            )
            with transaction(path) as db:
                member = _member_row(db, members, role_idx)
                comp = fm.create_or_update_composite(
                    db,
                    media_dir,
                    member,
                    str(meta.get("challenge_id") or ""),
                    str(meta.get("left_photo_id") or ""),
                    str(meta.get("right_photo_id") or ""),
                    composite_image_bytes=image_bytes,
                    claimed_mime=claimed_mime if image_bytes else None,
                    now=now,
                )
                return {"composite": comp}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/composite-consent")
    async def challenges_composite_consent(body: CompositeConsentRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                comp = fm.consent_composite(
                    db,
                    member,
                    body.composite_id,
                    consent=body.consent,
                    family_scope_consent=body.family_scope_consent,
                    now=now,
                )
                return {"composite": comp}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/composite-revoke")
    async def challenges_composite_revoke(body: CompositeRevokeRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                res = fm.revoke_composite(db, media_dir, member, body.composite_id, now=now)
                return {"revoked": res}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    @app.post("/api/challenges/composites")
    async def challenges_composites_list(body: RoleOnly):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                comps = fm.list_visible_composites(db, member, now=now)
                return {"composites": comps}
        except fm.FamilyMediaError as err:
            return _err_response(err)

    # ---------------- C3 & D1: Glossary, Double-Consent Help, Care & Quiet Mode ----------------

    @app.post("/api/memory-care/state")
    async def memory_care_state(body: RoleOnly):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                glossary = mc.list_glossary(db, member, include_inactive=True)
                opt_row = db.execute(
                    "SELECT topic_tags, allow_match, updated_at FROM help_optins WHERE owner=?",
                    (member["id"],),
                ).fetchone()
                help_optin = (
                    {
                        "topics": json.loads(opt_row["topic_tags"]) if opt_row["topic_tags"] else [],
                        "allow_match": bool(opt_row["allow_match"]),
                        "updated_at": opt_row["updated_at"],
                    }
                    if opt_row
                    else {"topics": [], "allow_match": False, "updated_at": None}
                )
                match = mc.find_anonymous_matches(db, member, now=now)
                offers = mc.list_help_offers(db, member, now=now)
                mc.process_due_care(db, now=now, channel_sender=None)
                care_items = mc.list_care_items(db, member, now=now)
                quiet = mc.get_quiet_companion_state(db, member)
                roster = _family_roster(db, members, member["family"])
                return {
                    "glossary": glossary,
                    "help_optin": help_optin,
                    "anonymous_match": match,
                    "help_offers": offers,
                    "care_items": care_items,
                    "quiet_mode": quiet,
                    "roster": roster,
                    "self_id": member["id"],
                    "server_now": now,
                }
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/glossary/add")
    async def glossary_add(body: GlossaryAddRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                item = mc.add_glossary_term(
                    db, member, body.term, body.meaning, now=now, confirmed=body.confirmed
                )
                return {"term": item}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/glossary/update")
    async def glossary_update(body: GlossaryUpdateRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                item = mc.update_glossary_term(
                    db, member, body.term_id, term=body.term, meaning=body.meaning, now=now
                )
                return {"term": item}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/glossary/status")
    async def glossary_status(body: GlossaryStatusRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                item = mc.set_glossary_status(db, member, body.term_id, body.status, now=now)
                return {"term": item}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/help/optin")
    async def help_optin(body: HelpOptinRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                opt = mc.set_help_optin(db, member, body.topics, body.allow_match, now=now)
                match = mc.find_anonymous_matches(db, member, now=now)
                return {"optin": opt, "anonymous_match": match}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/help/offer")
    async def help_offer_create(body: HelpOfferCreateRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                tid = _resolve_target_id(db, members, body.recipient_role, body.recipient_id)
                offer = mc.create_help_offer(
                    db,
                    member,
                    tid,
                    body.topic,
                    body.purpose,
                    body.wording,
                    now=now,
                    confirmed=body.confirmed,
                )
                return {"offer": offer}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/help/respond")
    async def help_offer_respond(body: HelpOfferRespondRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                offer = mc.respond_help_offer(db, member, body.offer_id, body.decision, now=now)
                return {"offer": offer}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/care/preview")
    async def care_preview(body: CarePreviewRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                item = mc.create_care_preview(
                    db,
                    member,
                    body.topic,
                    body.wording,
                    body.due_at,
                    now=now,
                    channel=body.channel,
                )
                return {"care": item}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/care/confirm")
    async def care_confirm(body: CareActionRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                item = mc.confirm_care(db, member, body.care_id, now=now)
                return {"care": item}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/care/cancel")
    async def care_cancel(body: CareActionRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                item = mc.cancel_or_decline_care(db, member, body.care_id, now=now)
                return {"care": item}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/care/ack")
    async def care_ack(body: CareActionRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                item = mc.acknowledge_care_visible(db, member, body.care_id, now=now)
                return {"care": item}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    @app.post("/api/quiet/set")
    async def quiet_set(body: QuietModeRequest):
        now = clock()
        try:
            with transaction(path) as db:
                member = _member_row(db, members, body.role)
                state = mc.set_quiet_companion_mode(
                    db,
                    member,
                    body.enabled,
                    quiet_start=body.quiet_start,
                    quiet_end=body.quiet_end,
                    now=now,
                )
                return {"quiet_mode": state}
        except fm.FamilyMediaError as err:
            return _err_response(err)
        except (ValueError, PermissionError) as err:
            return _mc_err_response(err)

    # Keep explicit HTTPException import referenced if extended later
    _ = HTTPException
