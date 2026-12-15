FROM node:22-bookworm-slim

# System deps for Chromium + optional VNC (first-time Google Voice login)
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xvfb x11vnc novnc websockify \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
RUN npx playwright install --with-deps chromium \
    && mkdir -p /home/node/.cache \
    && mv /root/.cache/ms-playwright /home/node/.cache/ms-playwright \
    && chown -R node:node /home/node/.cache

COPY . .
RUN chmod +x entrypoint.sh

# Run as the base image's non-root `node` user (uid 1000, matches host user)
RUN mkdir -p /app/data /app/state /app/logs && chown -R node:node /app
USER node

ENV NODE_ENV=production TZ=America/New_York
EXPOSE 6080 8787
ENTRYPOINT ["./entrypoint.sh"]
