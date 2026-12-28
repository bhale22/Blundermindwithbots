# The small bot runner (bot-lite/README.md) as a container. Built from the repo
# root; on Railway set RAILWAY_DOCKERFILE_PATH=/bot-lite/Dockerfile. No browser:
# the site's code, Maia and Stockfish come from blundermindchess.com at start.
FROM node:24-bookworm-slim
WORKDIR /app/bot-lite
# CPU only: skip onnxruntime-node's download of the GPU libraries.
ENV ONNXRUNTIME_NODE_INSTALL=skip
COPY bot-lite/package.json bot-lite/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY bot-lite/page.mjs bot-lite/runner.mjs bot-lite/desk.mjs ./
CMD ["node", "runner.mjs"]
