# Small image. Keys are never copied in: they come from the environment at run time.
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY public ./public
# The on-demand agent reads its fixtures (call summaries) from here at start.
COPY contracts ./contracts

# Bookings and customers live in one SQLite file here. Mount a volume or disk
# on /app/db to keep them across restarts.
RUN mkdir -p /app/db && chown node:node /app/db

USER node
EXPOSE 3000

CMD ["node", "server/index.js"]
