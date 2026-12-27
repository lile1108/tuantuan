"""Small, private, time-limited text rounds for the shared sound game."""

import re

# Only the card number and rule versions survive a restart, never family speech.
CARDS = (
    (
        "沙沙沙……哗！刚才还挤在一起的小骨头，一下撑起了一片天。",
        "雨伞",
        "下雨天，我替你把头顶那一小片天留干。",
        "雨",
    ),
    (
        "咔哒，嗡嗡嗡……叮！一格一格的小灯亮起来，门自己开了。",
        "电梯",
        "我在楼里，站着不动也能上楼。",
        "楼",
    ),
    (
        "刺啦一声，一排小牙齿从两边咬到了一起。",
        "拉链",
        "我常在外套上，往反方向一拉，牙齿就分开了。",
        "衣",
    ),
)


def schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS sound_rounds(
        owner INTEGER PRIMARY KEY, card INTEGER, game INTEGER, hint INTEGER,
        used INTEGER, expires REAL)""")


def end(db, uid):
    db.execute("UPDATE sound_rounds SET expires=0 WHERE owner=?", (uid,))


def play(db, m, t, now):
    uid = m["id"]
    text = t.rstrip("。！？!?～")
    start = text in (
        "玩声音照片",
        "来玩声音照片",
        "声音照片",
        "来一张声音照片",
        "再来一张声音照片",
    )
    row = db.execute("SELECT * FROM sound_rounds WHERE owner=?", (uid,)).fetchone()
    if not start and (not row or row["expires"] <= now):
        return
    rules = {
        r[0]: (r[1], r[2])
        for r in db.execute(
            """SELECT purpose,version,value FROM grants g
        JOIN members s ON s.id=g.owner WHERE s.family=? AND target=? AND active
        AND purpose IN ('game','hint') AND (expires IS NULL OR expires>?) ORDER BY version""",
            (m["family"], uid, now),
        )
    }
    game = rules.get("game", (0, ""))[0]
    hint, mode = rules.get("hint", (0, ""))
    if start:
        if not game:
            return "还没学会这个玩法呢。想让家里一起玩，可以发「教给全家：声音照片」。"
        card = (row["card"] + 1) % len(CARDS) if row else 0
        db.execute(
            "INSERT OR REPLACE INTO sound_rounds VALUES(?,?,?,?,0,?)",
            (uid, card, game, hint, now + 600),
        )
        return (
            "给耳朵拍张照片，咔嚓！"
            + CARDS[card][0]
            + " 猜猜是什么？发「我猜……」或「揭晓」。"
        )
    guess = re.fullmatch(r"(?:我猜|猜：|是)(?:是|：)?(.{1,24})", text)
    if not guess and text not in (
        "提示",
        "给个提示",
        "揭晓",
        "猜不到",
        "不玩了",
        "换一题",
    ):
        end(db, uid)
        return
    if (game, hint) != (row["game"], row["hint"]):
        end(db, uid)
        return "家里的玩法变了，这一轮先收起来。"
    _, answer, clue, word = CARDS[row["card"]]
    if text == "不玩了":
        end(db, uid)
        return "好，收起小相机啦。"
    if text == "换一题":
        return play(db, m, "声音照片", now)
    if guess and guess[1].rstrip("吧吗呀啊呢") == answer:
        end(db, uid)
        return f"猜中啦，是{answer}！这张声音照片归你了。"
    if text in ("揭晓", "猜不到") or not hint:
        end(db, uid)
        return f"谜底是{answer}。咔嚓，这张拍好啦。"
    if row["used"]:
        return "提示已经用过啦。可以再猜，或者发「揭晓」。"
    db.execute("UPDATE sound_rounds SET used=1 WHERE owner=?", (uid,))
    return "提示：" + (word if mode == "只能提示一个字" else clue)
