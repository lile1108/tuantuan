"""App-only E0/E1 endpoints. Resolve ownership inside the same transaction as each write."""

import base64
import hashlib
import json
import re
import secrets
from datetime import UTC, date, datetime
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import Request
from fastapi.responses import JSONResponse
from pydantic import Field, ValidationError
from starlette.concurrency import run_in_threadpool

from . import family_media, identity, live_providers, search_links
from . import gift_planner as gp
from .app import transaction
from .family_routes import _member_row


class Problem(Exception):
    def __init__(
        self, code="FORBIDDEN", status=403, message="无权访问此内容。", **info
    ):
        self.status = status
        self.body = {
            "code": code,
            "message": message,
            "retryable": status == 503,
            **info,
        }


def invalid():
    return Problem("INVALID_REQUEST", 422, "请核对内容、对象和时间。")


def stale(revision=None):
    return Problem("STALE_REVISION", 409, "内容已改变，请刷新。", revision=revision)


class Role(gp.Fields):
    role: identity.Actor


class Write(Role):
    event: str = Field(pattern="^[A-Za-z0-9-]{1,80}$")
    expected_revision: int = Field(ge=0)


class Permission(gp.Fields):
    ranking: bool
    explain: bool = False
    external_search: bool = False
    share_image: bool = False


class Confirm(Write):
    key: str
    value: bool
    target_role: identity.Target
    confirmed: bool
    scope: Literal["gift", "one_gift"]
    expires_at: str
    allow: Permission
    topic: str | None = None
    source: int | None = None
    analysis_id: str | None = None


class Revoke(Write):
    wish_id: str


class Create(Write):
    recipient_role: identity.Target
    goal: str = Field(default="生日选礼", min_length=1, max_length=80)
    deadline: str
    timezone: str = "Asia/Shanghai"
    currency: Literal["CNY"] = "CNY"
    budget_fen: int = Field(gt=0, le=10000000)
    include_shipping: bool = True
    category: Literal["reading_lamp", "bottle", "custom"]
    keyword: str = Field(default="", max_length=60)
    required: gp.Needs = Field(default_factory=gp.Needs)
    preferred: gp.Preferences = Field(default_factory=gp.Preferences)


class Task(Write):
    task_id: str


class Revise(Task):
    budget_fen: int | None = Field(default=None, gt=0, le=10000000)
    keyword: str | None = Field(default=None, max_length=60)
    required: gp.Needs | None = None
    preferred: gp.Preferences | None = None
    refresh_preferences: bool = False
    instruction: str | None = Field(default=None, max_length=100)


class Open(Task):
    candidate_id: str


class Read(Role):
    task_id: str


class Trace(Read):
    cursor: str | None = None


class Analyze(Write):
    purpose: Literal["gift"]
    save: bool = False
    image_b64: str
    mime: Literal["image/png", "image/jpeg", "image/webp"]
    processing_confirmed: bool


class Compare(Write):
    asset_ids: list[str] = Field(min_length=2, max_length=2)
    same_object_confirmed: bool
    processing_confirmed: bool


class Observations(gp.Fields):
    observations: list[str] = Field(max_length=6)
    unknown: list[str] = Field(max_length=6)
    quality: Literal["usable", "unclear"]
    keys: list[str] = Field(default_factory=list, max_length=1)


SCHEMAS = {
    "agent/capabilities": Role,
    "vision/analyze": Analyze,
    "vision/compare": Compare,
    "wishes/list": Role,
    "wishes/confirm": Confirm,
    "wishes/revoke": Revoke,
    "gifts/create": Create,
    "gifts/status": Read,
    "gifts/list": Role,
    "gifts/plan": Task,
    "gifts/revise": Revise,
    "gifts/open": Open,
    "gifts/cancel": Task,
    "agent/trace": Trace,
}


