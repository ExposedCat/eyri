FROM denoland/deno:2.5.4 AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

ARG TARGETARCH
ADD --chmod=644 https://github.com/chelokot/sqoolite/releases/download/v2.0.0/libsqoolite-deno-linux-${TARGETARCH}.so /usr/local/lib/libsqoolite.so
ENV DENO_SQLITE_PATH=/usr/local/lib/libsqoolite.so

WORKDIR /app

COPY deno.json deno.lock ./
COPY src ./src

RUN deno cache --allow-import --lock=deno.lock src/main.ts
RUN deno cache --allow-import --lock=deno.lock src/healthcheck.ts src/mcp.ts src/web.ts

CMD ["run", "-A", "src/main.ts"]
