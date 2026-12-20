FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY scripts/baby-care-data-server.mjs scripts/d1-store.mjs scripts/sync-protocol.mjs scripts/auth.mjs scripts/photos.mjs ./scripts/
EXPOSE 10000
CMD ["node", "scripts/baby-care-data-server.mjs"]