def migrate(db):
    for sql in [
        """CREATE TABLE IF NOT EXISTS vision_checks(
          id TEXT PRIMARY KEY,owner INTEGER,family TEXT,expires REAL,
          revision INTEGER,used INTEGER,key TEXT,event TEXT,digest TEXT,UNIQUE(owner,event))""",
        """CREATE TABLE IF NOT EXISTS agent_events(
         owner INTEGER,event TEXT,digest TEXT,resource TEXT,revision INTEGER,PRIMARY KEY(owner,event))""",
        """CREATE TABLE IF NOT EXISTS gift_tasks(
         id TEXT PRIMARY KEY,family TEXT,creator INTEGER,recipient INTEGER,
         revision INTEGER,state TEXT,spec TEXT,results TEXT,deadline REAL,created REAL)""",
        """CREATE TABLE IF NOT EXISTS gift_deps(
         task TEXT,wish TEXT,PRIMARY KEY(task,wish))""",
        """CREATE TABLE IF NOT EXISTS gift_trace(
         task TEXT,revision INTEGER,step TEXT,at REAL)""",
        """CREATE TRIGGER IF NOT EXISTS gift_invalidate AFTER UPDATE OF state ON knowledge_items
          WHEN OLD.state='active' AND NEW.state<>'active' BEGIN
          UPDATE gift_tasks SET results='{}',state='replan_required',revision=revision+1
          WHERE id IN (SELECT task FROM gift_deps WHERE wish=NEW.id)
          AND state IN ('ready','no_match');
          DELETE FROM gift_deps WHERE wish=NEW.id;
          END""",
    ]:
        db.execute(sql)


def instant(value):
    try:
        dt = datetime.fromisoformat(value)
        if not dt.tzinfo:
            raise invalid()
        return dt.timestamp()
    except (ValueError, OverflowError) as exc:
        raise invalid() from exc


def iso(t):
    return datetime.fromtimestamp(t, UTC).isoformat()


def gift_limit(b):
    try:
        return datetime.combine(
            date.fromisoformat(b.deadline), datetime.max.time(), ZoneInfo(b.timezone)
        ).timestamp()
    except (ValueError, OverflowError, ZoneInfoNotFoundError) as exc:
        raise invalid() from exc


def get_task(db, me, tid):
    row = db.execute(
        "SELECT * FROM gift_tasks WHERE id=? AND creator=? AND family=?",
        (tid, me["id"], me["family"]),
    ).fetchone()
    if not row:
        raise Problem()
    return row


def task_view(task, mode):
    spec = json.loads(task["spec"])
    results = json.loads(task["results"])
    if mode == "unavailable" or results.pop("_mode", "fixture") != mode:
        results = {}
    view = {
        "task_id": task["id"],
        "revision": task["revision"],
        "state": task["state"],
        "mode": mode,
        "currency": "CNY",
        "budget_fen": spec["budget_fen"],
        "include_shipping": spec["include_shipping"],
        "required": {k: v for k, v in spec["required"].items() if v},
        "preferred": {k: v for k, v in spec["preferred"].items() if v},
        "category": spec["category"],
        "deadline": spec["deadline"],
        "missing": [],
        "candidates": [],
        "pending": [],
        **results,
    }
    if spec.get("keyword"):
        view["keyword"] = spec["keyword"]
    return view


def budget_from_words(text):
    if re.fullmatch("[1-9][0-9]{0,4}", text):
        return int(text) * 100
    digits = dict(zip("一二三四五六七八九", range(1, 10), strict=True))
    digits["两"] = 2
    if re.fullmatch("[一二两三四五六七八九]百", text):
        return digits[text[0]] * 10000
    raise invalid()


def wish_result(db, me, wid):
    row = db.execute(
        "SELECT * FROM knowledge_items WHERE owner=? AND family=? AND id=?",
        (me["id"], me["family"], wid),
    ).fetchone()
    if not row:
        raise Problem()
    return {"wish_id": wid, "revision": row["revision"], "state": row["state"]}


