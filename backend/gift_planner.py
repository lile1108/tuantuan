"""Deterministic planning and ranking. The synthetic catalog requires explicit opt-in."""

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

LABELS = {
    "small_base": "优先小底座",
    "warm_light": "偏爱暖光",
    "physical_button": "偏爱实体按键",
    "rechargeable": "需要充电款",
    "no_clip": "不要夹式",
    "lightweight": "偏爱轻便款",
    "leakproof": "需要防漏",
    "insulated": "偏爱保温款",
}


class Fields(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Needs(Fields):
    rechargeable: bool = False
    leakproof: bool = False
    mount_excluded: list[Literal["clip", "desk"]] = Field(
        default_factory=list, max_length=2
    )


class Preferences(Fields):
    warm_light: bool = False
    small_base: bool = False
    physical_button: bool = False
    lightweight: bool = False
    insulated: bool = False


@dataclass(frozen=True)
class Product:
    sku: str
    title: str
    price: int
    features: dict
    shipping: int | None = 0
    stock: bool = True
    url: str | None = None


class DemoCatalog:
    mode = "fixture"

    def refresh(self, category, sku):
        return next((p for p in self.search(category) if p.sku == sku), None)

    def search(self, category):
        if category == "bottle":
            return [
                Product(
                    "G",
                    "模拟轻便随行杯",
                    7900,
                    {"lightweight": True, "leakproof": True},
                ),
                Product(
                    "H", "模拟保温杯", 10900, {"insulated": True, "leakproof": True}
                ),
            ]
        if category != "reading_lamp":
            return []
        rows = [
            ("A", "暖光夹灯", 16900, "clip", True, True, False),
            ("B", "暖光阅读灯 · 小底座款", 19900, "desk", True, True, False),
            ("C", "暖光插电台灯", 13900, "desk", False, True, False),
            ("D", "高价暖光灯", 32900, "desk", True, True, False),
            ("E", "暖光阅读灯 · 大底座按键款", 15900, "desk", True, False, True),
            ("F", "供电待确认款", 12900, "desk", None, True, False),
        ]
        return [
            Product(
                s,
                n,
                p,
                {
                    "mount": m,
                    "rechargeable": r,
                    "small_base": b,
                    "warm_light": True,
                    "physical_button": k,
                },
            )
            for s, n, p, m, r, b, k in rows
        ]


def rank(spec, wishes, products, now):
    required = dict(spec["required"])
    preferences = dict(spec["preferred"])
    excluded = set(required.pop("mount_excluded", []))
    public = {k for k, v in {**required, **preferences}.items() if v}
    for row in wishes:
        k = row["key"]
        if k == "no_clip":
            excluded.add("clip")
        elif k in ("rechargeable", "leakproof"):
            required[k] = True
        else:
            preferences[k] = True
        if row["explain"]:
            public.add(k)
    weights = {
        "small_base": 3,
        "warm_light": 4,
        "physical_button": 2,
        "lightweight": 3,
        "insulated": 2,
    }
    ranked, pending, seen = [], [], set()
    for product in products:
        if product.sku in seen or not product.stock or product.price <= 0:
            continue
        seen.add(product.sku)
        cost = product.price + (
            (product.shipping or 0) if spec["include_shipping"] else 0
        )
        if cost > spec["budget_fen"]:
            continue
        attrs = product.features
        if attrs.get("mount") in excluded or any(
            v and attrs.get(k) is False for k, v in required.items()
        ):
            continue
        unresolved = (
            spec["include_shipping"]
            and product.shipping is None
            or (excluded and not attrs.get("mount"))
            or any(v and attrs.get(k) is not True for k, v in required.items())
        )
        card = {
            "candidate_id": "item-" + product.sku,
            "sku": product.sku,
            "title": product.title,
            "price_fen": product.price,
            "currency": "CNY",
            "shipping_fen": product.shipping,
            "source": "京东 · 万邦搜索（参数据标题，库存待核对）"
            if product.url
            else "模拟商品库",
            "checked_at": datetime.fromtimestamp(now, UTC).isoformat(),
            "reasons": [LABELS[k] for k in sorted(public) if attrs.get(k) is True],
            "open_enabled": bool(product.url and not unresolved),
            "image_url": None,
            "url": product.url if not unresolved else None,
        }
        if unresolved:
            card["reasons"] = ["部分必要条件尚未核实"]
            pending.append(card)
            continue
        score = sum(
            weights[k] for k, v in preferences.items() if v and attrs.get(k) is True
        )
        ranked.append((-score, cost, product.sku, card))
    return {"candidates": [r[-1] for r in sorted(ranked)[:3]], "pending": pending[:3]}
