FROM node:24-slim AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src/ src/

RUN npx tsc

# -------------------------------------------------------
FROM node:24-slim

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist dist/

# Wake word .ppn file must be volume-mounted or baked into a derived image.
# Train a Linux .ppn at https://console.picovoice.ai/ and place it in /app/
# The bot falls back to built-in "porcupine" keyword if no .ppn is found.

ENV NODE_ENV=production

CMD ["node", "dist/index.js"]
