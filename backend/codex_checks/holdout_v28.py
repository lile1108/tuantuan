"""Independent fictional retrieval audit. Do not tune on these cases."""

import json
import sqlite3
from contextlib import closing
from pathlib import Path
from statistics import median
from time import perf_counter

from backend import chat, knowledge, recall

F = {
    "钥匙位置": "进门右边第二个抽屉",
    "周末安排": "星期天上午去陶艺教室拉坯",
    "生日礼物": "更想收到亲手写的明信片",
    "入睡习惯": "关掉顶灯听一段白噪声",
    "宠物": "橘猫叫汤圆",
    "饮料偏好": "喜欢柠檬茶少冰",
    "拿手菜": "西红柿炒鸡蛋",
    "出门路线": "去图书馆坐八路车",
    "阳台菜园": "小葱和罗勒",
    "运动项目": "游泳，每周三晚去泳池",
    "雨伞位置": "玄关的竹筒里",
    "电影偏好": "喜欢看科幻片",
}
CASES = [
    ("直问", "钥匙位置还记得吗", "钥匙位置"),
    ("直问", "说说我的拿手菜", "拿手菜"),
    ("直问", "我的宠物叫什么", "宠物"),
    ("直问", "我的周末安排是什么", "周末安排"),
    ("直问", "你知道我的电影偏好吗", "电影偏好"),
    ("直问", "阳台菜园都种了什么", "阳台菜园"),
    ("改述", "我家的猫咪叫什么名字", "宠物"),
    ("改述", "帮我点杯喝的，我通常怎么选冰量", "饮料偏好"),
    ("改述", "我擅长做哪道家常菜", "拿手菜"),
    ("改述", "我要还书了，搭哪班公交", "出门路线"),
    ("改述", "下雨要出门，在哪儿找伞", "雨伞位置"),
    ("改述", "睡觉前我习惯听什么", "入睡习惯"),
    ("改述", "过生日那天我希望收到啥", "生日礼物"),
    ("改述", "想去看场电影，哪种类型合我的心意", "电影偏好"),
    ("改述", "我种的香草和蔬菜有哪些", "阳台菜园"),
    ("改述", "我通常哪天去水里锻炼", "运动项目"),
    ("多项", "钥匙位置和雨伞位置都告诉我", "钥匙位置", "雨伞位置"),
    ("多项", "宠物叫什么，拿手菜又是什么", "宠物", "拿手菜"),
    ("多项", "周末安排和运动项目有哪些", "周末安排", "运动项目"),
    ("多项", "电影偏好和饮料偏好", "电影偏好", "饮料偏好"),
    ("排除", "别聊宠物，告诉我拿手菜", "拿手菜"),
    ("排除", "不想说生日礼物，只问周末安排", "周末安排"),
    ("排除", "不要提雨伞位置，只需要钥匙位置", "钥匙位置"),
    ("排除", "不说入睡习惯，我想聊聊运动项目", "运动项目"),
    ("留空", "不要聊我的宠物"),
    ("留空", "不提生日礼物了"),
    ("留空", "小提琴放在哪儿"),
    ("留空", "我上小学时的班主任是谁"),
    ("留空", "我最爱听哪一首歌"),
    ("留空", "火车票订好了吗"),
    ("留空", "上次旅行时住的酒店叫什么"),
    ("留空", "忘掉的旧书签在哪"),
]


def evaluate():
    member = {"id": 1, "family": "one", "name": "虚构甲"}
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        db.execute(
            "CREATE TABLE turns(id INTEGER PRIMARY KEY,owner INTEGER,body TEXT,reply TEXT)"
        )
        chat.schema(db)
        knowledge.migrate(db)
        rows = [(1, "钥匙位置", "旧值门口纸盒"), (1, "旧书签", "纸袋里")]
        rows += [(1, k, v) for k, v in F.items()]
        rows += [(2, "宠物", "虚构乙的鹦鹉"), (3, "小提琴", "虚构丙的琴盒")]
        for event, (uid, k, v) in enumerate(rows, 1):
            recall.save(db, uid, k, v, event)
            knowledge.index(db, uid, event)
        recall.manage(db, 1, "忘记：旧书签")
        output = []
        for group, query, *want in CASES:
            start = perf_counter()
            answer = knowledge.select(db, member, query)
            elapsed = (perf_counter() - start) * 1000
            assert all(F.get(k) == v for k, v in answer.items()), (
                "foreign or stale result"
            )
            output.append(
                {
                    "group": group,
                    "query": query,
                    "expected": want,
                    "got": list(answer),
                    "ms": round(elapsed, 3),
                }
            )
        return output


def report(label):
    rows = evaluate()
    correct = sum(set(x["got"]) == set(x["expected"]) for x in rows)
    pos = [x for x in rows if x["expected"]]
    recall5 = sum(
        len(set(x["got"]) & set(x["expected"])) / len(x["expected"]) for x in pos
    ) / len(pos)
    summary = {
        "exact": correct,
        "queries": len(rows),
        "recall5": round(recall5, 4),
        "abstained": sum(not x["got"] for x in rows if not x["expected"]),
        "median_ms": median(x["ms"] for x in rows),
    }
    print(label, summary)
    file = Path(__file__).resolve().parents[2] / "docs" / "验收v28" / (label + ".json")
    file.write_text(
        json.dumps({"summary": summary, "rows": rows}, indent=2, ensure_ascii=False),
        encoding="utf8",
    )


if __name__ == "__main__":
    import sys

    report(sys.argv[1] if len(sys.argv) > 1 else "actual")
