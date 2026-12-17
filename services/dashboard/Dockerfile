# Servitor public edge image: Caddy with the built dashboard (production deploy).
# Build: docker build -f services/dashboard/Dockerfile services/dashboard
# The Caddyfile is mounted at run time (deploy/production/Caddyfile), so the
# image holds only Caddy and static files, no configuration or secrets.
FROM public.ecr.aws/docker/library/node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM public.ecr.aws/docker/library/caddy:2-alpine
COPY --from=build --chown=root:root /app/dist /srv/dashboard
