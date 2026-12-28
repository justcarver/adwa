FROM node:24-bookworm-slim

ARG YT_DLP_VERSION=2026.10.26
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv \
    && python3 -m venv /opt/video-tools \
    && /opt/video-tools/bin/pip install --no-cache-dir "yt-dlp[default]==${YT_DLP_VERSION}" \
    && rm -rf /var/lib/apt/lists/*

# The service runs directly with Node. Keep build tooling out of the runtime.
RUN /opt/video-tools/bin/pip uninstall -y setuptools pip \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && /opt/video-tools/bin/yt-dlp --version \
    && ffmpeg -version >/dev/null

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    ADWA_DATA_DIR=/app/data \
    PATH=/opt/video-tools/bin:$PATH
WORKDIR /app

COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node server ./server
COPY --chown=node:node web ./web
RUN mkdir -p /app/data && chown node:node /app/data

USER node
EXPOSE 3000
VOLUME ["/app/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
