#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# file: scripts/validate_shotlist.py — flova shotlist 机检 17 项（S01–S17），仅标准库
# usage: python validate_shotlist.py <draft.md> [--aspect 9:16] [--quiet]
from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass, field

FAIL, WARN = "FAIL", "WARN"

SHOT_FIELD_ORDER = ["景别", "运镜", "画面内容", "台词"]
BASE_SHOTS = ["大特写", "中近景", "全景", "中景", "近景", "特写", "远景"]

BANNED_AESTHETIC = [
    "瓜子脸", "鹅蛋脸", "锥子脸", "网红脸", "蛇精脸", "尖下巴", "完美脸型", "立体五官",
    "五官立体", "五官精致", "高挺鼻", "杏仁眼", "樱桃小嘴", "樱桃唇", "桃花眼", "丹凤眼",
    "柳叶眉", "剑眉星目", "双眼皮", "欧式大双", "肤白貌美", "肤若凝脂", "明眸皓齿", "唇红齿白",
    "盛世美颜", "颜值爆表", "天使面孔", "魔鬼身材", "绝美", "精致", "高级感", "电影感",
    "少女感", "氛围感",
]

EMOTION_WORDS = [
    "悲伤", "悲痛", "哀伤", "悲恸", "悲凉", "凄凉", "愤怒", "恼怒", "暴怒", "绝望", "震惊",
    "惊愕", "恐惧", "害怕", "惊恐", "委屈", "痛苦", "心碎", "崩溃", "欣喜", "兴奋", "狂喜",
    "失落", "嫉妒", "恨意", "杀意", "压迫感", "紧张", "无助", "愧疚", "羞耻", "不甘", "惊慌",
    "慌乱", "沉重", "沉痛", "煎熬", "屈辱", "轻蔑", "不屑", "嘲讽", "冷冷地", "淡淡地",
]

NEG_BANNED = ["张嘴", "夸张表情", "露齿", "口型循环", "嘴角抖动"]
LIP_ITEMS = ["口型与台词不同步", "嘴型僵硬", "牙齿穿出嘴唇", "下颌错位"]
OFFSCREEN_MARKS = ["画外", "OS", "内心独白", "旁白", "VO"]

NEG_BASE = [
    "模糊", "变形", "扭曲", "多余手指", "缺手指", "融合", "低质量", "低分辨率",
    "未经剧情要求的乱码或错误文字", "无关 logo", "卡通风格", "动画风格", "油画风格",
    "过度曝光", "欠曝光", "自动生成的无关字幕", "背景音乐", "BGM",
]

STRUCT_FIELDS = [
    "negative_prompt", "清晰度与比例", "整体人物站位", "场景时段与光线",
    "角色资产映射", "场景资产映射", "道具资产映射",
]
TEMPLATE_FIELDS = ["设备", "拍摄设备", "仿真人", "解说剧形式"]
PLACEHOLDER_FAIL = ["本轮指定画幅", "场次编号", "角色名（语气", "剧本原台词", "本段实际", "本轮用户提供"]
PLACEHOLDER_WARN = ["...", "人物A", "人物B"]

SCENE_RE = re.compile(r"^##\s+(?P<id>\S.*?)\s+(?P<sec>\d+)\s*秒\s*$")
HEADING_RE = re.compile(r"^##\s+")
SHOT_RE = re.compile(r"^镜头\s*(?P<num>\d+)\s*$")
FIELD_RE = re.compile(r"^【(?P<name>[^】]+)】(?P<rest>.*)$")
RATIO_RE = re.compile(r"(\d{1,2})\s*[:：]\s*(\d{1,2})")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
WORD_RE = re.compile(r"[A-Za-z]+(?:['’][A-Za-z]+)?")
DIGIT_RE = re.compile(r"\d")
SENT_SPLIT_RE = re.compile(r"[。！？!?…]+|\.(?=\s|$)")


@dataclass
class Shot:
    num: int | None
    fields: list = field(default_factory=list)
    extras: list = field(default_factory=list)

    def get(self, name: str) -> str:
        for key, value in self.fields:
            if key == name:
                return value
        return ""


