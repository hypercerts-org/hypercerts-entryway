# Build stage: compilers are needed by native dependencies and stay out of the
# runtime image.
FROM node:26-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends g++ make python3 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
# Dependency install scripts stay off; only the SQLite binding needs one.
RUN npm ci --ignore-scripts && npm rebuild better-sqlite3
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:26-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/scripts/generate-secrets.mjs /app/scripts/container-entrypoint.sh /app/scripts/authority-backup.mjs /app/scripts/rotate-plc-keys.mjs ./scripts/
# The source commit, passed as --build-arg ENTRYWAY_REVISION=<40-hex commit>;
# empty when not passed, so fingerprint.application then has no revision.
ARG ENTRYWAY_REVISION=
ENV NODE_ENV=production \
    PORT=3000 \
    STATE_DIRECTORY=/data \
    ENTRYWAY_REVISION=$ENTRYWAY_REVISION
# The entrypoint writes document-shaped variables here; the state directory is
# only used by the SQLite backend.
RUN mkdir -p /data /run/entryway && chown node:node /data /run/entryway && chmod 700 /run/entryway
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/_health').then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/app/scripts/container-entrypoint.sh"]
CMD ["node", "dist/src/main.mjs"]
