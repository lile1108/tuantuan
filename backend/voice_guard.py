"""Deterministic voice transcript safety guard shared by backend turn & voice routes.

Models never decide authorization, identity, recipient, or side-effect execution.
Any spoken command with potential side effects or ambiguous intent must be held
for explicit user review and text confirmation before chat or DB mutation.
"""

from __future__ import annotations

import re

RECIPIENT_WORDS = (
    r"爸爸|爸|老爸|父亲|妈妈|妈|老妈|母亲|奶奶|王奶奶|爷爷|外公|外婆|姥姥|姥爷|"
    r"小满|哥哥|姐姐|弟弟|妹妹|儿子|女儿|孩子|老伴|老公|老婆|家人|家里人?|全家|对方|他|她"
)

_PAST_SELF_TELL_NARRATIVE = re.compile(
    r"^(?:我)?(?:昨天|刚才|刚刚|上次|之前|以前|早上|上午|中午|下午|晚上|已经).{0,4}告诉"
)

_THIRD_PARTY_REMIND_NARRATIVE = re.compile(
    rf"^(?:{RECIPIENT_WORDS}|老师|医生|朋友).{{0,8}}"
    r"(?:昨天|刚才|刚刚|早上|上午|中午|下午|晚上|之前|上次|已经|总是|经常|还|刚刚才)?提醒过?我"
)

_REMIND_IMPERATIVE_OVERRIDE = re.compile(
    r"帮我|替我|请|明天|明早|明晚|后天|今晚|分钟后|小时后|闹钟|定时|取消|不要|别|不用|要不要"
)

_IMPERATIVE_PREFIX = re.compile(
    r"帮我|替我|请|麻烦|能不能|可以|可不可以|别|不要|不用|要不要"
)

_MEMORY_RULE = re.compile(
    r"^(?:请|帮我|替我)?(?:忘记|忘掉)[。！!？?]*$|"
    r"忘记全部|忘掉全部|全部忘[记掉]|清空记忆|清除记忆|清空对话|清空上下文|清除记录|清理记忆|"
    r"删[除掉]|抹掉|擦掉|"
    r"(?:忘记|忘掉)[：:]|"
    r"(?:请|帮我|替我|赶紧|快|把).{0,24}(?:忘记|忘掉)|"
    r"(?:记忆|记录|全部|所有|刚才|刚刚).{0,10}(?:忘记|忘掉)|"
    r"(?:忘记|忘掉).{0,16}(?:记忆|记录|全部|所有|刚才|刚刚|这件事|那件事|关于)|"
    r"(?:清一下|清理|清空|清除).{0,6}(?:记忆|记录|对话|消息)|"
    r"查看记忆|你记住了什么|你记得我哪些|看看你记了什么|查看[：:]|"
    r"别记|不要记|不想记|不许记|别存|不要存|别保存|不要把.{0,10}记下来|别帮我记"
)

_SHARE_RULE = re.compile(
    r"分享|回忆卡|发给全家|给全家看|让全家看|放到回忆|发到回忆|公开给|晒给|"
    r"撤回|取消分享|停止分享|别分享|不要分享|不分享|别给.{0,6}看|不要给.{0,6}看|"
    r"仅本人|只和我聊|只给我看|不要告诉|别告诉|别让.{0,6}知道|不要让.{0,6}知道|不许告诉|不告诉|"
    r"(?:把|将).{0,12}(?:发给|分享给|公开给|转给).{0,6}(?:全家|家里|大家)"
)

_TEACH_RULE = re.compile(
    r"教给全家|教给|教你[：:]|教全家|让全家(?:都)?(?:学|用)|"
    r"改规则|新规则|加(?:一条|个)?规则|家规|取消教学|撤回(?:本领|规则|教学)|删掉(?:本领|规则)|"
    r"把.{0,16}(?:教给|传给)(?:全家|家人|大家|爸爸|妈妈|奶奶|爷爷|小满)"
)

_RELAY_EXPLICIT_RULE = re.compile(
    r"带话|带个话|带句话|确认带话|转告|转达|传话|捎话|捎个话|捎句话|留个?言|发个?留言|"
    r"只允许告诉|允许找话题|查找话题|同意接收邀请|拒收邀请|取消邀请|撤回邀请|"
    r"授权|许可|取消授权|撤回授权"
)

