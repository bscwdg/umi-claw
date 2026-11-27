# services/lab —— eval lab（FastAPI + Docker）

把 `tools/eval` 的 **mock 评测**包成可演示、可调用的 HTTP 服务。定位是"工程证据 + 演示入口"，
不是生产后端：不存数据、不持有模型 key、不跑真实模型、无认证/限流。

## 能力

| 端点 | 说明 |
|---|---|
| `GET /health` | 服务版本 + Python 版本 + 可用数据集数量；**没有可用 golden 时返回 503**（防 HEALTHCHECK 假绿） |
| `GET /api/v1/datasets` | golden 数据集列表（条数 + raw-bytes 指纹 sha256 前 12 位 + 校验错误） |
| `POST /api/v1/eval/run` | 跑一次 mock 评测（默认前 5 条），返回白名单摘要：成功率/Wilson CI/flaky/P50/P95/分类 |
| `GET /api/v1/demo` | 3 分钟演示脚本（curl 序列）+ 离线等价命令 |

报告字段白名单在 `lab_core.REPORT_SUMMARY_KEYS`；`results` 缺失/条数与 `cases` 不一致会直接 500。
`provider` 固定 `mock`（真实模型基线走 `.github/workflows/eval.yml`，需要 secrets）。

## 本地运行（先装依赖）

```powershell
# 仓库根目录
python -m pip install -r services/lab/requirements.txt
python -m uvicorn services.lab.app:app --host 127.0.0.1 --port 8010
Invoke-RestMethod http://127.0.0.1:8010/health
Invoke-RestMethod -Method Post -ContentType 'application/json' `
  -Body '{"limit":10}' http://127.0.0.1:8010/api/v1/eval/run
```

> 未装 fastapi/uvicorn 时服务起不来；离线只能验核心逻辑（见下）。Windows 的 `curl` 可能是
> `Invoke-WebRequest` 别名且不支持 `-X/-d`，所以上面用 PowerShell 原生命令。

离线/无 fastapi 也能验核心逻辑：

```powershell
python services/lab/lab_core.py --selftest
python -m unittest services.lab.test_lab_core -v
```

## Docker

构建上下文必须是**仓库根**（镜像要带 `tools/eval`）：

```powershell
docker build -f services/lab/Dockerfile -t umi-lab .
# 只绑本机回环：服务没有认证/限流，不要把 8010 暴露到 0.0.0.0
docker run --rm -p 127.0.0.1:8010:8010 umi-lab
Invoke-RestMethod http://127.0.0.1:8010/health
```

镜像非 root（uid 10001）、带 HEALTHCHECK、`.dockerignore` 排除 node_modules/data/.git/__pycache__。

## 边界与已知限制

- 只跑 mock provider：真实模型评测需要 `OPENAI_BASE_URL/OPENAI_API_KEY`，由 CI workflow 跑，**不进服务**。
- 评测是同步 subprocess，单次默认 120s 超时；服务未做任务队列/并发限流（本地演示规模够用，**不要暴露公网**）。
- 报告临时目录跑完即删，不提供历史查询。
- **未在本机 build/运行镜像**：开发机没有 docker CLI，也没有安装 fastapi/uvicorn；Dockerfile/端点只做了静态契约验收，命令按 Docker 官方 Python 镜像与 FastAPI 惯例编写。
- 固定 `golden-v1.jsonl`（60 条）；多数据集支持目前只体现在 `/datasets` 列表。
- 依赖只给了版本范围（无 lock/hash），base image 用 `python:3.13-slim` 而非 digest：演示可接受，不当作可复现供应链证据。
