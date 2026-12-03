"""实验室服务核心逻辑（纯函数，零第三方依赖）。

为什么单独拆出来：FastAPI 只负责 HTTP/校验；数据集发现、命令拼装、报告摘要这些
逻辑要能被 stdlib unittest 直接测（本机/CI 不装 fastapi 也能验收）。

边界：
- 只读仓库里的 tools/eval（golden + harness），不写业务数据；
- 评测命令只允许 mock provider（真实模型要 key，由 CI 的 eval workflow 跑，不走服务）；
- 报告摘要只暴露白名单字段（不外传逐条答案/成本明细之外的隐私）。
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from functools import lru_cache
from pathlib import Path
from typing import Any

SERVICE_DIR = Path(__file__).resolve().parent
REPO_ROOT = SERVICE_DIR.parents[1]
EVAL_ROOT = REPO_ROOT / "tools" / "eval"
DEFAULT_GOLDEN_DIR = EVAL_ROOT / "golden"
DEFAULT_GOLDEN = DEFAULT_GOLDEN_DIR  # run.py 的 --golden 是"目录"（会 glob 目录下所有 jsonl）


@lru_cache(maxsize=1)
def _eval_module() -> Any:
    """加载 tools/eval/run.py，复用它的用例校验（避免 lab 另写一套慢慢漂移）。"""
    spec = importlib.util.spec_from_file_location("umi_eval_run", EVAL_ROOT / "run.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 tools/eval/run.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
REPORT_SUMMARY_KEYS = (
    "generated_at",
    "dataset_sha256",
    "cases",
    "git_rev",
    "success_rate",
    "ci",
    "flaky",
    "p50_ms",
    "p95_ms",
    "cost_usd",
    "usage_missing",
    "by_cat",
)


def discover_datasets(golden_dir: Path | None = None) -> list[dict[str, Any]]:
    """列出 golden 数据集（条数 + raw-bytes 指纹 + 校验错误），给 /datasets 和演示用。

    校验复用 run.py 的 load_case_file：非法用例在 /datasets 就暴露（error），
    不让 /datasets 说"可用"、/eval/run 才 500。
    """
    root = Path(golden_dir) if golden_dir else DEFAULT_GOLDEN_DIR
    if not root.exists():
        return []
    module = _eval_module()
    datasets: list[dict[str, Any]] = []
    for path in sorted(root.glob("*.jsonl")):
        raw = path.read_bytes()
        entry: dict[str, Any] = {
            "file": path.name,
            "cases": 0,
            "sha256": hashlib.sha256(raw).hexdigest()[:12],
        }
        try:
            cases = module.load_case_file(path)
            entry["cases"] = len(cases)
        except SystemExit as error:  # run.py 用 SystemExit 报数据错误
            entry["error"] = str(error)
        datasets.append(entry)
    return datasets


def build_eval_command(
    *,
    golden: Path | None = None,
    provider: str = "mock",
    limit: int | None = None,
    runs: int = 1,
    fail_under: float | None = None,
    out_dir: Path | None = None,
    python: str | None = None,
) -> list[str]:
    """拼 `python tools/eval/run.py ...` 命令；provider 只允许 mock（服务不持有模型 key）。"""
    if provider != "mock":
        raise ValueError("lab 服务只允许 provider=mock；真实模型基线走 CI 的 eval workflow")
    if runs < 1:
        raise ValueError("runs 必须 >= 1")
    if limit is not None and limit < 1:
        raise ValueError("limit 必须 >= 1")
    if fail_under is not None and not 0 <= fail_under <= 1:
        raise ValueError("fail_under 必须在 [0,1]")
    command = [
        python or sys.executable,
        str(EVAL_ROOT / "run.py"),
        "--provider",
        "mock",
        "--golden",
        str(golden or DEFAULT_GOLDEN),
    ]
    if limit is not None:
        command.extend(["--limit", str(limit)])
    if runs != 1:
        command.extend(["--runs", str(runs)])
    if fail_under is not None:
        command.extend(["--fail-under", str(fail_under)])
    if out_dir is not None:
        command.extend(["--out", str(out_dir)])
    return command


def summarize_report(report_path: Path) -> dict[str, Any]:
    """读报告 JSON，只回白名单字段；形状漂移/结果缺失直接报错，不静默返回 0。"""
    payload = json.loads(Path(report_path).read_text(encoding="utf-8"))
    summary = payload.get("summary")
    if not isinstance(summary, dict):
        raise ValueError("报告缺少 summary")
    missing = [key for key in REPORT_SUMMARY_KEYS if key not in summary]
    if missing:
        raise ValueError(f"报告缺字段：{','.join(missing)}")
    results = payload.get("results")
    if not isinstance(results, list):
        raise ValueError("报告缺少 results 数组")
    if len(results) != summary["cases"]:
        raise ValueError(f"results 条数（{len(results)}）与 cases（{summary['cases']}）不一致")
    for index, item in enumerate(results):
        if not isinstance(item, dict) or not isinstance(item.get("ok"), bool):
            raise ValueError(f"results[{index}] 缺少布尔 ok 字段")
    result = {key: summary[key] for key in REPORT_SUMMARY_KEYS}
    result["cases_passed"] = sum(1 for item in results if item["ok"])
    return result


def run_eval(
    *,
    limit: int | None = None,
    runs: int = 1,
    fail_under: float | None = None,
    timeout: float = 120.0,
) -> dict[str, Any]:
    """同步跑一次 mock 评测，返回摘要 + 报告 markdown 摘要行。"""
    with tempfile.TemporaryDirectory(prefix="umi-lab-eval-") as temp:
        out_dir = Path(temp)
        command = build_eval_command(limit=limit, runs=runs, fail_under=fail_under, out_dir=out_dir)
        # Windows 非 UTF-8 代码页（CI runner 默认 cp1252）下，run.py 打印中文 markdown 会抛
        # UnicodeEncodeError：report.json 已写出但进程退出 1（run #83 lab L3 实测）。
        # 显式让子进程走 UTF-8 IO，并按 UTF-8 解码，避免结果又随机器区域设置漂移。
        env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
        try:
            completed = subprocess.run(
                command,
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=env,
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired as error:
            raise RuntimeError(f"评测超时（>{timeout}s）") from error
        report_path = out_dir / "report.json"
        if not report_path.exists():
            # 失败时仍尽量把退出码/尾部输出带回去，便于排障
            tail = (completed.stdout or "")[-400:]
            raise RuntimeError(f"评测未产出报告（exit={completed.returncode}）：{tail}")
        summary = summarize_report(report_path)
        summary["exit_code"] = completed.returncode
        return summary


def selftest() -> int:
    datasets = discover_datasets()
    if not datasets:
        print("no datasets", file=sys.stderr)
        return 1
    command = build_eval_command(limit=1, runs=1)
    if "--provider" not in command or "mock" not in command:
        print("bad command", file=sys.stderr)
        return 1
    # ensure_ascii=True：Windows 非 UTF-8 代码页（cp1252）下，含中文的 Python 路径
    # （C:\Users\<中文名>\…）直接 print 会 UnicodeEncodeError；转义后仍是合法 JSON，
    # 调用方（lab.accept L2 / 服务端）都是 JSON.parse，不影响语义。
    print(json.dumps({"datasets": datasets, "command": command}, ensure_ascii=True, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="eval lab core selftest")
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_args(argv)
    if args.selftest:
        return selftest()
    parser.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
