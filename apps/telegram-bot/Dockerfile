FROM node:22-trixie-slim
WORKDIR /app/apps/telegram-bot
COPY apps/telegram-bot/package*.json ./
RUN npm ci --omit=dev
COPY apps/telegram-bot/index.mjs apps/telegram-bot/attachments.mjs ./
ENV NODE_ENV=production
USER node
EXPOSE 8080
CMD ["node","index.mjs"]
