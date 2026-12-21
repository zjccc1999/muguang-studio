# syntax=docker/dockerfile:1.7
# Multi-stage image for the Go edition. The React bundle is rebuilt from frontend/
# and embedded with go:embed; no Node.js runtime ships in the final image.

FROM node:24-bookworm-slim AS frontend
WORKDIR /src/frontend
COPY ["frontend/package.json", "frontend/package-lock.json", "./"]
RUN npm ci --no-audit --no-fund
COPY ["frontend/index.html", "frontend/vite.config.js", "frontend/tsconfig.json", "./"]
COPY frontend/public ./public
COPY frontend/src ./src
COPY frontend/scripts ./scripts
RUN npm run build \
    && test -s dist/index.html

FROM golang:1.26-bookworm AS build
WORKDIR /src
ARG VERSION=1.0.2
COPY go.mod go.sum ./
RUN go mod download
COPY . .
COPY --from=frontend /src/frontend/dist/ ./webdist/dist/
RUN rm -rf ./webdist/skills-data \
    && cp -a ./frontend/skills-data ./webdist/skills-data \
    && test -s ./webdist/dist/index.html \
    && test -d ./webdist/skills-data
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath \
      -ldflags "-s -w -X github.com/zjccc1999/muguang-studio/internal/version.Version=${VERSION}" \
      -o /out/muguang ./cmd/muguang \
    && test -x /out/muguang

FROM debian:bookworm-slim AS runtime
ARG VERSION=1.0.2
LABEL org.opencontainers.image.title="Muguang Studio Go" \
      org.opencontainers.image.description="Self-hosted Muguang Studio Go edition with embedded React frontend" \
      org.opencontainers.image.version="${VERSION}"

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
       ca-certificates tzdata curl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 1000 muguang \
    && useradd --uid 1000 --gid 1000 --home-dir /data --no-create-home \
       --shell /usr/sbin/nologin muguang \
    && mkdir -p /data/data /data/storage /data/runtime \
    && chown -R 1000:1000 /data

WORKDIR /data
COPY --from=build /out/muguang /usr/local/bin/muguang

ENV APP_DATA_HOME=/data \
    DATA_DIR=/data/data \
    STORAGE_DIR=/data/storage \
    APP_HOST=0.0.0.0 \
    APP_PORT=8787 \
    MUGUANG_NO_BROWSER=1

VOLUME ["/data"]
EXPOSE 8787
USER 1000:1000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8787/api/health || exit 1

ENTRYPOINT ["muguang"]
CMD ["start", "--root", "/data", "--port", "8787", "--no-browser"]
