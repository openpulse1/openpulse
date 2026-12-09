# Ingestion worker image for the RSS, scraper and YouTube Container Apps jobs.
# Build from a staged context (azure/ingest/stage-context.sh), never the repository root:
#   docker build -f <ctx>/azure/ingest/Dockerfile <ctx>
# The image runs the ingestion route handlers in process (workers/ingest/run.ts).
# No secret is baked in: every credential arrives as a Key Vault reference at run time.
ARG BASE=node:22.16.0-bookworm-slim
FROM ${BASE}
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY package.json package-lock.json ./
# Full install: the worker runs TypeScript through tsx, a development dependency.
RUN npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
# Set after the install: NODE_ENV=production would make npm skip tsx.
ENV NODE_ENV=production
COPY --chown=node:node . .
USER node
# Fails the build if the worker or any route it loads does not resolve. Imports only:
# no handler runs, so no network call or credential is needed.
RUN node --import tsx --input-type=module -e "for (const m of ['./workers/ingest/core.ts', './app/api/ingest/rss/route.ts', './app/api/ingest/scrapers/route.ts', './app/api/ingest/youtube/route.ts']) await import(m); console.log('worker modules resolve')"
ENTRYPOINT ["node", "--import", "tsx", "workers/ingest/run.ts"]
