# Stage 1: syntax check & minimal artifact staging
FROM node:22-alpine AS builder

WORKDIR /app
COPY package.json ./
COPY src/ ./src/

RUN node --check src/server.mjs

# Stage 2: minimal non-root Alpine runtime
FROM node:22-alpine AS runtime

RUN addgroup -g 10001 -S mcp \
  && adduser -u 10001 -S -G mcp -H -s /sbin/nologin mcp

WORKDIR /app
COPY --from=builder --chown=10001:10001 /app/package.json ./package.json
COPY --from=builder --chown=10001:10001 /app/src/server.mjs ./src/server.mjs

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    FETCH_TIMEOUT_MS=5000 \
    MAX_RESPONSE_BYTES=65536

EXPOSE 8080
USER 10001:10001

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/src/server.mjs"]