_SEND_MSG_TO_OTHER = re.compile(
    r"(?:发|送|捎|传|留|回)(?:一?[个条份段句])?(?:消息|信息|微信|短信|语音|话|信|留言|通知|邮件)"
    r"[，,、\s]{0,3}(?:给|向|到)(?!我)"
)

_TO_OTHER_SEND_MSG = re.compile(
    r"(?:给|向|对)(?!我(?:发|送|捎|传|留|打|联系|说|带))([\u4e00-\u9fff]{1,6})"
    r"[，,、\s]{0,3}(?:发|送|捎|传|留|打)(?:一?[个条份段句通])?"
    r"(?:消息|信息|微信|短信|语音|话|信|留言|通知|电话)"
)

_FORWARD_TO_OTHER = re.compile(
    rf"(?:发给|转发给|转给|传给|留言给)(?!我)(?:{RECIPIENT_WORDS}|[\u4e00-\u9fff]{{1,4}})"
)

_REQUEST_CONTACT_OTHER = re.compile(
    r"(?:帮我|替我|请|麻烦|能不能|可以|可不可以|别|不要|不用|要不要)[，,、\s]{0,2}"
    r"(?:去|先|顺便)?(?:告诉|联系|通知|转告|邀请|问一?下|问问)(?!我)"
)

_SPEAK_TO_FAMILY = re.compile(
    rf"(?:跟|和|对)(?!我)(?:{RECIPIENT_WORDS})[，,、\s]{{0,3}}"
    r"(?:说一声|说一下|讲一声|带句话|打个招呼|报个平安|回个话|联系)"
)

_DIRECT_CONTACT_FAMILY = re.compile(
    rf"(?:邀请|联系|通知)(?:一下)?(?:{RECIPIENT_WORDS})"
)

_TELL_FAMILY = re.compile(rf"告诉(?:{RECIPIENT_WORDS})")

_REMINDER_TIME_IMPERATIVE = re.compile(
    r"(?:明天|明早|明晚|后天|今晚|"
    r"[0-9一二三四五六七八九十两]{1,2}[点时](?:半|[0-9一二三四五六七八九十]{1,2}分)?|"
    r"[0-9一二三四五六七八九十两]{1,3}(?:分钟|小时|个小时)后)"
    r"[，,、\s]{0,3}(?:别忘了|记得|帮我|请)?(?:提醒|叫|喊|通知)(?!我被)"
)

_REMINDER_STATIC_RULE = re.compile(
    r"设(?:置|一个|个)?闹钟|定(?:一个|个)?闹钟|定时提醒|定个提醒|设个提醒|叫我起床|喊我起床|"
    r"确认关心|取消关心|暂停主动|暂停来信|暂停联系|恢复主动|恢复联系|"
    r"取消提醒|关闭提醒|别发了|不要发|停止联系|拒收|"
    r"^(?:暂停|恢复|停止|取消)[。！!？?]*$"
)

_PROFILE_RULE = re.compile(
    r"^更正|更正[：:]|帮我改(?:一下|个)?(?:称呼|名字|记忆|信息)|改一下(?:我的)?(?:称呼|名字|记忆)|"
    r"^记住[：:]|帮我记住|请记住|记下来[：:]|帮我记(?:一下|下来|着)|"
    r"猫改名叫|(?:以后|请|改为|改成|从现在起|你就)叫我|改叫我|换个称呼|"
    r"^叫我[\u4e00-\u9fff]{1,8}(?:吧|好了|就行)?[。！!]*$"
)

_SENSITIVE_RULE = re.compile(
    r"密码|验证码|身份证|银行卡|手机号|电话号码|卡号|账号|[0-9]{7,}|[=＝]"
)

_FAREWELL_RULE = re.compile(
    r"^(?:好[的啦吧呀]?[，,、 ]*)?(?:(?:团团|奶黄包)[，, ]*)?(?:我)?"
    r"(?:准备|要|先|去|准备去|要去|先去)?"
    r"(?:晚安|睡了|睡觉了|睡觉啦|睡啦|休息了|先不聊了|不想再聊了?|不想聊了?|不聊了|"
    r"先到这[儿里]?|今天就聊到这[儿里]?|明天再聊|下次再聊|改天再聊|回头再聊|拜拜|再见)"
    r"(?:[，, ]*(?:团团|奶黄包|晚安|明天见|拜拜|再见))?[啦哦呀哈吧啊呢～~。！! ]*$"
)