def scope_target(db, members, me, role):
    other = _member_row(db, members, role)
    if me["family"] != other["family"] or me["id"] == other["id"]:
        raise Problem()
    return other["id"]


def listing(db, me):
    wishes = []
    for row in db.execute(
        """SELECT * FROM knowledge_items WHERE owner=? AND family=? AND state='active'
        ORDER BY created DESC""",
        (me["id"], me["family"]),
    ):
        wishes.append(
            {
                "wish_id": row["id"],
                "key": row["key"],
                "label": gp.LABELS[row["key"]],
                "value": True,
                "revision": row["revision"],
                "state": "active",
                "scope": row["scope"],
                "target_role": row["target_role"],
                "source_kind": row["source_kind"],
                "expires_at": iso(row["expires"]),
                "allow": Permission(
                    ranking=True, explain=bool(row["explain"])
                ).model_dump(),
            }
        )
    sources = [
        dict(row)
        for row in db.execute(
            "SELECT topic,value,source FROM memories WHERE owner=? ORDER BY source DESC",
            (me["id"],),
        )
    ]
    return {
        "wishes": wishes,
        "sources": sources,
        "options": [{"key": k, "label": v} for k, v in gp.LABELS.items()],
    }


def confirm(db, members, me, b, now):
    target = scope_target(db, members, me, b.target_role)
    expiry = instant(b.expires_at)
    if not (
        b.confirmed
        and b.value
        and b.allow.ranking
        and b.key in gp.LABELS
        and expiry > now
    ):
        raise invalid()
    if b.allow.external_search or b.allow.share_image:
        raise invalid()
    task = None
    if b.scope == "one_gift":
        rows = db.execute(
            """SELECT id FROM gift_tasks WHERE creator=? AND recipient=? AND family=?
        AND state NOT IN ('cancelled','expired')""",
            (target, me["id"], me["family"]),
        ).fetchall()
        if len(rows) != 1:
            raise Problem("AMBIGUOUS_SCOPE", 409, "请改为明确期限或稍后重试。")
        task = rows[0]["id"]
    kind = "manual"
    if b.analysis_id is not None:
        if b.topic is not None or b.source is not None:
            raise invalid()
        if not db.execute(
            """SELECT 1 FROM vision_checks WHERE id=? AND owner=? AND family=?
         AND expires>? AND revision=? AND used=0 AND key=?""",
            (b.analysis_id, me["id"], me["family"], now, b.expected_revision, b.key),
        ).fetchone():
            raise stale()
        db.execute("UPDATE vision_checks SET used=1 WHERE id=?", (b.analysis_id,))
        kind = "vision"
    elif b.expected_revision != 0:
        raise stale()
    elif b.source is not None or b.topic is not None:
        if not db.execute(
            "SELECT 1 FROM memories WHERE owner=? AND topic=? AND source=?",
            (me["id"], b.topic, b.source),
        ).fetchone():
            raise stale()
        kind = "memory"
    wid = secrets.token_hex(16)
    old = db.execute(
        """SELECT id FROM knowledge_items WHERE family=? AND owner=? AND target=?
        AND key=? AND state='active'""",
        (me["family"], me["id"], target, b.key),
    ).fetchone()
    if old:
        db.execute(
            "UPDATE knowledge_items SET state='replaced', revision=revision+1 WHERE id=?",
            (old["id"],),
        )
        db.execute(
            "INSERT INTO knowledge_edges VALUES(?,?,'replaces')", (wid, old["id"])
        )
    db.execute(
        """INSERT INTO knowledge_items VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?)""",
        (
            wid,
            me["family"],
            me["id"],
            target,
            b.target_role,
            b.key,
            kind,
            b.topic,
            b.source,
            b.scope,
            task,
            int(b.allow.explain),
            expiry,
            b.expected_revision + 1,
            now,
        ),
    )
    return wish_result(db, me, wid)


