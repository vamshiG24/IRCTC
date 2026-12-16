FROM node:22-bookworm-slim AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app/userservice
COPY backend/userservice/package*.json ./
RUN npm ci --no-audit --no-fund
COPY backend/userservice/ ./
COPY backend/shared/ /app/shared/
# A placeholder URL is only needed to load Prisma's build-time configuration.
# Runtime credentials are supplied through Compose, not stored in the image.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npm run prisma:generate

FROM build AS migrations
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

FROM build AS production
RUN npm prune --omit=dev --no-audit --no-fund
USER node
EXPOSE 3001
CMD ["node", "server.js"]
