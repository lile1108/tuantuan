"""Deterministic, privacy-safe e-commerce search URL cards for gift intents.

Models never emit raw URLs or decide link destinations. Only whitelisted search
hosts and sanitized generic product keywords are turned into outbound URLs.
"""

from __future__ import annotations

import re
from urllib.parse import quote, urlsplit

ALLOWED_HOSTS = frozenset(
    {
        "search.jd.com",
        "so.m.jd.com",
        "search.smzdm.com",
        "s.taobao.com",
    }
)

_GIFT_OR_SHOP_INTENT = re.compile(
    r"礼物|礼品|送(?:礼|给)?|挑个?|选购|购买|买(?:个|点|什么|啥)?|推荐.*(?:送|买|款|礼|用|喝|穿|戴|灯|杯|茶|枕|刀|包|凳|花|巾|表|书)|"
    r"网址|链接|京东|淘宝|天猫|拼多多|值得买|预算"
)

_NO_SHOP_CONTEXT = re.compile(
    r"不(?:用|要)(?:推荐|买|链接|网址)|不要告诉我|别告诉我|撤回|忘记|忘掉"
)

_STRIP_SENSITIVE = re.compile(
    r"https?://\S+|www\.\S+|密码|验证码|身份证|银行卡|手机号|电话号码|[0-9]{7,}"
)

_STRIP_RELATION_WORDS = re.compile(
    r"(?:送给?|给)?(?:我(?:的)?)?(?:爸爸|老爸|父亲|妈妈|老妈|母亲|奶奶|王奶奶|爷爷|外公|外婆|姥姥|姥爷|小满|儿子|女儿|孩子|老公|老婆|老伴|长辈|家人|朋友|老师)"
    r"(?:的)?(?:生日|节日|新年|纪念日|秘密|惊喜)?(?:礼物|礼品)?|"
    r"(?:实用|好一点的?|评价好的?|口碑好的?|送长辈|适合长辈|预算|以内|不超过|以下|左右|块|元|买个?|挑个?|推荐|或者|或|和|跟|以及|去|到|在|打开|看看|搜索?|查一下|电商平台|京东|淘宝|天猫|值得买|链接|网址)"
)

_QUOTED_PHRASES = re.compile(r"[“「『\"]([^”」』\"\n]{2,24})[”」』\"]")
_SEARCH_CUE_QUOTED = re.compile(
    r"(?:可(?:以)?搜|搜索?|搜一?搜|查一?查|在?(?:京东|淘宝|拼多多|值得买|电商平台)搜)[“「『\"]([^”」』\"\n]{2,20})[”」』\"]"
    r"|[”」』\"]\s*[、,，/或]\s*[“「『\"]([^”」』\"\n]{2,20})[”」』\"]"
)
_DIALOGUE_OR_TRAIT_NOISE = re.compile(
    r"[，,。！？!?、:：]|^爱|^喜欢|^容易|^怕|^经常|^平时|什么|怎么|没有|没什么|如果|可以|觉得|一直|东西|口风|注意|提醒|记得|不要|不能"
)
_NON_SHOPPING_QUESTION = re.compile(
    r"算一下|计算|范围|凑满|怎么自然套|套出她|怎么问"
)

