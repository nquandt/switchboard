# The tunnel gateway of MCP hosts (docs/mcp-hosts.md): `mcp-tunnel gateway`, a sidecar of switchboard. The same binary
# as the host in images/azure-devops-mcp-host. Build from the repository root:
#   docker build -f images/mcp-tunnel/Dockerfile -t mcp-tunnel .
FROM rust:1-alpine@sha256:2f8c15e04967a212aa08ed42123f793030e0db65b3d5da840b54cc48ef4bd51b AS tunnel
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY tunnel/Cargo.toml tunnel/Cargo.lock ./
COPY tunnel/src ./src
RUN cargo build --release --locked && cp target/release/mcp-tunnel /usr/local/bin/mcp-tunnel

FROM alpine:3@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
RUN apk add --no-cache ca-certificates && adduser -D -H -u 10001 tunnel
COPY --from=tunnel /usr/local/bin/mcp-tunnel /usr/local/bin/mcp-tunnel
USER tunnel
# The container app gives MCP_TUNNEL_SECRET, MCP_TUNNEL_LISTEN, MCP_TUNNEL_CONTROL_URL and MCP_TUNNEL_CONTROL_TOKEN.
ENTRYPOINT ["/usr/local/bin/mcp-tunnel"]
CMD ["gateway"]
