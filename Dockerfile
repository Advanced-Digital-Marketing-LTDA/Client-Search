# syntax=docker/dockerfile:1
FROM node:24.19.0-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=build_ca \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm install --global npm@11.9.0 --ignore-scripts && npm ci --ignore-scripts
COPY vite.config.ts vite.cli.config.ts drizzle.config.ts tsconfig.json ./
COPY src ./src
COPY static ./static
ARG SOURCE_COMMIT
RUN test -n "$SOURCE_COMMIT" || { echo "Pass --build-arg SOURCE_COMMIT=<full commit SHA or local>" >&2; exit 1; }
RUN npm run check && npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24.19.0-slim
WORKDIR /app
ARG SOURCE_COMMIT
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 SOURCE_COMMIT=$SOURCE_COMMIT
COPY --from=build --chown=node:node /app/build ./build
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --chown=node:node drizzle ./drizzle
COPY LICENSE ./LICENSE
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>{if(!r.ok)throw new Error('health check answered '+r.status)}).catch(e=>{console.error(e);process.exit(1)})"
CMD ["node", "build/cli/serve.js"]
