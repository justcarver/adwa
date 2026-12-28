FROM docker.io/library/node:24-alpine3.25

# Compose enables media dependencies only for installations using video imports.
ARG ADWA_AI_VIDEO_ENABLED=false
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
        /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && case "$ADWA_AI_VIDEO_ENABLED" in \
        true) apk add --no-cache ffmpeg yt-dlp && yt-dlp --version && ffmpeg -version >/dev/null ;; \
        false) ;; \
        *) echo "Set ADWA_AI_VIDEO_ENABLED to true or false" >&2; exit 1 ;; \
    esac

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    ADWA_DATA_DIR=/app/data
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
