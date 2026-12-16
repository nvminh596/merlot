# One image recipe for every service: docker build --build-arg APP=<service> -f deploy/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY apps ./apps
COPY libs ./libs
ARG APP
RUN npx nest build ${APP}

FROM node:24-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-alpine
ARG APP
ENV NODE_ENV=production \
    APP_ENTRY=dist/apps/${APP}/apps/${APP}/src/main.js
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist/apps/${APP} ./dist/apps/${APP}
# Writable by the app user; a named volume mounted here inherits this ownership (auth-service keys).
RUN mkdir -p /app/keys && chown node:node /app/keys
USER node
CMD ["sh", "-c", "exec node \"$APP_ENTRY\""]
