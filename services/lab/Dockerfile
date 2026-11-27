# services/lab/Dockerfile —— eval lab 服务镜像（构建上下文必须是仓库根目录）
#
# 为什么上下文是仓库根：服务要跑 `tools/eval/run.py` + golden 数据集，镜像里需要这两棵树；
# 运行布局保持 /app/services/lab + /app/tools/eval，lab_core 的 REPO_ROOT 推导才成立。
#
# 构建：docker build -f services/lab/Dockerfile -t umi-lab .
# 运行：docker run --rm -p 8010:8010 umi-lab
# 健康：curl -s http://127.0.0.1:8010/health
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY services/lab/requirements.txt ./services/lab/requirements.txt
RUN pip install --no-cache-dir -r services/lab/requirements.txt

COPY services/lab ./services/lab
COPY tools/eval ./tools/eval

# 非 root 运行（镜像内建 uid 10001）
RUN useradd --create-home --uid 10001 umi && chown -R umi:umi /app
USER umi

EXPOSE 8010
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD python -c "import urllib.request,sys;sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8010/health',timeout=2).status==200 else 1)"

CMD ["uvicorn", "services.lab.app:app", "--host", "0.0.0.0", "--port", "8010"]
