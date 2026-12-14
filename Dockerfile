# switchboard. Build from the repository root:
#   docker build -t switchboard .
# The image is the same in each environment: the tenant, the API app, the database and the secrets come from
# variables (README.md, "Configuration"), set by scripts/deploy.ts from a deploy profile.

# Litestream keeps the SQLite file in Blob Storage (src/handoff). The same version and checksums as orchestra and sand:
# the program and the VFS extension (for reads directly from Blob Storage on a replica that is not the writer).
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS litestream
ARG LITESTREAM_VERSION=0.5.18
ARG LITESTREAM_SHA256=d3687b9fd0f2e9426bbd3da828429ff3f1dfc5c9b74d54fdf028e4ee510e7dea
ARG LITESTREAM_VFS_SHA256=a187cbbfa786d689e74a32b19ccf3342c50f5d1ed03bcc2933192ce2f15a6549
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/litestream
RUN base=https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION} \
  && curl -fsSL -o program.tar.gz ${base}/litestream-${LITESTREAM_VERSION}-linux-x86_64.tar.gz \
  && curl -fsSL -o vfs.tar.gz ${base}/litestream-vfs-v${LITESTREAM_VERSION}-linux-amd64.tar.gz \
  && echo "${LITESTREAM_SHA256}  program.tar.gz" | sha256sum -c - \
  && echo "${LITESTREAM_VFS_SHA256}  vfs.tar.gz" | sha256sum -c - \
  && tar xzf program.tar.gz litestream && tar xzf vfs.tar.gz litestream.so \
  && rm program.tar.gz vfs.tar.gz

# The web app (web/), served by the service under /app/. One lockfile for the repository: the package.json files first.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 AS web
WORKDIR /repo
COPY package.json bun.lock ./
COPY web/package.json ./web/package.json
RUN bun install --frozen-lockfile
COPY web ./web
RUN bun run --cwd web build

# The Bun version of mise.toml.
FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
# Litestream and the Azure SDK need the certificates of the public authorities.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=litestream /opt/litestream /opt/litestream
WORKDIR /app
COPY package.json bun.lock ./
COPY web/package.json ./web/package.json
RUN bun install --frozen-lockfile --production --filter switchboard
COPY src ./src
COPY presets ./presets
COPY --from=web /repo/web/dist ./web/dist
ARG IMAGE_TAG=dev
ENV PORT=8080 PATH=/opt/litestream:$PATH LITESTREAM_VFS=/opt/litestream/litestream.so SWITCHBOARD_IMAGE_TAG=${IMAGE_TAG}
USER bun
EXPOSE 8080
CMD ["bun", "src/main.ts"]