def _matches_relay_or_message(text: str) -> bool:
    if (
        _RELAY_EXPLICIT_RULE.search(text)
        or _SEND_MSG_TO_OTHER.search(text)
        or _TO_OTHER_SEND_MSG.search(text)
        or _FORWARD_TO_OTHER.search(text)
        or _REQUEST_CONTACT_OTHER.search(text)
        or _SPEAK_TO_FAMILY.search(text)
        or _DIRECT_CONTACT_FAMILY.search(text)
    ):
        return True
    if _TELL_FAMILY.search(text):
        return not (
            _PAST_SELF_TELL_NARRATIVE.search(text)
            and not _IMPERATIVE_PREFIX.search(text)
        )
    return False


def _matches_reminder_or_care(text: str) -> bool:
    if _REMINDER_STATIC_RULE.search(text) or _REMINDER_TIME_IMPERATIVE.search(text):
        return True
    if "提醒" in text:
        return not (
            _THIRD_PARTY_REMIND_NARRATIVE.search(text)
            and not _REMIND_IMPERATIVE_OVERRIDE.search(text)
        )
    return False


def classify_voice_transcript(raw_text: str) -> dict[str, str]:
    text = raw_text.strip() if isinstance(raw_text, str) else ""
    stripped = re.sub(r"[\s.,，。！!？?～~、…]+", "", text)
    if not stripped:
        return {"kind": "empty", "text": ""}

    if _MEMORY_RULE.search(text):
        return {
            "kind": "confirm_required",
            "text": text,
            "category": "删除或管理记忆",
            "impact": "可能删除已保存的记忆、清空近期对话上下文或查询记录，不会通过语音自动执行。",
            "suggestedAction": "personal",
        }

    if _SHARE_RULE.search(text):
        return {
            "kind": "confirm_required",
            "text": text,
            "category": "分享或撤回内容",
            "impact": "可能向家里其他成员公开内容或撤回已有分享，需要先核对原文和影响范围。",
            "suggestedAction": "album",
        }

    if _TEACH_RULE.search(text):
        return {
            "kind": "confirm_required",
            "text": text,
            "category": "教给全家或修改规则",
            "impact": "可能修改全家人共同使用的规则或本领，需要先确认原文和适用范围。",
            "suggestedAction": "teach",
        }

    if _matches_relay_or_message(text):
        return {
            "kind": "confirm_required",
            "text": text,
            "category": "带话、发消息、邀请或授权",
            "impact": "可能涉及向家人发消息、转达原话或变更共享授权，必须明确确认对象、用途和原文。",
            "suggestedAction": "manual",
        }

    if _matches_reminder_or_care(text):
        return {
            "kind": "confirm_required",
            "text": text,
            "category": "提醒、关怀或联系设置",
            "impact": "可能创建或取消定时提醒、关怀任务，或变更主动联系设置，需要手动确认。",
            "suggestedAction": "manual",
        }

    if _PROFILE_RULE.search(text):
        return {
            "kind": "confirm_required",
            "text": text,
            "category": "更正或记录个人信息",
            "impact": "可能修改已保存的称呼、偏好或个人记忆，请先核对原文后再手动确认。",
            "suggestedAction": "manual",
        }

    if _SENSITIVE_RULE.search(text):
        return {
            "kind": "confirm_required",
            "text": text,
            "category": "需要文字核对",
            "impact": "这句话包含数字、特殊格式或可能的敏感信息，为避免误发，请先核对文字。",
            "suggestedAction": "manual",
        }

    if len(text) > 120 or re.search(r"[：:]", text):
        return {
            "kind": "confirm_required",
            "text": text,
            "category": "需要文字核对",
            "impact": "这句话较长或带有指令格式，为避免听错或误触发操作，请先核对原文。",
            "suggestedAction": "manual",
        }

    if len(text) <= 24 and _FAREWELL_RULE.fullmatch(text):
        return {"kind": "farewell", "text": text}

    return {"kind": "chat", "text": text}
