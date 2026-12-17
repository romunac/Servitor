# Servitor API production image (issue #19).
# Build from the repository root:  docker build -f services/api/Dockerfile services/api
# Node 26 is the Active LTS line (supported to 2029-04-30). Keep the image
# on an LTS line: non-LTS majors such as 25 reach end of life within months.
FROM public.ecr.aws/docker/library/node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM public.ecr.aws/docker/library/node:26-alpine
# Release name shown in Sentry, e.g. servitor-api@<git sha>. Not a secret.
ARG SENTRY_RELEASE=""
ENV NODE_ENV=production SENTRY_RELEASE=${SENTRY_RELEASE}
WORKDIR /app
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --chown=root:root package.json ./
# Runs as the unprivileged "node" user; the image's files are root-owned
# and read-only to it. No secrets are baked in: use *_FILE secrets.
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/health || exit 1
# instrument.js loads first so Sentry can trace the app; it does nothing
# unless SENTRY_DSN or SENTRY_DSN_FILE is set (docs/error-tracking.md).
CMD ["node", "--enable-source-maps", "--import", "./dist/instrument.js", "dist/server.js"]
