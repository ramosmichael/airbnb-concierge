FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production DATA_DIR=/data NODE_NO_WARNINGS=1
EXPOSE 3000
CMD ["node", "src/server.ts"]
