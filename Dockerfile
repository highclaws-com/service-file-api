FROM node:24.22.1-trixie-slim

# patched ffmpeg to fix CVE-2026-8461
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg=7:7.1.5-0+deb13u1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
EXPOSE 8971
CMD ["node", "server.js"]
