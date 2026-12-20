# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.js tsconfig.json ./
COPY README.md ./
COPY public ./public
COPY src ./src
COPY server ./server
COPY scripts ./scripts
RUN npm run build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    APP_HOST=0.0.0.0 \
    APP_PORT=8787 \
    APP_DATA_HOME=/var/lib/muguang \
    DATA_DIR=/var/lib/muguang/data \
    STORAGE_DIR=/var/lib/muguang/storage
COPY package.json package-lock.json ./
RUN apt-get update \
    && apt-get install --no-install-recommends -y ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && npm ci --omit=dev \
    && npm cache clean --force
COPY --from=build /app/server ./server
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/README.md ./README.md
RUN groupadd --system --gid 10001 muguang && useradd --system --uid 10001 --gid muguang --home-dir /var/lib/muguang --create-home muguang \
    && mkdir -p /var/lib/muguang/data /var/lib/muguang/storage /var/lib/muguang/logs /var/lib/muguang/run \
    && chown -R muguang:muguang /app /var/lib/muguang
VOLUME ["/var/lib/muguang"]
USER muguang
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
