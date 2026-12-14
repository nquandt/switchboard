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

FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e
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
