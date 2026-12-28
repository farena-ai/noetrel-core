# Noetrel Core container image (ghcr.io/farena-ai/noetrel-core)
# Runs side-by-side with Noetrel on port 7880 with isolated /data-core volume and zero companion code.
ARG NODE_VERSION=24.22.1
FROM node:${NODE_VERSION}-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl openssh-client ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --no-create-home --shell /usr/sbin/nologin ncore-user

WORKDIR /app
ENV NODE_ENV=production \
    NOETREL_CORE_HOST=0.0.0.0 \
    NOETREL_CORE_PORT=7880 \
    NOETREL_CORE_DATA=/data-core

COPY LICENSE package.json ./
COPY skills ./skills
COPY plugins ./plugins
COPY clients ./clients
COPY src ./src
COPY web ./web

RUN mkdir -p /data-core && chown -R ncore-user:ncore-user /data-core /app
USER ncore-user

EXPOSE 7880
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:7880/api/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/main.ts"]
