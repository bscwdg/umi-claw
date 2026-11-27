# tools/eval —— golden set 评测（离线/CI 用，不进安装包）
#
# 构建上下文必须是 tools/eval（这里显式只 COPY 需要的文件，避免把 data/ 等大目录烤进镜像）：
#   docker build -t umiclaw-eval tools/eval
#   docker run --rm umiclaw-eval                     # mock 自检
#   docker run --rm -e OPENAI_BASE_URL -e OPENAI_API_KEY -e EVAL_MODEL umiclaw-eval --provider openai
FROM python:3.12-slim
WORKDIR /app
COPY run.py pricing.json ./
COPY golden ./golden
ENTRYPOINT ["python", "run.py"]
CMD ["--provider", "mock", "--fail-under", "0.95"]