_CATEGORY_HINTS = (
    ("肩颈热敷", "肩颈热敷枕"),
    ("热敷枕", "肩颈热敷枕"),
    ("按摩仪", "肩颈按摩仪"),
    ("按摩器", "肩颈按摩仪"),
    ("茶叶罐", "茶叶罐"),
    ("茶具", "功夫茶具"),
    ("茶壶", "保温茶壶"),
    ("茶叶", "茶叶礼盒"),
    ("茉莉花茶", "茉莉花茶"),
    ("保温杯", "保温杯"),
    ("随行杯", "随行水杯"),
    ("水杯", "随行水杯"),
    ("阅读灯", "阅读台灯"),
    ("台灯", "阅读台灯"),
    ("折叠凳", "钓鱼折叠凳"),
    ("竿包", "钓鱼竿包"),
    ("渔具", "钓鱼装备"),
    ("钓鱼", "钓鱼用品"),
    ("剃须刀", "电动剃须刀"),
    ("飞科", "飞科 电动剃须刀"),
    ("博朗", "博朗 电动剃须刀"),
    ("羊绒围巾", "羊绒围巾"),
    ("围巾", "围巾 礼盒"),
    ("护手霜", "护手霜 礼盒"),
    ("泡脚桶", "折叠泡脚桶"),
    ("足浴盆", "足浴盆"),
    ("护膝", "保暖护膝"),
    ("咖啡", "挂耳咖啡 礼盒"),
    ("香薰", "无火香薰"),
    ("花茶", "花草茶 礼盒"),
    ("蓝牙音箱", "蓝牙音箱"),
    ("耳机", "蓝牙耳机"),
    ("电动牙刷", "电动牙刷"),
    ("吹风机", "负离子吹风机"),
    ("抱枕", "靠垫抱枕"),
    ("靠枕", "护腰靠枕"),
    ("手办", "桌面手办"),
    ("积木", "拼装积木"),
    ("钢笔", "钢笔 礼盒"),
    ("笔记本", "精装笔记本"),
    ("手表", "石英手表"),
)

