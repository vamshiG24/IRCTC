FROM node:22-bookworm-slim
WORKDIR /app/apigateway
COPY backend/apigateway/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY backend/apigateway/ ./
COPY backend/shared/ /app/shared/
USER node
EXPOSE 3000
CMD ["node", "server.js"]
