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

# The browser that photographs homepages. compose.yaml runs it with no network and none of the app's settings.
FROM node:24.19.0-slim AS browser
WORKDIR /app
# npm is not used at runtime, and every npm release bundles a vulnerable tar.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/browsers BROWSER_SOCKETS=/run/clientsearch
COPY --from=build /app/node_modules ./node_modules
RUN --mount=type=secret,id=build_ca \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/build/cli ./build/cli
RUN install -d -o node -g node "$BROWSER_SOCKETS"
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('node:http').get({socketPath:process.env.BROWSER_SOCKETS+'/camera.sock',path:'/healthz'},r=>process.exit(r.statusCode===200?0:1)).on('error',e=>{console.error(e);process.exit(1)})"
CMD ["node", "build/cli/browser.js"]

FROM node:24.19.0-slim
WORKDIR /app
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
ARG SOURCE_COMMIT
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 SOURCE_COMMIT=$SOURCE_COMMIT BROWSER_SOCKETS=/run/clientsearch
RUN install -d -o node -g node "$BROWSER_SOCKETS"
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