_BUDGET_RE = re.compile(
    r"(?:预算|不超过|最多|控制在|价格在?)?\s*([1-9][0-9]{1,4})\s*(?:元|块)(?:以内|以下|左右)?"
)
_BUDGET_CN_RE = re.compile(
    r"(?:预算|不超过|最多|控制在)?\s*([一二两三四五六七八九])百(?:([一二三四五六七八九])十)?\s*(?:元|块)?(?:以内|以下|左右)?"
)
_CN_DIGITS = {"一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}


def sanitize_keyword(raw: str, max_len: int = 40) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = _STRIP_SENSITIVE.sub(" ", raw)
    cleaned = "".join(ch if ord(ch) >= 32 and ord(ch) != 127 else " " for ch in cleaned)
    cleaned = re.sub(r"[<>\"'`*“”「」『』（）()\[\]{}|\\;；:：,，。！？!?]+", " ", cleaned)
    cleaned = _STRIP_RELATION_WORDS.sub(" ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:max_len].strip()


def extract_budget_yuan(text: str) -> int | None:
    if not isinstance(text, str):
        return None
    m = _BUDGET_RE.search(text)
    if m:
        val = int(m.group(1))
        if 10 <= val <= 100000:
            return val
    mc = _BUDGET_CN_RE.search(text)
    if mc:
        val = _CN_DIGITS[mc.group(1)] * 100 + (_CN_DIGITS[mc.group(2)] * 10 if mc.group(2) else 0)
        if 10 <= val <= 100000:
            return val
    return None


def _is_safe_search_url(url: str) -> bool:
    try:
        parsed = urlsplit(url)
        return parsed.scheme == "https" and parsed.hostname in ALLOWED_HOSTS
    except ValueError:
        return False


def build_platform_urls(keyword: str, max_yuan: int | None = None, *, is_mobile: bool = False) -> list[dict]:
    clean = sanitize_keyword(keyword, max_len=60)
    if not clean:
        return []
    enc = quote(clean, safe="")
    cap = max_yuan if isinstance(max_yuan, int) and 1 <= max_yuan <= 100000 else None
    raw = [
        {
            "id": "jd",
            "platformName": "京东",
            "label": "京东搜索",
            "url": (
                f"https://so.m.jd.com/ware/search.action?keyword={enc}"
                if is_mobile
                else f"https://search.jd.com/Search?keyword={enc}&enc=utf-8&wq={enc}"
                + (f"&price=0-{cap}" if cap else "")
            ),
            "priceApplied": bool(cap and not is_mobile),
        },
        {
            "id": "taobao",
            "platformName": "淘宝",
            "label": "淘宝搜索",
            "url": f"https://s.taobao.com/search?q={enc}",
            "priceApplied": False,
        },
        {
            "id": "smzdm",
            "platformName": "什么值得买",
            "label": "值得买搜索",
            "url": f"https://search.smzdm.com/?c=faxian&s={enc}"
            + (f"&price_min=0&price_max={cap}" if cap else ""),
            "priceApplied": bool(cap),
        },
    ]
    return [item for item in raw if _is_safe_search_url(item["url"])]


def extract_keywords(user_text: str, reply_text: str = "") -> list[str]:
    found: list[str] = []

    def add(candidate: str) -> None:
        clean = sanitize_keyword(candidate)
        if len(clean) < 2:
            return
        if clean.endswith(("用品", "装备")) and any(
            existing.startswith(clean[:-2]) and len(existing) >= 3 for existing in found
        ):
            return
        if clean in found or any(clean in existing or existing in clean for existing in found):
            # Prefer slightly more specific phrase when distinct length differs moderately.
            for idx, existing in enumerate(found):
                if existing in clean and len(clean) <= 18 and len(existing) < len(clean):
                    found[idx] = clean
                    return
            return
        found.append(clean)

    # 1. Prefer explicit "搜“...”" product terms emitted by the model reply.
    search_quoted = [
        (g1 or g2)
        for g1, g2 in _SEARCH_CUE_QUOTED.findall(reply_text or "")
        if (g1 or g2) and not _DIALOGUE_OR_TRAIT_NOISE.search(g1 or g2)
    ]
    # Also capture consecutive quoted items immediately after a single "搜" cue.
    if search_quoted:
        for seg in re.findall(
            r"(?:搜|搜索)[^。\n]{1,60}", reply_text or ""
        ):
            for q in _QUOTED_PHRASES.findall(seg):
                if not _DIALOGUE_OR_TRAIT_NOISE.search(q):
                    add(q)
                    if len(found) >= 3:
                        return found[:3]
    if found:
        return found[:3]

    # 2. Match known gift/product noun phrases in reply first; only fall back to user text if reply had none.
    for src in (reply_text or "", user_text or ""):
        for cue, normalized in _CATEGORY_HINTS:
            if cue in src:
                add(normalized)
                if len(found) >= 3:
                    return found[:3]
        if found:
            return found[:3]

    # 3. Fallback when user explicitly asks for URL/gift search with a short generic phrase.
    if not found:
        if "茶" in (user_text + reply_text):
            add("茶叶礼盒")
        elif "肩颈" in (user_text + reply_text):
            add("肩颈热敷枕")
        elif "钓鱼" in (user_text + reply_text):
            add("钓鱼用品")
        elif re.search(r"推荐.*礼物|挑.*礼物|送.*礼物|网址|链接|京东|淘宝", user_text):
            add("实用礼物")

    return found[:3]


def build_chat_search_cards(
    user_text: str,
    reply_text: str = "",
    *,
    user_agent: str = "",
    fallback: bool = False,
) -> list[dict]:
    if fallback or not user_text or not _GIFT_OR_SHOP_INTENT.search(user_text):
        return []
    if _NON_SHOPPING_QUESTION.search(user_text) and not re.search(r"推荐|网址|链接|京东|淘宝|值得买", user_text):
        return []
    if _NO_SHOP_CONTEXT.search(user_text) and not re.search(r"推荐|买|选|网址|链接|京东|淘宝", user_text):
        return []
    # Skip refusals/boundary replies or pure command acknowledgements.
    if reply_text and re.search(
        r"^(?:我(?:是|还没)|还没删除|已清空|已停止|已暂停|已恢复|已安排|请先|这一步请用文字)",
        reply_text.strip(),
    ):
        return []
    keywords = extract_keywords(user_text, reply_text)
    if not keywords:
        return []
    max_yuan = extract_budget_yuan(user_text) or extract_budget_yuan(reply_text)
    is_mobile = bool(re.search(r"iPhone|iPad|iPod|Android|Mobile", user_agent or "", re.IGNORECASE))
    cards = []
    for kw in keywords[:3]:
        platforms = build_platform_urls(kw, max_yuan, is_mobile=is_mobile)
        if platforms:
            cards.append({"keyword": kw, "max_yuan": max_yuan, "platforms": platforms})
    return cards