def expire(db, now):
    db.execute("DELETE FROM vision_checks WHERE expires<=?", (now,))
    db.execute(
        """UPDATE gift_tasks SET state='expired',results='{}',revision=revision+1
        WHERE deadline<=? AND state NOT IN ('expired','cancelled')""",
        (now,),
    )
    db.execute(
        """UPDATE knowledge_items SET state='expired',revision=revision+1
        WHERE state='active' AND (expires<=? OR task IN
        (SELECT id FROM gift_tasks WHERE state IN ('cancelled','expired')))""",
        (now,),
    )


def run(db, me, members, route, b, now, catalog):
    def view(task, mode):
        data = task_view(task, mode)
        if task["creator"] == me["id"] and task["family"] == me["family"]:
            for index in range(len(members)):
                person = _member_row(db, members, index)
                if person["id"] == task["recipient"] and person["family"] == me["family"]:
                    data["recipient_role"] = index
                    break
        return data

    mode = catalog.mode if catalog else "unavailable"
    uid = me["id"]
    if route == "wishes/list":
        return listing(db, me)
    if route == "gifts/list":
        return {
            "tasks": [
                view(r, mode)
                for r in db.execute(
                    """SELECT * FROM gift_tasks
            WHERE family=? AND creator=? ORDER BY created DESC""",
                    (me["family"], uid),
                )
            ]
        }
    if isinstance(b, Write):
        digest = hashlib.sha256(
            (
                route
                + json.dumps(
                    b.model_dump(mode="json", exclude_unset=True), sort_keys=True
                )
            ).encode()
        ).hexdigest()
        prior = db.execute(
            "SELECT * FROM agent_events WHERE owner=? AND event=?", (uid, b.event)
        ).fetchone()
        if prior:
            if prior["digest"] != digest:
                raise Problem("EVENT_CONFLICT", 409, "这次请求已使用，请刷新。")
            rid = prior["resource"]
            result = (
                wish_result(db, me, rid)
                if route.startswith("wishes/")
                else view(get_task(db, me, rid), mode)
            )
            if result["revision"] != prior["revision"]:
                raise stale(result["revision"])
            return result
    if route == "wishes/confirm":
        result = confirm(db, members, me, b, now)
    elif route == "wishes/revoke":
        original = wish_result(db, me, b.wish_id)
        if original["revision"] != b.expected_revision or original["state"] != "active":
            raise stale(original["revision"])
        db.execute(
            "UPDATE knowledge_items SET state='revoked',revision=revision+1 WHERE id=?",
            (b.wish_id,),
        )
        result = wish_result(db, me, b.wish_id)
    elif route == "gifts/create":
        target = scope_target(db, members, me, b.recipient_role)
        limit = gift_limit(b)
        if b.expected_revision != 0 or limit <= now:
            raise invalid()
        tid = secrets.token_hex(16)
        spec = b.model_dump(
            exclude={"event", "role", "expected_revision", "goal", "recipient_role"}
        )
        if spec.get("keyword"):
            spec["keyword"] = search_links.sanitize_keyword(spec["keyword"], max_len=60)
        if not spec.get("keyword"):
            spec.pop("keyword", None)
        if b.category == "custom" and not spec.get("keyword"):
            raise Problem("INVALID_REQUEST", 422, "自定义礼物请填写通用商品关键词，例如：羊绒围巾、茶叶礼盒。")
        db.execute(
            "INSERT INTO gift_tasks VALUES(?,?,?,?,1,'draft',?,'{}',?,?)",
            (tid, me["family"], uid, target, json.dumps(spec), limit, now),
        )
        result = view(get_task(db, me, tid), mode)
    else:
        task = get_task(db, me, b.task_id)
        rev = task["revision"]
        if route == "gifts/status":
            return view(task, mode)
        if route == "agent/trace":
            return {
                "task_id": task["id"],
                "revision": rev,
                "cursor": None,
                "events": [
                    {"step": r[0], "status": "completed", "revision": r[1]}
                    for r in db.execute(
                        "SELECT step,revision FROM gift_trace WHERE task=? ORDER BY rowid",
                        (b.task_id,),
                    )
                ],
            }
        if b.expected_revision != rev or task["state"] in ("cancelled", "expired"):
            raise stale(rev)
        if route == "gifts/open":
            if mode in ("fixture", "live") and json.loads(task["spec"])["category"] != "custom":
                saved = json.loads(task["results"])
                if saved.get("_mode", "fixture") != mode:
                    raise stale(rev)
                old = next(
                    (
                        c
                        for c in saved.get("candidates", [])
                        if c["candidate_id"] == b.candidate_id
                    ),
                    None,
                )
                if old is None:
                    raise Problem()
                if mode == "live" and (
                    not old["open_enabled"]
                    or not re.fullmatch(r"[0-9]{5,20}", old["sku"])
                    or old["url"] != f"https://item.jd.com/{old['sku']}.html"
                ):
                    raise Problem()
                fresh = catalog.refresh(
                    json.loads(task["spec"])["category"], old["sku"]
                )
                if (
                    not fresh
                    or not fresh.stock
                    or fresh.price != old["price_fen"]
                    or fresh.shipping != old["shipping_fen"]
                ):
                    saved["candidates"].remove(old)
                    db.execute(
                        """UPDATE gift_tasks SET revision=revision+1,results=?,state=?
                        WHERE id=?""",
                        (
                            json.dumps(saved),
                            "ready" if saved["candidates"] else "replan_required",
                            b.task_id,
                        ),
                    )
                    return JSONResponse(
                        {
                            **view(get_task(db, me, b.task_id), mode),
                            "code": "PRICE_CHANGED",
                            "price_fen": fresh.price if fresh else None,
                            "message": "报价或库存已变，已移出候选。",
                            "retryable": False,
                        },
                        status_code=409,
                    )
                if mode == "live":
                    return {
                        "mode": "live",
                        "revision": rev,
                        "task_id": b.task_id,
                        "candidate_id": old["candidate_id"],
                        "url": old["url"],
                        "open_enabled": True,
                        "price_fen": fresh.price,
                        "checked_at": iso(now),
                    }
                raise Problem("FIXTURE_ONLY", 403, "模拟商品，不能跳转或支付。")
            raise Problem("SEARCH_UNAVAILABLE", 503, "尚未接通商品核验。")
        spec = json.loads(task["spec"])
        db.execute("DELETE FROM gift_deps WHERE task=?", (b.task_id,))
        if route == "gifts/cancel":
            state = "cancelled"
            results = {}
        else:
            if not catalog and spec["category"] != "custom":
                raise Problem("SEARCH_UNAVAILABLE", 503, "未配置商品来源，请稍后重试。")
            if isinstance(b, Revise):
                if b.instruction:
                    # Narrow, auditable edits; never silently ignore extra instructions.
                    for clause in re.split(r"[，,。 ]+", b.instruction.strip(" ，,。")):
                        match = re.fullmatch(
                            r"预算(?:改到|改为|降到|改成)?(.{1,5}?)元?", clause
                        )
                        kw_match = re.fullmatch(r"(?:关键词(?:改为|改成)?|搜索?)(.{1,30})", clause)
                        if match:
                            spec["budget_fen"] = budget_from_words(match[1])
                        elif kw_match:
                            cleaned_kw = search_links.sanitize_keyword(kw_match[1], max_len=60)
                            if not cleaned_kw:
                                raise Problem("INVALID_REQUEST", 422, "请填写有效的通用商品关键词。")
                            spec["keyword"] = cleaned_kw
                        elif clause in ("不要夹式", "还是不要夹式", "排除夹式"):
                            spec["required"]["mount_excluded"] = ["clip"]
                        else:
                            raise Problem(
                                "INVALID_REQUEST",
                                422,
                                "附加口令暂支持「预算改到200元」「不要夹式」「关键词改为茶叶礼盒」。",
                            )
                if b.keyword is not None:
                    cleaned_kw = search_links.sanitize_keyword(b.keyword, max_len=60)
                    if cleaned_kw:
                        spec["keyword"] = cleaned_kw
                    else:
                        spec.pop("keyword", None)
                if b.budget_fen is not None:
                    spec["budget_fen"] = b.budget_fen
                for k in ("required", "preferred"):
                    if obj := getattr(b, k):
                        spec[k].update(obj.model_dump(exclude_unset=True))
            if spec["category"] == "custom":
                results = {"candidates": [], "pending": [], "_mode": mode}
                state = "ready"
            else:
                wishes = db.execute(
                    """SELECT id,key,explain FROM knowledge_items WHERE owner=? AND family=?
                   AND target=? AND state='active' AND expires>? AND (scope='gift' OR task=?)""",
                    (task["recipient"], me["family"], uid, now, b.task_id),
                ).fetchall()
                allowed = {"lightweight", "leakproof", "insulated"}
                wishes = [
                    r
                    for r in wishes
                    if (r["key"] in allowed) == (spec["category"] == "bottle")
                ]
                results = gp.rank(spec, wishes, catalog.search(spec["category"]), now)
                results["_mode"] = mode
                state = "ready" if results["candidates"] else "no_match"
                db.executemany(
                    "INSERT INTO gift_deps VALUES(?,?)",
                    [(b.task_id, r["id"]) for r in wishes],
                )
            db.executemany(
                "INSERT INTO gift_trace VALUES(?,?,?,?)",
                [(b.task_id, rev + 1, step, now) for step in ("filter", "rank")],
            )
        db.execute(
            "UPDATE gift_tasks SET spec=?,results=?,revision=revision+1,state=? WHERE id=?",
            (json.dumps(spec), json.dumps(results), state, b.task_id),
        )
        expire(db, now)
        result = view(get_task(db, me, b.task_id), mode)
    resource = result.get("wish_id") or result["task_id"]
    db.execute(
        "INSERT INTO agent_events VALUES(?,?,?,?,?)",
        (uid, b.event, digest, resource, result["revision"]),
    )
    return result


