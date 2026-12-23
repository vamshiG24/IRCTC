FROM node:22-bookworm-slim AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app/paymentservice
COPY backend/paymentservice/package*.json ./
RUN npm ci --no-audit --no-fund
COPY backend/paymentservice/ ./
COPY backend/shared/ /app/shared/
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npm run prisma:generate
FROM build AS migrations
USER node
CMD ["node", "scripts/setupDatabase.js", "--bootstrap"]
FROM build AS production
RUN npm prune --omit=dev --no-audit --no-fund
USER node
EXPOSE 3007
CMD ["node", "server.js"]
