# The Azure DevOps MCP host for a sandbox (docs/mcp-hosts.md): the adapter and the original @azure-devops/mcp package
# (as images/azure-devops-mcp), plus `mcp-tunnel host`, which dials the switchboard gateway over iroh.
# Build from the repository root:
#   docker build -f images/azure-devops-mcp-host/Dockerfile -t azure-devops-mcp-host .
# Or make a sandbox disk image: scripts/sandbox-disk.sh azure-devops-mcp-host <group> <disk name>
FROM rust:1-alpine@sha256:2f8c15e04967a212aa08ed42123f793030e0db65b3d5da840b54cc48ef4bd51b AS tunnel
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY tunnel/Cargo.toml tunnel/Cargo.lock ./
COPY tunnel/src ./src
RUN cargo build --release --locked && cp target/release/mcp-tunnel /usr/local/bin/mcp-tunnel

FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
WORKDIR /opt/server
COPY images/azure-devops-mcp/package.json images/azure-devops-mcp/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/adapter/main.ts src/adapter/server.ts src/adapter/child.ts src/adapter/spec.ts /opt/mcp-adapter/
COPY images/azure-devops-mcp/spec.json /etc/mcp-adapter/spec.json
COPY --from=tunnel /usr/local/bin/mcp-tunnel /usr/local/bin/mcp-tunnel
COPY images/azure-devops-mcp-host/start.sh /usr/local/bin/mcp-host
RUN chmod 755 /usr/local/bin/mcp-host
ENV MCP_HOST=127.0.0.1 MCP_PORT=8090 NODE_ENV=production MCP_TUNNEL_KEY_FILE=/var/lib/mcp-host/key
# The sandbox gives GATEWAY_ID, HOST_NAME and JOIN_TOKEN. Root: the adapter runs each server process as its own user.
CMD ["/usr/local/bin/mcp-host"]
