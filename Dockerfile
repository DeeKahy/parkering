# better-sqlite3 is a native module, so deps are installed in a builder stage
# that has a toolchain and the result is copied into a slim runtime image.
FROM node:22-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY CHANGELOG.md ./

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/src ./src
COPY --from=build /app/CHANGELOG.md ./CHANGELOG.md
# Node 22 strips the types at load time, so there is no separate build artefact
# to keep in sync with what the tests actually ran against.
CMD ["node", "--experimental-strip-types", "src/server.ts"]
