# ---- build stage: install all deps (incl. dev) and compile TypeScript ----
FROM node:22-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build && npm prune --omit=dev

# ---- runtime stage: production deps + compiled output only ----
FROM node:22-alpine

ENV NODE_ENV=production
ENV PORT=4000

WORKDIR /app

COPY --from=build --chown=node:node /app/package*.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

# Uploaded CVs are stored under /app/uploads. Mount a persistent volume/disk here,
# otherwise uploaded documents are lost whenever the container is replaced.
RUN mkdir -p /app/uploads/candidate-documents && chown -R node:node /app/uploads
VOLUME /app/uploads

USER node

EXPOSE 4000

# Run node directly (not via npm) so SIGTERM reaches the app and it can shut down gracefully.
CMD ["node", "dist/server.js"]
