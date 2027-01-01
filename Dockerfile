FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
ENV NODE_ENV=production COMMONS_HOME=/data
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN ln -s /app/dist/cli.js /usr/local/bin/commons-for-a2a && mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4884
HEALTHCHECK CMD ["node", "-e", "fetch('http://localhost:4884/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["commons-for-a2a"]
CMD ["start", "--host", "0.0.0.0"]
