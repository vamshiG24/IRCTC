FROM node:22-bookworm-slim
WORKDIR /app/notificationservice
COPY backend/notificationservice/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY backend/notificationservice/ ./
COPY backend/shared/ /app/shared/
USER node
EXPOSE 3002
CMD ["node", "server.js"]