@dataclass
class Block:
    sid: str
    sec: int | None
    heading: str
    text: str = ""
    fields: dict = field(default_factory=dict)
    has_front: bool = False
    has_back: bool = False
    shots: list = field(default_factory=list)


def clean_value(rest: str) -> str:
    value = rest.lstrip()
    if value[:1] in ("：", ":"):
        value = value[1:].lstrip()
    return value.strip()


def parse(text: str):
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    raw_blocks, orphans, cur = [], [], None
    for line in lines:
        if HEADING_RE.match(line):
            m = SCENE_RE.match(line)
            cur = {
                "sid": m.group("id").strip() if m else line.lstrip("# ").strip(),
                "sec": int(m.group("sec")) if m else None,
                "heading": line.strip(),
                "lines": [],
            }
            raw_blocks.append(cur)
        elif cur is not None:
            cur["lines"].append(line)
        elif line.strip():
            orphans.append(line.strip())

    blocks = []
    for raw in raw_blocks:
        block = Block(sid=raw["sid"], sec=raw["sec"], heading=raw["heading"], text="\n".join(raw["lines"]))
        shot_starts = [i for i, ln in enumerate(raw["lines"]) if SHOT_RE.match(ln)]
        pre_lines = raw["lines"][: shot_starts[0]] if shot_starts else raw["lines"]
        for ln in pre_lines:
            m = FIELD_RE.match(ln)
            if m:
                block.fields.setdefault(m.group("name").strip(), clean_value(m.group("rest")))
        block.has_front = any("前置提示词" in ln for ln in pre_lines)
        block.has_back = any("后置提示词" in ln for ln in raw["lines"])
        for k, start in enumerate(shot_starts):
            end = shot_starts[k + 1] if k + 1 < len(shot_starts) else len(raw["lines"])
            num = int(SHOT_RE.match(raw["lines"][start]).group("num"))
            shot = Shot(num=num)
            for ln in raw["lines"][start + 1 : end]:
                if not ln.strip():
                    continue
                m = FIELD_RE.match(ln)
                if m and m.group("name").strip() in SHOT_FIELD_ORDER:
                    shot.fields.append((m.group("name").strip(), clean_value(m.group("rest"))))
                    continue
                if "后置提示词" in ln or (m and m.group("name").strip() in ("角色资产映射", "场景资产映射", "道具资产映射")):
                    break
                shot.extras.append(ln.strip())
            block.shots.append(shot)
        blocks.append(block)
    return blocks, orphans


def speech_seconds(dialogue_value: str) -> float:
    """Lower-bound spoken time: CJK/3.5 + latin words/2.5 + digits/3.5 + 1s per sentence."""
    if not dialogue_value or dialogue_value.startswith("无"):
        return 0.0
    parts = re.split(r"[：:]", dialogue_value, maxsplit=1)
    content = parts[1] if len(parts) > 1 else ""
    content = re.sub(r"[（(][^（）()]*[）)]", "", content)
    cjk = len(CJK_RE.findall(content))
    words = len(WORD_RE.findall(content))
    digits = len(DIGIT_RE.findall(content))
    sentences = sum(1 for seg in SENT_SPLIT_RE.split(content) if CJK_RE.search(seg) or WORD_RE.search(seg) or DIGIT_RE.search(seg))
    return cjk / 3.5 + words / 2.5 + digits / 3.5 + sentences * 1.0


def is_on_screen(dialogue_value: str) -> bool:
    if not dialogue_value or dialogue_value.startswith("无"):
        return False
    return not any(mark in dialogue_value for mark in OFFSCREEN_MARKS)


