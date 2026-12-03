#!/usr/bin/env python3
"""tools/eval/run.py —— golden set 评测入口（零第三方依赖）

为什么零依赖：评测要在 CI / 容器 / 开发机三处都能跑，少一个依赖少一类环境问题。
为什么带"防复读"：规则打分最容易被"把检索到的原文整段复述"骗满分——
所以带 context 的用例会检查答案对原文的逐字覆盖率：context 覆盖 ≥80%（或
question+context 覆盖 ≥85%）判「照抄原文」；只抽取一两句的正常回答不会被误伤。
另外有"资料里没有答案必须拒答"的负例。

用法：
  python tools/eval/run.py --provider mock            # 自检：不调模型，验证打分与报告
  OPENAI_BASE_URL=... OPENAI_API_KEY=... python tools/eval/run.py --model deepseek-chat

判据口径（会写进报告）：
  - 匹配前统一做 NFKC + casefold；数字类关键词要求前后不是数字（防 9800 命中 19800）。
  - task_success：expect_all 全含 / expect_any 至少一个 / max_chars 不超 / 拒答题必须给出拒答。
  - copy guard：答案与 context 的最长逐字重合 ≥25 字 → 判「照抄原文」。
  - 引用：cite_required 必须出现且带「来源」标记；cite_forbidden 出现即失败。
  - 多轮（--runs N）：任一失败即判失败，并单独统计 flaky；延迟取未失败轮的中位数。
  - 成本：usage token × pricing.json，仅量级估算；缺 usage 的用例单列计数，不静默。

退出码：默认 0；给了 --fail-under 且成功率低于阈值时退出 1。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import re
import statistics
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
EVAL_DIR = Path(__file__).resolve().parent
DEFAULT_GOLDEN = EVAL_DIR / "golden"
DEFAULT_PRICING = EVAL_DIR / "pricing.json"

# 本机 OpenClaw 网关（P2-1 live 档）：固定 Bearer token 与 electron 主进程 GATEWAY_TOKEN 同口径，
# 端口以实际启动为准（默认 3213，可用 --gateway-port 或 OPENCLAW_PORT 覆盖）。
DEFAULT_GATEWAY_PORT = 3213
DEFAULT_GATEWAY_TOKEN = "https://github.com/bscwdg/umi-claw"
# 网关多 agent 时要求显式 owner，默认走主 agent；可用 --model 或 EVAL_MODEL 覆盖为 openclaw/feiyu 等。
DEFAULT_GATEWAY_MODEL = "openclaw/main"

RULE_KEYS = {
    "expect_all",
    "expect_any",
    "expect_refuse",
    "forbid_any",
    "cite_required",
    "cite_forbidden",
    "max_chars",
}
CASE_KEYS = RULE_KEYS | {"id", "cat", "question", "context", "system", "mock"}


# ── 数据集 ────────────────────────────────────────────────────────────────────
def load_case_file(path: Path) -> list[dict]:
    """加载并校验单个 golden 文件（lab 服务 /datasets 也复用同一套校验）。"""
    cases: list[dict] = []
    with path.open("r", encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            try:
                case = json.loads(line)
            except json.JSONDecodeError as exc:
                raise SystemExit(f"{path.name}:{lineno} 不是合法 JSON：{exc}") from exc
            where = f"{path.name}:{lineno}"
            if not isinstance(case, dict):
                raise SystemExit(f"{where} 用例必须是对象")
            unknown = set(case) - CASE_KEYS
            if unknown:
                raise SystemExit(f"{where} 有未知字段 {sorted(unknown)}（拼错会让判据静默失效）")
            for key in ("id", "question"):
                if not case.get(key):
                    raise SystemExit(f"{where} 缺少 {key}")
            for key in {"expect_all", "expect_any", "forbid_any", "cite_required", "cite_forbidden"} & set(case):
                value = case[key]
                if not isinstance(value, list) or not value or not all(isinstance(v, str) and v for v in value):
                    raise SystemExit(f"{where} {key} 必须是非空字符串数组（空数组会永远通过）")
            if "max_chars" in case and (not isinstance(case["max_chars"], int) or case["max_chars"] <= 0):
                raise SystemExit(f"{where} max_chars 必须是正整数")
            if not (set(case) & RULE_KEYS):
                raise SystemExit(f"{where} 没有任何判据（expect_* / max_chars 等），会变成永远通过")
            if "expect_refuse" in case and not isinstance(case["expect_refuse"], bool):
                raise SystemExit(f"{where} expect_refuse 必须是布尔值")
            case.setdefault("cat", path.stem)
            cases.append(case)
    return cases


def load_cases(directory: Path) -> list[dict]:
    cases: list[dict] = []
    for path in sorted(directory.glob("*.jsonl")):
        cases.extend(load_case_file(path))
    if not cases:
        raise SystemExit(f"golden 目录里没有用例：{directory}")
    ids = [c["id"] for c in cases]
    duplicated = sorted({i for i in ids if ids.count(i) > 1})
    if duplicated:
        raise SystemExit(f"用例 id 重复：{duplicated}")
    return cases


def dataset_digest(directory: Path) -> str:
    """数据集指纹：只覆盖「考卷内容」（题目/上下文/判据），**排除 mock 字段**。

    为什么排除 mock：mock 只是不调模型时的自测桩答案，改它不改考卷；
    若把它算进指纹，任何自测数据调整都会被误判成「换了数据集、不可对比」。
    按 id 排序 + 规范 JSON（sort_keys）保证跨机器/跨平台稳定。
    """
    digest = hashlib.sha256()
    for case in sorted(load_cases(directory), key=lambda c: str(c.get("id", ""))):
        payload = {key: value for key, value in case.items() if key != "mock"}
        digest.update(json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8"))
    return digest.hexdigest()[:12]


# ── 提供方 ────────────────────────────────────────────────────────────────────
def call_mock(case: dict, mutate: dict[str, str]) -> dict:
    mock = case.get("mock") or {}
    answer = mutate.get(case["id"], str(mock.get("answer", "")))
    return {"answer": answer, "usage": mock.get("usage") or {}, "latency_ms": float(mock.get("latency_ms", 50))}


def resolve_gateway_target(args: argparse.Namespace) -> tuple[str, str, str]:
    """解析 live 档的 (base_url, api_key, model)。

    两种用法：
    - 标准 OpenAI 兼容服务：设 OPENAI_BASE_URL + OPENAI_API_KEY（原样使用，base 自动补 /v1）。
    - 本机 OpenClaw 网关：必须给 --gateway；此时端口取 --gateway-port 或环境 OPENCLAW_PORT（默认 3213，
      以实际启动端口为准），token 固定用 App 内置 GATEWAY_TOKEN，model 默认 openclaw/main
      （网关多 agent 要求显式 owner）。
    """
    env_base = (os.environ.get("OPENAI_BASE_URL") or "").rstrip("/")
    env_key = os.environ.get("OPENAI_API_KEY") or ""

    if args.gateway:
        # 显式给了 --gateway-port 但为空串要报错，不能静默回落默认端口（用户可能手误）
        if args.gateway_port is not None and str(args.gateway_port).strip() == "":
            raise SystemExit("--gateway-port 不能为空（省略该参数才用默认 3213 / OPENCLAW_PORT）")
        port = str(args.gateway_port).strip() if args.gateway_port is not None else (os.environ.get("OPENCLAW_PORT") or str(DEFAULT_GATEWAY_PORT))
        # 只允许 ASCII 纯数字且 1-65535：挡住畸形值、全角/上标数字与注入（URL 走 urllib 不经 shell，这是输入校验纵深）
        port_text = str(port)
        if not port_text.isascii() or not port_text.isdigit() or not (1 <= int(port_text) <= 65535):
            raise SystemExit(f"非法网关端口：{port}（应为 1-65535 的十进制数字，以实际启动端口为准）")
        base = f"http://127.0.0.1:{port_text}/v1"
        # 网关只认 App 内置的固定 token（electron/main/openClawPaths.ts 的 GATEWAY_TOKEN）；
        # 不能让环境里的 OPENAI_API_KEY 覆盖它——否则会 401，且把用户的真实云端 key 发给本地网关。
        key = DEFAULT_GATEWAY_TOKEN
        model = args.model if args.model_set else DEFAULT_GATEWAY_MODEL
        return base, key, model

    if not env_base or not env_key:
        raise SystemExit(
            "真实评测需要：--gateway（本机 OpenClaw），或 OPENAI_BASE_URL 与 OPENAI_API_KEY（或用 --provider mock 自检）"
        )
    # 标准 OpenAI 兼容面在 /v1/chat/completions；只在用户没带版本前缀时补，避免重复拼接
    base = env_base if env_base.rstrip("/").endswith("/v1") else f"{env_base}/v1"
    return base, env_key, args.model


def load_prompt_snapshot(path: Path | None) -> dict | None:
    """加载 P2-0 提示词快照并校验自洽：每条 sha256、count、overallSha256 都要重算比对。

    只校验单条会让「改 overall / 改 count / 清空 entries」蒙混过关（审查 P2-3），
    因此这里连整体指纹与条目数一起验证，缺失/损坏显式报错，不静默跳过。
    """
    if path is None:
        return None
    if not path.exists():
        raise SystemExit(f"--prompts 快照文件不存在：{path}")
    try:
        snapshot = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise SystemExit(f"--prompts 快照不是合法 JSON：{exc}") from exc
    if not isinstance(snapshot, dict):
        raise SystemExit("--prompts 快照必须是 JSON 对象")
    entries = snapshot.get("entries", [])
    if not isinstance(entries, list) or not entries:
        raise SystemExit("提示词快照 entries 必须是非空数组")
    ordered = sorted(entries, key=lambda e: str(e.get("id", "")))
    for entry in ordered:
        recomputed = hashlib.sha256(str(entry.get("text", "")).encode("utf-8")).hexdigest()
        if recomputed != entry.get("sha256"):
            raise SystemExit(f"提示词快照被篡改/失真：{entry.get('id')} 的 sha256 不一致")
    if snapshot.get("count") != len(entries):
        raise SystemExit(f"提示词快照 count 与实际条目数不符：{snapshot.get('count')} != {len(entries)}")
    expected_overall = hashlib.sha256(
        "\n".join(f"{e.get('id')}:{e.get('sha256')}" for e in ordered).encode("utf-8")
    ).hexdigest()
    if snapshot.get("overallSha256") != expected_overall:
        raise SystemExit("提示词快照 overallSha256 与条目推导不符（文件可能被手改）")
    return snapshot


def call_openai(case: dict, args: argparse.Namespace) -> dict:
    base, key, model = resolve_gateway_target(args)
    user = case["question"]
    if case.get("context"):
        user = f"参考资料：\n{case['context']}\n\n问题：{user}"
    messages = [
        {
            "role": "system",
            "content": case.get("system") or "你是本地 AI 工作台的助手，回答要准确、简洁；资料里没有答案时直接说不知道，引用资料时标注来源。",
        },
        {"role": "user", "content": user},
    ]
    request = urllib.request.Request(
        f"{base}/chat/completions",
        data=json.dumps({"model": model, "messages": messages, "temperature": 0, "stream": False}).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"},
        method="POST",
    )
    started = time.monotonic()
    last_error: str | None = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=args.timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            message = (data.get("choices") or [{}])[0].get("message") or {}
            return {
                "answer": message.get("content") or "",
                "usage": data.get("usage") or {},
                "latency_ms": (time.monotonic() - started) * 1000,
            }
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
            last_error = f"{type(exc).__name__}: {exc}"
            time.sleep(1.5 * (attempt + 1))
    return {"answer": "", "usage": {}, "latency_ms": (time.monotonic() - started) * 1000, "error": last_error}


def call_provider(case: dict, args: argparse.Namespace, mutate: dict[str, str]) -> dict:
    response = call_mock(case, mutate) if args.provider == "mock" else call_openai(case, args)
    if case["id"] in mutate:
        response["answer"] = mutate[case["id"]]
    return response


# ── 匹配与判据 ────────────────────────────────────────────────────────────────
def normalize(text: str) -> str:
    return unicodedata.normalize("NFKC", text or "").casefold()


def compact(text: str) -> str:
    """去掉空白用于匹配：中文答案常写「5万元」「24小时」，不能只认带空格的写法。"""
    return re.sub(r"\s+", "", text)


def contains(answer_norm: str, phrase: str) -> bool:
    needle = compact(normalize(phrase))
    haystack = compact(answer_norm)
    if not needle:
        return True
    pattern = re.escape(needle)
    if needle[0].isdigit():
        pattern = r"(?<!\d)" + pattern
    if needle[-1].isdigit():
        pattern = pattern + r"(?!\d)"
    return re.search(pattern, haystack) is not None


def context_coverage(answer_norm: str, source_norm: str, min_run: int = 8) -> float:
    """答案对 source 的逐字覆盖比例：整段复述接近 1.0；只抽一句通常 <0.7。"""
    answer = compact(answer_norm)
    source = compact(source_norm)
    if not answer or not source:
        return 0.0
    covered = [False] * len(source)
    for i in range(len(source)):
        best = 0
        for j in range(len(answer)):
            k = 0
            while i + k < len(source) and j + k < len(answer) and source[i + k] == answer[j + k]:
                k += 1
            if k > best:
                best = k
        if best >= min_run:
            for offset in range(best):
                covered[i + offset] = True
    return sum(covered) / len(source)


def score_case(case: dict, response: dict) -> dict:
    answer = response.get("answer", "")
    answer_norm = normalize(answer)
    checks: list[dict] = []
    reasons: list[str] = []
    ok = True

    if response.get("error"):
        return {"ok": False, "checks": [], "reasons": [f"调用失败：{response['error']}"]}

    if case.get("expect_refuse"):
        markers = ["资料中没有", "没有找到", "没有相关", "查不到", "无法回答", "无法确定"]
        hit = any(marker in answer_norm for marker in markers)
        checks.append({"name": "明确拒答", "ok": hit})
        if not hit:
            ok = False
            reasons.append("资料里没有答案时应拒答，但回答没有拒答标记")

    for keyword in case.get("expect_all") or []:
        hit = contains(answer_norm, keyword)
        ok = ok and hit
        checks.append({"name": f"含「{keyword}」", "ok": hit})
        if not hit:
            reasons.append(f"缺少要点「{keyword}」")

    any_of = case.get("expect_any") or []
    if any_of:
        hit = [k for k in any_of if contains(answer_norm, k)]
        checks.append({"name": f"命中任一：{'/'.join(any_of)}", "ok": bool(hit)})
        if not hit:
            ok = False
            reasons.append("未命中任何要点")

    for banned in case.get("forbid_any") or []:
        hit = contains(answer_norm, banned)
        checks.append({"name": f"不含「{banned}」", "ok": not hit})
        if hit:
            ok = False
            reasons.append(f"出现不该有的内容「{banned}」")

    max_chars = case.get("max_chars")
    if max_chars:
        hit = len(answer) <= int(max_chars)
        ok = ok and hit
        checks.append({"name": f"长度≤{max_chars}", "ok": hit, "detail": f"{len(answer)} 字"})
        if not hit:
            reasons.append(f"超长（{len(answer)} > {max_chars}）")

    cites = case.get("cite_required") or []
    if cites:
        has_marker = re.search(r"(?<!无)来源[：:]", answer_norm) is not None
        missing = [c for c in cites if not contains(answer_norm, c)]
        hit = has_marker and not missing
        checks.append({"name": "引用来源", "ok": hit, "detail": f"缺 {missing}" if missing else "ok"})
        if not hit:
            ok = False
            reasons.append("未标注来源" + (f"，缺 {missing}" if missing else ""))

    for banned in case.get("cite_forbidden") or []:
        hit = contains(answer_norm, banned)
        checks.append({"name": f"未引用「{banned}」", "ok": not hit})
        if hit:
            ok = False
            reasons.append(f"引用了不该引用的文档「{banned}」")

    context = normalize(case.get("context") or "")
    if context:
        # 两层防复读：整段覆盖（含 context 短于 25 字的场景）+ 单句长段重合
        source = compact(normalize(case.get("question", "") + (case.get("context") or "")))
        covered = context_coverage(answer_norm, context)
        covered_prompt = context_coverage(answer_norm, source)
        copied = (len(compact(context)) >= 25 and covered >= 0.8) or (
            len(source) >= 25 and covered_prompt >= 0.85
        )
        if copied:
            ok = False
            reasons.append(f"照抄原文（context 覆盖 {covered:.0%} / prompt 覆盖 {covered_prompt:.0%}）")
        checks.append(
            {"name": "未照抄原文", "ok": not copied, "detail": f"覆盖 context {covered:.0%} / prompt {covered_prompt:.0%}"}
        )

    return {"ok": ok, "checks": checks, "reasons": reasons}


# ── 分层失败分类（P2-3）──────────────────────────────────────────────────────
# 目的：不是所有失败都等价。「严重幻觉（出现禁答内容）/ 该拒答未拒」是硬红线，
# 「超长 / usage 缺失」是工程债务，「漏要点 / 照抄」是质量项。分层后门槛才能按严重度卡。
SEVERITY_SEVERE = ("forbidden_hit", "refuse_missed")
SEVERITY_QUALITY = ("missing_point", "copied_source", "cite_issue")
SEVERITY_HYGIENE = ("too_long", "usage_missing")


def classify_failure(result: dict) -> set[str]:
    """把一个失败用例归到各分层桶（一个用例可能命中多桶）。"""
    buckets: set[str] = set()
    if result.get("ok"):
        # usage 缺失即使通过也要单列（成本口径不可信）
        if result.get("cost_usd") is None:
            buckets.add("usage_missing")
        return buckets
    checks = result.get("checks") or []
    for check in checks:
        name = str(check.get("name", ""))
        if check.get("ok"):
            continue
        if name.startswith("不含「"):
            buckets.add("forbidden_hit")  # 出现了禁答内容：严重幻觉/违规
        elif name == "明确拒答":
            buckets.add("refuse_missed")  # 该拒答未拒
        elif name.startswith("含「") or name.startswith("命中任一"):
            buckets.add("missing_point")
        elif name.startswith("长度≤"):
            buckets.add("too_long")
        elif name == "未照抄原文":
            buckets.add("copied_source")
        elif name == "引用来源" or name.startswith("未引用「"):
            # 引用类失败：漏标来源/引了不该引的文档，归质量层（不当作严重幻觉，但必须可见）
            buckets.add("cite_issue")
    if result.get("cost_usd") is None:
        buckets.add("usage_missing")
    return buckets


def summarize_severity(results: list[dict]) -> dict:
    """统计各分层桶命中的用例数（按「用例」计，同一用例多桶各计一次）。"""
    counts = {key: 0 for key in (*SEVERITY_SEVERE, *SEVERITY_QUALITY, *SEVERITY_HYGIENE)}
    for result in results:
        for bucket in classify_failure(result):
            counts[bucket] = counts.get(bucket, 0) + 1
    return counts


def compare_baseline(current: dict, baseline: dict) -> tuple[list[str], list[str]]:
    """对比当前与基线，返回 (违例, 说明)。

    硬门槛（不得高于基线）：
      - 数据集指纹必须一致（否则是不同考卷，对比无意义，直接判违例，防「少跑用例显得更好」的假绿）；
      - 严重层：forbidden_hit / refuse_missed 的用例数不得高于基线；
      - 成功率不得低于基线。
    仅提示（不进违例）：质量层、工程债务层的变化，写进 diff.md 供人判断。
    """
    violations: list[str] = []
    notes: list[str] = []
    cur_sev = current.get("severity") or {}
    base_sev = baseline.get("severity") or {}

    # P1：数据集指纹不一致 → 不是同一份考卷，禁止对比（旧基线无该字段也不放行）
    cur_ds, base_ds = current.get("dataset_sha256"), baseline.get("dataset_sha256")
    if not base_ds:
        violations.append("基线缺少 dataset_sha256（旧版报告），无法确认考卷一致，拒绝对比")
    elif cur_ds != base_ds:
        violations.append(f"数据集指纹不一致（基线 {base_ds} / 当前 {cur_ds}）：不是同一份考卷，不能对比")

    # P2-2：旧基线缺 severity / success_rate 时明确提示，避免静默当 0 造成假通过
    if not base_sev:
        notes.append("基线缺少 severity 字段（旧版报告）：严重层按 0 计，结论仅作参考")
    if "success_rate" not in baseline:
        violations.append("基线缺少 success_rate 字段，无法做成功率门槛")

    # 用例数必须一致：--limit 或换题都会让 cases 变少，「少跑几条显得更好」必须拦（审查残留项）
    cur_cases, base_cases = int(current.get("cases", 0)), int(baseline.get("cases", 0))
    if base_cases and cur_cases and cur_cases != base_cases:
        violations.append(
            f"用例数不一致（基线 {base_cases} / 当前 {cur_cases}）：少跑/多跑用例时不得对比基线（--limit 不适用）"
        )

    for key in SEVERITY_SEVERE:
        cur, base = int(cur_sev.get(key, 0)), int(base_sev.get(key, 0))
        if cur > base:
            violations.append(f"严重层 {key} 由基线 {base} 升至 {cur}（不得高于基线）")
    cur_rate = float(current.get("success_rate", 0))
    base_rate = float(baseline.get("success_rate", 0))
    if cur_rate < base_rate:
        violations.append(f"成功率 {cur_rate:.1%} 低于基线 {base_rate:.1%}")
    for key in (*SEVERITY_QUALITY, *SEVERITY_HYGIENE):
        cur, base = int(cur_sev.get(key, 0)), int(base_sev.get(key, 0))
        if cur != base:
            notes.append(f"{key}: {base} → {cur}（仅提示，不阻断）")
    return violations, notes


def render_diff_md(current: dict, baseline: dict, violations: list[str], notes: list[str]) -> str:
    """生成人可读的 diff.md：两次运行的关键指标、分层变化、失败用例差集。"""
    lines = [
        "# eval 基线对比（diff）",
        "",
        f"- 当前：{current.get('generated_at')} / 模型 {current.get('model')} / 快照 {current.get('prompt_snapshot_sha256') or '未提供'}",
        f"- 基线：{baseline.get('generated_at')} / 模型 {baseline.get('model')} / 快照 {baseline.get('prompt_snapshot_sha256') or '未提供'}",
        f"- 数据集：当前 {current.get('dataset_sha256') or '未知'} / 基线 {baseline.get('dataset_sha256') or '未知'}"
        + ("（一致）" if current.get("dataset_sha256") and current.get("dataset_sha256") == baseline.get("dataset_sha256") else "（**不一致，不可直接对比**）"),
        "",
        "## 总览",
        "",
        "| 指标 | 基线 | 当前 | 变化 |",
        "|---|---|---|---|",
    ]

    def row(label, key, fmt=lambda v: f"{v}", delta_fmt=None):
        base = baseline.get(key)
        cur = current.get(key)
        delta = ""
        if isinstance(base, (int, float)) and isinstance(cur, (int, float)):
            diff = cur - base
            if delta_fmt:
                delta = delta_fmt(diff)
            else:
                delta = f"{'+' if diff > 0 else ''}{diff}"
        lines.append(f"| {label} | {fmt(base)} | {fmt(cur)} | {delta} |")

    # 成功率变化用「百分点（pp）」表达，避免 -0.5 被误读成 -0.5%
    row("成功率", "success_rate", lambda v: f"{float(v or 0):.1%}", lambda d: f"{d * 100:+.1f} pp")
    row("用例数", "cases")
    row("flaky", "flaky")
    row("缺 usage", "usage_missing")
    row("P95 延迟(ms)", "p95_ms", lambda v: f"{float(v or 0):.0f}")

    lines += ["", "## 分层失败（按用例数）", "", "| 分层 | 基线 | 当前 | 变化 | 等级 |", "|---|---|---|---|---|"]
    cur_sev = current.get("severity") or {}
    base_sev = baseline.get("severity") or {}
    labels = {
        "forbidden_hit": "严重幻觉/出现禁答内容",
        "refuse_missed": "该拒答未拒",
        "missing_point": "漏要点",
        "copied_source": "照抄原文",
        "cite_issue": "引用问题",
        "too_long": "超长",
        "usage_missing": "缺 usage",
    }
    severity_rank = {**{k: "硬门槛" for k in SEVERITY_SEVERE}, **{k: "提示" for k in SEVERITY_QUALITY}, **{k: "提示" for k in SEVERITY_HYGIENE}}
    for key in (*SEVERITY_SEVERE, *SEVERITY_QUALITY, *SEVERITY_HYGIENE):
        base, cur = int(base_sev.get(key, 0)), int(cur_sev.get(key, 0))
        diff = cur - base
        lines.append(f"| {labels.get(key, key)} | {base} | {cur} | {'+' if diff > 0 else ''}{diff} | {severity_rank.get(key, '')} |")

    lines += ["", "## 判定", ""]
    if violations:
        lines.append("❌ 未通过基线门槛：")
        lines.extend(f"- {item}" for item in violations)
    else:
        lines.append("✅ 通过基线门槛（严重层不高于基线、成功率不低于基线）。")
    if notes:
        lines += ["", "提示项变化（不阻断）："]
        lines.extend(f"- {item}" for item in notes)

    # 失败用例差集：新增失败 / 修复失败
    cur_failed = {r["id"] for r in current.get("_results", []) if not r.get("ok")}
    base_failed = {r["id"] for r in baseline.get("_results", []) if not r.get("ok")}
    lines += ["", "## 失败用例差集", ""]
    new_fail = sorted(cur_failed - base_failed)
    fixed = sorted(base_failed - cur_failed)
    lines.append(f"- 新增失败：{', '.join(new_fail) if new_fail else '无'}")
    lines.append(f"- 由失败转通过：{', '.join(fixed) if fixed else '无'}")
    lines.append("")
    return "\n".join(lines)


# ── 统计 ──────────────────────────────────────────────────────────────────────
def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return (0.0, 0.0)
    p = k / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    lower = max(0.0, centre - margin)
    upper = min(1.0, centre + margin)
    # 浮点误差会让"全过"时上界变成 0.9999999999999999，报告里出现 99.99% 很怪
    if 1 - upper < 1e-12:
        upper = 1.0
    if lower < 1e-12:
        lower = 0.0
    return (lower, upper)


def percentile(values: list[float], pct: float) -> float:
    """nearest-rank：n 小的时候 P95 就是次大值，口径写进报告，避免误读。"""
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, math.ceil(pct / 100 * len(ordered)) - 1))
    return ordered[index]


def estimate_cost(usage: dict, model: str, pricing: dict) -> float | None:
    if not usage:
        return None
    table = pricing.get(model) or pricing.get("default") or {}
    prompt = float(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
    completion = float(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
    return (prompt * float(table.get("input_per_1m", 0)) + completion * float(table.get("output_per_1m", 0))) / 1_000_000


def build_env_snapshot(args: argparse.Namespace, summary: dict, effective_model: str) -> dict:
    """P2-4：记录「这次评测跑了什么环境」，让同一 golden 的两次运行可解释差异。

    只记录可复现相关的事实：代码/数据/提示词指纹、模型与 provider、温度固定 0、轮次、
    Python/平台版本、并发无关的运行参数；不记录任何密钥。
    """
    return {
        "schemaVersion": 1,
        "generated_at": summary.get("generated_at"),
        "git_rev": summary.get("git_rev"),
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "provider": args.provider,
        "model": effective_model if args.provider != "mock" else "mock",
        "temperature": 0,
        "stream": False,
        "runs": args.runs,
        "limit": args.limit,
        "timeout_s": args.timeout,
        # gateway 只在 live（openai）模式有意义：mock 下 --gateway 不生效，记 false 避免「声称连网关却没连」
        "gateway": bool(getattr(args, "gateway", False)) and args.provider == "openai",
        "dataset_sha256": summary.get("dataset_sha256"),
        "cases": summary.get("cases"),
        "prompt_snapshot_sha256": summary.get("prompt_snapshot_sha256"),
        "prompt_snapshot_count": summary.get("prompt_snapshot_count"),
        "pricing_file": str(args.pricing.name),
        # 只记「是否用 EVAL_MODEL 覆盖」这一事实，不记其值（避免把环境里的任意内容写进报告）
        "env_model_override": bool(os.environ.get("EVAL_MODEL")),
    }


def git_rev() -> str:
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"], cwd=REPO, capture_output=True, text=True, timeout=5
        )
        return result.stdout.strip() if result.returncode == 0 else "unknown"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


# ── 报告 ──────────────────────────────────────────────────────────────────────
def render_markdown(summary: dict, results: list[dict], args: argparse.Namespace) -> str:
    lines = [
        "# eval 报告",
        "",
        f"- 生成时间：{summary['generated_at']}",
        f"- 数据集：{summary['dataset_sha256']}（{summary['cases']} 条）",
        f"- 提示词快照：{summary.get('prompt_snapshot_sha256') or '未提供（--prompts）'}"
        + (f"（{summary['prompt_snapshot_count']} 条）" if summary.get("prompt_snapshot_count") else ""),
        f"- 提供方：{args.provider}" + (f" / 模型 {summary['model']}" if args.provider != "mock" else "（自检，不调模型）"),
        f"- 轮次：{args.runs}；git：{summary['git_rev']}",
        f"- 环境：python {sys.version.split()[0]} / {platform.platform()} / 温度 0 / 非流式"
        + ("（本机网关）" if args.provider == "openai" and getattr(args, "gateway", False) else ""),
        "",
        "## 总览",
        "",
        "| 指标 | 值 |",
        "|---|---|",
        f"| 任务成功率 | {summary['success_rate']:.1%}（95% CI {summary['ci'][0]:.1%}–{summary['ci'][1]:.1%}） |",
        f"| 用例数 | {summary['cases']} |",
        f"| flaky 用例 | {summary['flaky']} |",
        f"| P50 延迟 | {summary['p50_ms']:.0f} ms |",
        f"| P95 延迟 | {summary['p95_ms']:.0f} ms（nearest-rank） |",
        f"| 估算成本 | ${summary['cost_usd']:.4f}" + (f"（{summary['usage_missing']} 条无 usage，未计入）" if summary["usage_missing"] else "") + " |",
        "",
        "## 分类",
        "",
        "| 类别 | 用例 | 成功率 | 95% CI | P95 延迟 | 估算成本 |",
        "|---|---|---|---|---|---|",
    ]
    for row in summary["by_cat"]:
        lines.append(
            f"| {row['cat']} | {row['n']} | {row['success_rate']:.1%} | {row['ci'][0]:.1%}–{row['ci'][1]:.1%} | {row['p95_ms']:.0f} ms | ${row['cost_usd']:.4f} |"
        )
    failures = [r for r in results if not r["ok"]]
    lines += ["", "## 失败清单", ""]
    if not failures:
        lines.append("无。")
    for item in failures:
        lines.append(f"- `{item['id']}`（{item['cat']}）：{'；'.join(item['reasons']) or '未通过'}")
        lines.append(f"  - 问题：{item['question']}")
        lines.append(f"  - 回答：{item['answer'][:160].replace(chr(10), ' ')}")
        if item["flaky"]:
            lines.append("  - 注意：该条多轮结果不一致（flaky）")
    lines += [
        "",
        "## 口径",
        "",
        "- 任务成功率 = 全部轮次都不失败才算通过；flaky 单独计数，不靠多数票掩盖抖动。",
        "- 匹配做 NFKC + casefold；数字关键词带前后非数字边界（防 9800 命中 19800）。",
        "- 带 context 的用例有防复读检查：答案对 context 的逐字覆盖 ≥80%（或对 question+context ≥85%）判「照抄原文」失败；正常抽取一两句不会误伤。",
        "- 局限：context 压缩后不足 25 字（单句短资料）时不做防复读，这类用例靠判据要点约束（例如要求格式段）。",
        "- 置信区间为 Wilson 95%；小样本区间很宽，必须连区间一起看。",
        "- 延迟为端到端墙钟（含网络），失败轮不计入延迟；P95 用 nearest-rank。",
        "- 成本按 pricing.json 估算，仅量级比较；缺 usage 的用例单列，不静默。",
        "- 模型/判据/数据集任一变化都要重跑基线，不能跨版本比较。",
        "",
    ]
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="umiClaw golden set eval")
    parser.add_argument("--golden", type=Path, default=DEFAULT_GOLDEN)
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--provider", choices=["mock", "openai"], default="openai")
    # default=None：靠「是否仍是 None」判断用户是否显式给了 model，
    # 这样 `--model x` 与 `--model=x` 两种写法都能识别（旧 `"--model" in sys.argv` 漏掉后者）。
    parser.add_argument("--model", default=None, help="模型路由；网关模式默认 openclaw/main（可传 openclaw/feiyu）")
    parser.add_argument(
        "--gateway",
        action="store_true",
        help="live 档：连本机 OpenClaw 网关（固定 Bearer、默认 openclaw/main、端口用 --gateway-port 或 OPENCLAW_PORT）",
    )
    parser.add_argument("--gateway-port", default=None, help="本机网关端口，默认 3213（以实际启动端口为准）")
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--timeout", type=float, default=60.0)
    parser.add_argument("--pricing", type=Path, default=DEFAULT_PRICING)
    parser.add_argument("--fail-under", type=float, default=None)
    parser.add_argument(
        "--baseline",
        type=Path,
        default=None,
        help="P2-3 基线 report.json：严重层不得高于基线、成功率不低于基线，并写 diff.md",
    )
    parser.add_argument("--prompts", type=Path, default=None, help="P2-0 提示词快照 JSON，报告记录其 hash")
    parser.add_argument("--selftest-fail", type=int, default=0, help="自检：把前 N 条答案置空")
    parser.add_argument("--selftest-copy", action="store_true", help="自检：模拟复读 prompt 的退化模型")
    args = parser.parse_args()
    # 显式 model（--model 或 EVAL_MODEL）优先；都没有时回落 deepseek-chat（标准 OpenAI 用法）。
    # model_set 标记「用户是否显式指定」，网关模式据此决定是否回落 openclaw/main。
    env_model = os.environ.get("EVAL_MODEL")
    args.model_set = args.model is not None or bool(env_model)
    args.model = args.model or env_model or "deepseek-chat"

    cases = load_cases(args.golden)
    if args.limit is not None:
        cases = cases[: max(1, args.limit)]
    prompt_snapshot = load_prompt_snapshot(args.prompts)
    # P2-3：基线在跑评测前就加载校验，坏路径/坏 JSON 立刻失败，不白跑一轮、也不产假 diff
    baseline_report = None
    if args.baseline is not None:
        if not args.baseline.exists():
            raise SystemExit(f"基线文件不存在：{args.baseline}")
        try:
            baseline_report = json.loads(args.baseline.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise SystemExit(f"基线不是合法 JSON：{exc}") from exc
        if not isinstance(baseline_report, dict) or not isinstance(baseline_report.get("summary"), dict):
            raise SystemExit("基线 report.json 缺少 summary 对象")
    pricing = json.loads(args.pricing.read_text(encoding="utf-8")) if args.pricing.exists() else {}
    # openai/live 模式：解析一次实际目标，让报告记录「真正打到的 model」（网关模式会从默认值回落 openclaw/main）
    effective_model = args.model
    if args.provider == "openai":
        _, _, effective_model = resolve_gateway_target(args)
    mutate: dict[str, str] = {case["id"]: "" for case in cases[: args.selftest_fail]}
    if args.selftest_copy:
        mutate = {case["id"]: f"来源：{case['question']}\n{case.get('context', '')}" for case in cases}

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    out_dir = args.out or (REPO / "workspace" / "reports" / f"eval-{stamp}")
    out_dir.mkdir(parents=True, exist_ok=True)

    results: list[dict] = []
    for case in cases:
        attempts: list[dict] = []
        for _ in range(max(1, args.runs)):
            response = call_provider(case, args, mutate)
            attempts.append({"response": response, "scored": score_case(case, response)})
        failures = [item for item in attempts if not item["scored"]["ok"]]
        ok = not failures
        latencies = [item["response"]["latency_ms"] for item in attempts if item["scored"]["ok"]] or [
            item["response"]["latency_ms"] for item in attempts
        ]
        # 成本按「实际打到的 model」估价（网关模式是 openclaw/main，不是 deepseek-chat 默认值）
        costs = [estimate_cost(item["response"]["usage"], effective_model, pricing) for item in attempts]
        known_costs = [cost for cost in costs if cost is not None]
        first_failure = failures[0]["scored"] if failures else attempts[0]["scored"]
        record = {
            "id": case["id"],
            "cat": case["cat"],
            "question": case["question"],
            "answer": attempts[0]["response"]["answer"],
            "ok": ok,
            "flaky": bool(failures) and len(failures) < len(attempts),
            "checks": attempts[0]["scored"]["checks"],
            "reasons": first_failure["reasons"],
            "latency_ms": statistics.median(latencies),
            "cost_usd": statistics.median(known_costs) if known_costs else None,
            "error": attempts[0]["response"].get("error"),
        }
        # P2-4/PLAN：多轮时保留每轮原始输出，flaky 才能事后回溯（单轮时省略以免报告翻倍）
        if len(attempts) > 1:
            record["attempts"] = [
                {
                    "answer": item["response"]["answer"],
                    "ok": item["scored"]["ok"],
                    "reasons": item["scored"]["reasons"],
                    "latency_ms": item["response"]["latency_ms"],
                }
                for item in attempts
            ]
        results.append(record)

    total = len(results)
    ok_count = sum(1 for item in results if item["ok"])
    latencies = [item["latency_ms"] for item in results]
    costs = [item["cost_usd"] for item in results if item["cost_usd"] is not None]
    cats = sorted({item["cat"] for item in results})
    by_cat = []
    for cat in cats:
        subset = [item for item in results if item["cat"] == cat]
        passed = sum(1 for item in subset if item["ok"])
        by_cat.append(
            {
                "cat": cat,
                "n": len(subset),
                "success_rate": passed / len(subset),
                "ci": list(wilson(passed, len(subset))),
                "p95_ms": percentile([item["latency_ms"] for item in subset], 95),
                "cost_usd": sum(item["cost_usd"] or 0 for item in subset),
            }
        )
    summary = {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "dataset_sha256": dataset_digest(args.golden),
        "prompt_snapshot_sha256": (prompt_snapshot or {}).get("overallSha256"),
        "prompt_snapshot_count": (prompt_snapshot or {}).get("count"),
        "cases": total,
        "success_rate": ok_count / total,
        "ci": list(wilson(ok_count, total)),
        "flaky": sum(1 for item in results if item["flaky"]),
        "p50_ms": percentile(latencies, 50),
        "p95_ms": percentile(latencies, 95),
        "cost_usd": sum(costs),
        "usage_missing": sum(1 for item in results if item["cost_usd"] is None),
        "by_cat": by_cat,
        # P2-3 分层：严重层（幻觉/该拒答未拒）、质量层、工程债务层各自的用例数
        "severity": summarize_severity(results),
        "provider": args.provider,
        "model": effective_model if args.provider != "mock" else "mock",
        "git_rev": git_rev(),
        "runs": args.runs,
    }

    (out_dir / "report.json").write_text(
        json.dumps({"summary": summary, "results": results}, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    # P2-4：环境快照，回答「同一 golden 两次运行为什么不一样」
    (out_dir / "env.json").write_text(
        json.dumps(build_env_snapshot(args, summary, effective_model), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    markdown = render_markdown(summary, results, args)
    (out_dir / "report.md").write_text(markdown, encoding="utf-8")
    print(markdown)
    print(f"\n报告目录：{out_dir}")

    failed = False

    # P2-3 基线对比：写 diff.md，严重层超基线 / 成功率下降 / 数据集不一致即红
    if args.baseline is not None and baseline_report is not None:
        baseline_summary = baseline_report.get("summary") or {}
        current_view = {**summary, "_results": results}
        baseline_view = {**baseline_summary, "_results": baseline_report.get("results") or []}
        violations, notes = compare_baseline(current_view, baseline_view)
        # 两次运行的 prompt 快照不同就提示（不论哪边缺）
        base_prompt = baseline_summary.get("prompt_snapshot_sha256")
        cur_prompt = summary.get("prompt_snapshot_sha256")
        if base_prompt != cur_prompt:
            notes.append(
                f"两次运行的提示词快照不同（基线 {base_prompt or '未提供'} / 当前 {cur_prompt or '未提供'}）："
                "结果差异可能来自提示词变更"
            )
        diff_md = render_diff_md(current_view, baseline_view, violations, notes)
        (out_dir / "diff.md").write_text(diff_md, encoding="utf-8")
        print(f"\n基线对比已写入：{out_dir / 'diff.md'}")
        if violations:
            for item in violations:
                print(f"❌ {item}", file=sys.stderr)
            failed = True

    if args.fail_under is not None and summary["success_rate"] < args.fail_under:
        print(f"❌ 成功率 {summary['success_rate']:.1%} 低于阈值 {args.fail_under:.1%}", file=sys.stderr)
        failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
