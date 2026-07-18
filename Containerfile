FROM oven/bun:1.3.12-slim

WORKDIR /app

# Install dependencies first for better layer caching.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY . .

# Stateless: source maps live in S3-compatible object storage, no volume needed.
EXPOSE 4318
CMD ["bun", "index.ts"]