def inspect_images(path, members, media_dir, clock, vision, b):
    if not b.processing_confirmed or b.expected_revision != 0:
        raise invalid()
    digest = hashlib.sha256(b.model_dump_json().encode()).hexdigest()
    images = []
    with transaction(path) as db:
        me = _member_row(db, members, b.role)
        db.execute("DELETE FROM vision_checks WHERE expires<=?", (clock(),))
        old = db.execute(
            "SELECT digest FROM vision_checks WHERE owner=? AND event=?",
            (me["id"], b.event),
        ).fetchone()
        if old:
            raise Problem("EVENT_CONFLICT", 409, "请重新发起分析。")
        if isinstance(b, Compare):
            if not b.same_object_confirmed or len(set(b.asset_ids)) != 2:
                raise invalid()
            for asset in b.asset_ids:
                if not db.execute(
                    "SELECT 1 FROM media_assets WHERE owner=? AND family=? AND id=?",
                    (me["id"], me["family"], asset),
                ).fetchone():
                    raise Problem()
                item = family_media.authorize_media_read(
                    db, media_dir, me, asset, now=clock()
                )
                images.append(
                    family_media.validate_image_bytes(item["data"], item["mime"])[:2]
                )
    if isinstance(b, Analyze):
        if b.save:
            raise invalid()
        images.append(
            family_media.validate_image_bytes(
                base64.b64decode(b.image_b64, validate=True), b.mime
            )[:2]
        )
    if vision is None:
        raise Problem("VISION_UNAVAILABLE", 503, "未配置视觉服务，请手动填写。")
    try:
        observed = Observations.model_validate(vision.inspect(images))
    except (TimeoutError, OSError, ValueError) as exc:
        raise Problem("VISION_UNAVAILABLE", 503, "暂时无法分析，请手动填写。") from exc
    if observed.quality != "usable" or any(
        len(s) > 160 for s in observed.observations + observed.unknown
    ):
        raise Problem("IMAGE_UNCLEAR", 422, "请重拍或手动填写。")
    key = observed.keys[0] if observed.keys and isinstance(b, Analyze) else None
    if key is not None and key not in gp.LABELS:
        raise invalid()
    aid = secrets.token_hex(16)
    with transaction(path) as db:
        if isinstance(b, Compare):
            for asset in b.asset_ids:
                family_media.authorize_media_read(db, media_dir, me, asset, now=clock())
        result = db.execute(
            "INSERT OR IGNORE INTO vision_checks VALUES(?,?,?,?,1,0,?,?,?)",
            (aid, me["id"], me["family"], clock() + 600, key, b.event, digest),
        )
        if not result.rowcount:
            raise Problem("EVENT_CONFLICT", 409, "请重新发起分析。")
    return {
        **observed.model_dump(exclude={"keys"}),
        "analysis_id": aid,
        "revision": 1,
        "questions": [{"key": key, "text": gp.LABELS[key] + "吗？"}] if key else [],
    }


