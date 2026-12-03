"""lab_core 的 stdlib unittest（本机/CI 不装 fastapi 也能跑）。

跑法（仓库根）：
  python -m unittest services.lab.test_lab_core -v
或：
  python services/lab/test_lab_core.py
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import lab_core  # noqa: E402


class DiscoverDatasetsTest(unittest.TestCase):
    def test_default_golden_has_valid_cases(self) -> None:
        datasets = lab_core.discover_datasets()
        names = {item["file"]: item for item in datasets}
        self.assertIn("golden-v1.jsonl", names)
        # 用例数随 P2-2 扩充（60 基线 → 66）：断言「≥60 且无校验错误」，不写死单一数字
        self.assertGreaterEqual(names["golden-v1.jsonl"]["cases"], 60)
        self.assertNotIn("error", names["golden-v1.jsonl"])
        self.assertEqual(len(names["golden-v1.jsonl"]["sha256"]), 12)

    def test_temp_dir_reports_invalid_file_as_error(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "ok.jsonl").write_text(
                '{"id":"1","question":"q1","expect_any":["a"]}\n'
                '{"id":"2","question":"q2","expect_any":["b"]}\n',
                encoding="utf-8",
            )
            (root / "bad.jsonl").write_text('{"id":"3"}\n', encoding="utf-8")
            datasets = {item["file"]: item for item in lab_core.discover_datasets(root)}
        self.assertEqual(datasets["ok.jsonl"]["cases"], 2)
        self.assertNotIn("error", datasets["ok.jsonl"])
        self.assertEqual(datasets["bad.jsonl"]["cases"], 0)
        self.assertIn("error", datasets["bad.jsonl"], "非法数据集要在 /datasets 就暴露")

    def test_missing_dir_returns_empty(self) -> None:
        self.assertEqual(lab_core.discover_datasets(Path("does-not-exist-umi")), [])


class BuildCommandTest(unittest.TestCase):
    def test_defaults_are_mock_and_golden(self) -> None:
        command = lab_core.build_eval_command()
        self.assertIn("--provider", command)
        self.assertEqual(command[command.index("--provider") + 1], "mock")
        golden_arg = command[command.index("--golden") + 1]
        self.assertEqual(Path(golden_arg).name, "golden", f"--golden 应是目录：{golden_arg}")
        self.assertNotIn("--limit", command)

    def test_options_are_forwarded(self) -> None:
        command = lab_core.build_eval_command(limit=10, runs=3, fail_under=0.9, out_dir=Path("out"))
        joined = " ".join(command)
        for expected in ("--limit 10", "--runs 3", "--fail-under 0.9", "--out out"):
            self.assertIn(expected, joined)

    def test_rejects_real_provider_and_bad_bounds(self) -> None:
        with self.assertRaises(ValueError):
            lab_core.build_eval_command(provider="openai")
        with self.assertRaises(ValueError):
            lab_core.build_eval_command(limit=0)
        with self.assertRaises(ValueError):
            lab_core.build_eval_command(fail_under=2)
        with self.assertRaises(ValueError):
            lab_core.build_eval_command(runs=0)


class SummarizeReportTest(unittest.TestCase):
    def _write_report(self, root: Path, **overrides: object) -> Path:
        summary = {
            "generated_at": "2026-11-27T12:00:00Z",
            "dataset_sha256": "abc123",
            "cases": 2,
            "git_rev": "deadbee",
            "success_rate": 0.5,
            "ci": [0.1, 0.9],
            "flaky": 0,
            "p50_ms": 1.0,
            "p95_ms": 2.0,
            "cost_usd": 0.0,
            "usage_missing": 0,
            "by_cat": [],
        }
        summary.update(overrides)
        path = root / "report.json"
        path.write_text(
            json.dumps({"summary": summary, "results": [{"ok": True}, {"ok": False}]}),
            encoding="utf-8",
        )
        return path

    def test_whitelist_and_pass_count(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            report = self._write_report(Path(temp))
            summary = lab_core.summarize_report(report)
        self.assertEqual(summary["cases"], 2)
        self.assertEqual(summary["cases_passed"], 1)
        for key in lab_core.REPORT_SUMMARY_KEYS:
            self.assertIn(key, summary)

    def test_missing_summary_key_raises(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            report = self._write_report(Path(temp))
            payload = json.loads(report.read_text(encoding="utf-8"))
            del payload["summary"]["ci"]
            report.write_text(json.dumps(payload), encoding="utf-8")
            with self.assertRaises(ValueError):
                lab_core.summarize_report(report)

    def test_missing_results_raises(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            report = self._write_report(Path(temp))
            payload = json.loads(report.read_text(encoding="utf-8"))
            del payload["results"]
            report.write_text(json.dumps(payload), encoding="utf-8")
            with self.assertRaises(ValueError):
                lab_core.summarize_report(report)

    def test_result_count_mismatch_raises(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            report = self._write_report(Path(temp), cases=3)
            with self.assertRaises(ValueError):
                lab_core.summarize_report(report)


class RunEvalTest(unittest.TestCase):
    def test_real_mock_eval_produces_report(self) -> None:
        summary = lab_core.run_eval(limit=2)
        self.assertEqual(summary["cases"], 2)
        self.assertEqual(summary["cases_passed"], 2)
        self.assertEqual(summary["exit_code"], 0)
        for key in lab_core.REPORT_SUMMARY_KEYS:
            self.assertIn(key, summary)


class SelftestTest(unittest.TestCase):
    def test_selftest_exit_zero(self) -> None:
        self.assertEqual(lab_core.main(["--selftest"]), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
