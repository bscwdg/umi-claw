"""umiClaw eval lab HTTP 服务（FastAPI）。

作用：把 tools/eval 的 mock 评测包成可演示/可 CI 调用的服务：
  GET  /health                 健康检查（服务版本 + 数据集可用性）
  GET  /api/v1/datasets        golden 数据集列表（条数 + 指纹）
  POST /api/v1/eval/run        跑一次 mock 评测，返回白名单摘要（成功率/CI/延迟/分类）
  GET  /api/v1/demo            3 分钟演示脚本（curl 序列）

边界：
- 只跑 provider=mock（不持有模型 key；真实模型基线由 GitHub Actions eval workflow 跑）；
- 评测是同步 subprocess，服务侧只做薄封装；报告在临时目录，跑完即删；
- 返回字段白名单在 lab_core.REPORT_SUMMARY_KEYS，不透传逐条答案。

启动（仓库根目录）：
  uvicorn services.lab.app:app --host 127.0.0.1 --port 8010
Docker：
  docker build -f services/lab/Dockerfile -t umi-lab .
  docker run --rm -p 8010:8010 umi-lab
"""

from __future__ import annotations

import asyncio
import logging
import sys
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

logger = logging.getLogger("umi-lab")

try:  # 包内运行（uvicorn services.lab.app:app / Docker）
    from .lab_core import (
        DEFAULT_GOLDEN_DIR,
        build_eval_command,
        discover_datasets,
        run_eval,
        summarize_report,
    )
except ImportError:  # 直接从 services/lab 目录运行
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from lab_core import (  # type: ignore[no-redef]
        DEFAULT_GOLDEN_DIR,
        build_eval_command,
        discover_datasets,
        run_eval,
        summarize_report,
    )

SERVICE_VERSION = "0.1.0"

app = FastAPI(
    title="umiClaw eval lab",
    version=SERVICE_VERSION,
    description="mock 评测服务：数据集指纹、一次评测的带区间摘要、可复现命令。",
)


class EvalRunRequest(BaseModel):
    limit: int | None = Field(default=5, ge=1, le=60, description="只跑前 N 条（演示默认 5）")
    runs: int = Field(default=1, ge=1, le=5, description="重复轮次；任一失败即失败")
    fail_under: float | None = Field(default=None, ge=0, le=1, description="低于该成功率时 exit_code=1")


class EvalRunResponse(BaseModel):
    ok: bool
    duration_ms: int
    command_hint: list[str]
    summary: dict


@app.get("/health")
async def health() -> dict:
    datasets = discover_datasets()
    usable = [item for item in datasets if item.get("cases", 0) > 0 and not item.get("error")]
    payload = {
        "ok": bool(usable),
        "service": "umi-lab",
        "version": SERVICE_VERSION,
        "python": sys.version.split()[0],
        "datasets": len(datasets),
        "usable_datasets": len(usable),
    }
    # 没有可用数据时 503：否则 HEALTHCHECK 会在镜像漏拷 golden 时假绿，POST 才 500
    if not usable:
        payload["error"] = "没有可用 golden 数据集（检查 tools/eval/golden 是否随镜像）"
        return JSONResponse(status_code=503, content=payload)
    return payload


@app.get("/api/v1/datasets")
async def datasets() -> dict:
    return {"ok": True, "datasets": discover_datasets()}


@app.post("/api/v1/eval/run", response_model=EvalRunResponse)
async def eval_run(request: EvalRunRequest) -> EvalRunResponse:
    started = time.monotonic()
    try:
        summary = await asyncio.to_thread(
            run_eval,
            limit=request.limit,
            runs=request.runs,
            fail_under=request.fail_under,
        )
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except Exception as error:  # noqa: BLE001 - 服务边界统一转 500，内部细节只进日志
        logger.exception("eval run failed")
        raise HTTPException(status_code=500, detail="评测失败（内部错误，详见服务日志）") from error
    return EvalRunResponse(
        ok=summary.get("exit_code", 0) == 0,
        duration_ms=int((time.monotonic() - started) * 1000),
        command_hint=build_eval_command(limit=request.limit, runs=request.runs, fail_under=request.fail_under),
        summary=summary,
    )


@app.get("/api/v1/demo")
async def demo() -> dict:
    """3 分钟演示脚本：演示不依赖真实模型 key。"""
    return {
        "ok": True,
        "steps": [
            "curl -s http://127.0.0.1:8010/health",
            "curl -s http://127.0.0.1:8010/api/v1/datasets",
            "curl -s -X POST http://127.0.0.1:8010/api/v1/eval/run -H 'content-type: application/json' -d '{\"limit\":10}'",
            "curl -s http://127.0.0.1:8010/api/v1/demo",
        ],
        "offline_command": "python tools/eval/run.py --provider mock --limit 10",
    }
