FROM node:22-trixie-slim AS build

WORKDIR /app

ARG NEXT_PUBLIC_ARGUS_WS_URL
ENV NEXT_PUBLIC_ARGUS_WS_URL=$NEXT_PUBLIC_ARGUS_WS_URL

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json /app/tsconfig.json
COPY next.config.ts /app/next.config.ts
COPY postcss.config.mjs /app/postcss.config.mjs
COPY eslint.config.mjs /app/eslint.config.mjs
COPY next-env.d.ts /app/next-env.d.ts
COPY src /app/src
COPY scripts/check-ui.mjs /app/scripts/check-ui.mjs

RUN npm run check:ui && npm run build


FROM nginx:1.27-alpine

COPY --from=build /app/out /usr/share/nginx/html
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
EXPOSE 80
