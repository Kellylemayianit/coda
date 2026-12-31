FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY bin ./bin
USER node
ENV OUT_DIR=/tmp/out
CMD ["node", "bin/coda-runner.mjs"]
