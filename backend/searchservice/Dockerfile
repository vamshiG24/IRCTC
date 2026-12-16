FROM node:22-bookworm-slim
WORKDIR /app/searchservice
COPY backend/searchservice/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY backend/searchservice/ ./
COPY backend/shared/ /app/shared/
USER node
EXPOSE 3004
CMD ["node", "server.js"]
