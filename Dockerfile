# For hosts that run containers (Fly.io, Railway, any VPS). Same server as `npm start`.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY web ./web
ENV PORT=8080 HOST=0.0.0.0
EXPOSE 8080
CMD ["node", "server/server.cjs"]