def register(app, path, members, clock, catalog, vision, media_dir, skill_key=""):
    from . import family_agent

    schemas = {
        **SCHEMAS,
        **family_agent.SCHEMAS,
        "skills/suggest": family_agent.Suggest,
    }

    def execute(route, body, source):
        if route == "skills/suggest":
            with transaction(path) as db:
                _member_row(db, members, body.role)
            return family_agent.suggest(body, skill_key)
        if isinstance(body, (Analyze, Compare)):
            return inspect_images(path, members, media_dir, clock, vision, body)
        with transaction(path) as db:
            me = _member_row(db, members, body.role)
            now = clock()
            expire(db, now)
            if route in family_agent.SCHEMAS:
                return family_agent.dispatch(
                    db, me, members, route, body, now, media_dir
                )
            if route == "gifts/list":
                return {
                    **run(db, me, members, route, body, now, source),
                    "invitations": family_agent.inbox(db, me),
                }
            if route == "agent/capabilities":
                return {
                    "version": 1,
                    "catalog_mode": catalog.mode if catalog else "unavailable",
                    "vision_available": vision is not None,
                    "purchase_enabled": bool(catalog and catalog.mode == "live"),
                }
            return run(db, me, members, route, body, now, source)

    def dispatch(route, body):
        if not catalog or catalog.mode != "live":
            return execute(route, body, catalog)
        snapshot = live_providers.Snapshot()
        try:
            return execute(route, body, snapshot)
        except live_providers.NeedQuote as needed:
            method, args = needed.args
            try:
                snapshot.answer = (method, args, getattr(catalog, method)(*args))
            except (OSError, ValueError, TypeError, KeyError, AttributeError):
                raise Problem(
                    "SEARCH_UNAVAILABLE", 503, "暂时无法核实商品或价格，请稍后重试。"
                ) from None
        return execute(route, body, snapshot)

    def endpoint(route):
        async def handle(request: Request):
            try:
                raw = bytearray()
                async for chunk in request.stream():
                    if len(raw) + len(chunk) > (
                        7 * 1024 * 1024 if route == "vision/analyze" else 16384
                    ):
                        raise Problem("TOO_LARGE", 413, "内容过长。")
                    raw.extend(chunk)
                data = schemas[route].model_validate_json(raw)
                return await run_in_threadpool(dispatch, route, data)
            except (ValidationError, ValueError):
                return JSONResponse(invalid().body, status_code=422)
            except family_media.FamilyMediaError as err:
                return JSONResponse(invalid().body, status_code=err.status_code)
            except Problem as exc:
                return JSONResponse(exc.body, status_code=exc.status)

        return handle

    for route in schemas:
        app.add_api_route("/api/" + route, endpoint(route), methods=["POST"])
