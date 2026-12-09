# Copyright 2026 Google LLC
# SPDX-License-Identifier: Apache-2.0

# Stage 1: Install full dependencies and optionally package the Chrome extension.
FROM node:22.18-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY extension/ ./extension/
COPY scripts/ ./scripts/
COPY server/ ./server/
COPY shared/ ./shared/
COPY tsconfig.json ./

ARG WEBMCP_SERVER_URL=""
ARG WEBMCP_AUTH_TOKEN=""

RUN mkdir -p /app/dist-zip \
  && if [ -n "$(printf '%s' "$WEBMCP_SERVER_URL" | tr -d '[:space:]')" ]; then \
    WEBMCP_SERVER_URL="$WEBMCP_SERVER_URL" \
    WEBMCP_AUTH_TOKEN="$WEBMCP_AUTH_TOKEN" \
    npm run package:extension; \
  fi

# Stage 2: Minimal non-root runtime image for the companion server.
FROM node:22.18-slim AS runtime

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server/ ./server/
COPY shared/ ./shared/
COPY --from=builder /app/dist-zip ./dist-zip

ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=8080

EXPOSE 8080

USER node

CMD ["node", "server/server.ts"]