def validate(text: str, aspect: str = "9:16"):
    aspect = aspect.replace("：", ":").strip()
    m = re.match(r"^(\d{1,2}):(\d{1,2})$", aspect)
    if not m:
        raise SystemExit(f"invalid --aspect: {aspect}")
    tw, th = m.group(1), m.group(2)
    target_pat = re.compile(rf"{int(tw)}\s*[:：]\s*{int(th)}(?!\d)")

    findings = []

    def add(code, level, msg):
        findings.append((code, level, msg))

    blocks, orphans = parse(text)
    if orphans:
        add("S01", FAIL, f"场次标题之前出现无归属内容：{orphans[0][:30]}")
    if not blocks:
        add("S01", FAIL, "未找到任何 `## 场次编号 N秒` 场次标题")
        return findings

    for b in blocks:
        tag = f"场景「{b.sid}」"
        # S01
        if b.sec is None:
            add("S01", FAIL, f"{tag} 标题格式不是 `## 编号 N秒`：{b.heading}")
        else:
            if b.sec > 45:
                add("S01", FAIL, f"{tag} 时长 {b.sec}s 超过 45s 硬上限")
            if b.sec < 5:
                add("S01", WARN, f"{tag} 时长 {b.sec}s 低于 5s（仅原始短场可原样保留）")
        # S02
        n = len(b.shots)
        if n < 1 or n > 18:
            add("S02", FAIL, f"{tag} 镜头数 {n} 不在 1–18 范围")
        # S15
        nums = [s.num for s in b.shots]
        if nums != list(range(1, n + 1)):
            add("S15", FAIL, f"{tag} 镜头编号不连续：{nums}")

        neg = b.fields.get("negative_prompt", "")
        has_onscreen = False
        for idx, s in enumerate(b.shots):
            label = f"{tag} 镜头{s.num if s.num is not None else idx + 1}"
            names = [k for k, _ in s.fields]
            # S03
            if names != SHOT_FIELD_ORDER or s.extras:
                detail = f"字段={names}" + (f" 多余内容={len(s.extras)}行" if s.extras else "")
                add("S03", FAIL, f"{label} 四行不齐或乱序：{detail}")
            jb, yj, hm, tc = s.get("景别"), s.get("运镜"), s.get("画面内容"), s.get("台词")
            # S04
            head = re.split(r"[（(]", jb, maxsplit=1)[0].strip()
            if not any(w in head for w in BASE_SHOTS):
                add("S04", FAIL, f"{label} 景别无合法基础景别词：{jb[:24]}")
            # S05
            for word in BANNED_AESTHETIC:
                if word in jb or word in yj or word in hm:
                    add("S05", FAIL, f"{label} 出现五官/审美禁词「{word}」")
            # S06
            for word in EMOTION_WORDS:
                if word in jb or word in yj or word in hm:
                    add("S06", WARN, f"{label} 抽象情绪词「{word}」→ 改成肌肉级可见信号")
            # S10
            if tc:
                if "【字幕" in tc:
                    add("S10", FAIL, f"{label} 台词行含【字幕】类译文")
                elif not tc.startswith("无"):
                    speaker, sep, content = tc.partition("：")
                    if not sep or not content.strip() or "（" not in speaker or "）" not in speaker:
                        add("S10", FAIL, f"{label} 台词行格式应为 `角色名（语气）：台词`：{tc[:24]}")
            # S16
            if "过肩" in jb:
                if "前景" not in jb or "虚焦" not in jb:
                    add("S16", FAIL, f"{label} 过肩镜景别须注明「前景」「虚焦」：{jb[:30]}")
                if not any(k in hm for k in ("肩", "后脑", "耳侧")):
                    add("S16", FAIL, f"{label} 过肩镜画面内容未写前景肩/后脑/耳侧")
            if is_on_screen(tc):
                has_onscreen = True

        # S07 / S08 / S12
        if neg:
            for word in NEG_BANNED:
                if word in neg:
                    add("S07", FAIL, f"{tag} negative_prompt 出现禁用词「{word}」")
            present = [it for it in LIP_ITEMS if it in neg]
            if has_onscreen:
                missing = [it for it in LIP_ITEMS if it not in neg]
                if missing:
                    add("S08", FAIL, f"{tag} 有画内开口台词，negative 缺口型项：{'、'.join(missing)}")
            else:
                if present:
                    add("S08", WARN, f"{tag} 无画内开口台词，negative 不应带口型四项：{'、'.join(present)}")
                elif any(not s.get("台词").startswith("无") for s in b.shots if s.get("台词")):
                    add("S08", WARN, f"{tag} 纯 OS/画外段，建议 negative 加「口型跟随旁白，下颌随旁白开合」")
            missing_base = [w for w in NEG_BASE if w not in neg]
            if missing_base:
                add("S12", WARN, f"{tag} negative 底座缺：{'、'.join(missing_base)}")
        else:
            add("S08", FAIL, f"{tag} 缺【negative_prompt】")
            add("S12", WARN, f"{tag} 缺 negative 底座")

        # S09
        ratio_line = b.fields.get("清晰度与比例", "")
        device_line = b.fields.get("设备", "")
        if not target_pat.search(ratio_line):
            add("S09", FAIL, f"{tag} 【清晰度与比例】未声明目标画幅 {aspect}")
        if not target_pat.search(device_line):
            add("S09", FAIL, f"{tag} 前置【设备】画幅未声明 {aspect}")
        bad_ratios = sorted({f"{a}:{c}" for a, c in RATIO_RE.findall(b.text) if f"{int(a)}:{int(c)}" != aspect})
        if bad_ratios:
            add("S09", FAIL, f"{tag} 出现非目标画幅比例：{'、'.join(bad_ratios)}")
        if int(tw) < int(th) and "横屏" in b.text:
            add("S09", FAIL, f"{tag} 默认竖屏画幅下出现「横屏」")

        # S11
        total_speech = sum(speech_seconds(s.get("台词")) for s in b.shots)
        if b.sec is not None and total_speech > b.sec + 0.05:
            add("S11", FAIL, f"{tag} 台词发声下界 {total_speech:.1f}s（含每句 1s 余韵）> 场次 {b.sec}s")

        # S13
        for ch in ("{", "}"):
            if ch in b.text:
                add("S13", FAIL, f"{tag} 残留占位符花括号 {ch}")
                break
        for token in PLACEHOLDER_FAIL:
            if token in b.text:
                add("S13", FAIL, f"{tag} 残留未替换占位符「{token}」")
        for token in PLACEHOLDER_WARN:
            if token in b.text:
                add("S13", WARN, f"{tag} 疑似占位内容「{token}」")

        # S14 / S17
        for name in STRUCT_FIELDS:
            if f"【{name}】" not in b.text:
                add("S14", FAIL, f"{tag} 缺字段【{name}】")
        if not b.has_front:
            add("S14", FAIL, f"{tag} 缺「前置提示词」块")
        if not b.has_back:
            add("S14", FAIL, f"{tag} 缺「后置提示词」块")
        for name in TEMPLATE_FIELDS:
            if f"【{name}】" not in b.text:
                add("S17", WARN, f"{tag} 缺模板固定字段【{name}】")

    return findings


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="flova shotlist 机检 17 项")
    ap.add_argument("file", help="UTF-8 草稿 md")
    ap.add_argument("--aspect", default="9:16", help="目标画幅，默认 9:16；用户指定时写用户值")
    ap.add_argument("--quiet", action="store_true", help="只打印汇总")
    args = ap.parse_args()

    with open(args.file, "r", encoding="utf-8-sig") as fh:
        text = fh.read()
    findings = validate(text, args.aspect)

    if not args.quiet:
        for code, level, msg in findings:
            print(f"[{level}] {code} {msg}")

    fails = [f for f in findings if f[1] == FAIL]
    warns = [f for f in findings if f[1] == WARN]
    bad_codes = sorted({f[0] for f in fails})
    print(f"机检汇总：FAIL {len(fails)} 条（涉及 {len(bad_codes)} 项：{'、'.join(bad_codes) if bad_codes else '无'}）· WARN {len(warns)} 条")
    if fails:
        print("RESULT: FAIL — 修到 0 条 FAIL 再交")
        return 1
    print("RESULT: PASS — 17 项机检无 FAIL；WARN 逐条人工确认后进入人检 12 闸门")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
