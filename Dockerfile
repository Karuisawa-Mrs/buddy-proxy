# The code is baked into the image. The NAS never gets a checkout: this file is
# built locally, exported as a tar, and `docker load`ed on the other side.
#
# Three stages: panel (node + pnpm), Go gateway, and a slim Debian runtime.
# The runtime carries only the compiled server, plugins and the built panel.

# ── 面板 ──────────────────────────────────────────────────────────────────
FROM docker.io/nicklpeterson/pnpm-node:24-12.16.1-bookworm AS web

WORKDIR /build

# 面板自己的依赖。
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml ./web/
RUN cd web && pnpm install --frozen-lockfile

COPY web/ ./web/

RUN cd web && pnpm build

# ── Go 网关 ──────────────────────────────────────────────────────────────
FROM docker.io/library/golang:1.27.5-bookworm AS server

WORKDIR /build/go

COPY go/go.mod go/go.sum ./
RUN go mod download

COPY go/ ./

RUN CGO_ENABLED=0 go build -tags purego -o /out/server ./cmd/server

# ── 运行时 ────────────────────────────────────────────────────────────────
FROM docker.io/library/debian:bookworm-slim

# CA 根证书必须进镜像：Go 的 crypto/x509 找不到系统根时所有 HTTPS 上游的
# TLS 校验都会失败。
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

ARG GIT_REVISION=unknown
ARG APP_VERSION=0.0.0
LABEL org.opencontainers.image.revision=$GIT_REVISION
LABEL org.opencontainers.image.version=$APP_VERSION

WORKDIR /app

COPY --from=server /out/server ./server
COPY plugins/ ./plugins/
COPY --from=web /build/web/dist/ ./web/dist/

RUN mkdir -p /data && useradd --uid 1000 --user-group --shell /usr/sbin/nologin facade && chown -R facade:facade /data /app

ENV FACADE_DATA_DIR=/data
ENV FACADE_PANEL_DIST=/app/web/dist
ENV FACADE_PLUGINS_DIR=/app/plugins

EXPOSE 6450

USER facade
CMD ["/app/server"]
