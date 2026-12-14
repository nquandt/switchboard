# The Azure DevOps MCP sidecar (preset azure-devops-local): the original @azure-devops/mcp package (stdio) behind the
# MCP adapter (docs/adapter.md). Build from the repository root:
#   docker build -f images/azure-devops-mcp/Dockerfile -t azure-devops-mcp .
# The adapter listens on MCP_HOST:MCP_PORT (the Bicep sets 127.0.0.1:8090) and serves /mcp/<organization>. It starts
# one server process for each bearer token, with the token in ADO_MCP_AUTH_TOKEN (-a envvar).
FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
WORKDIR /opt/server
COPY images/azure-devops-mcp/package.json images/azure-devops-mcp/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/adapter/main.ts src/adapter/server.ts src/adapter/child.ts src/adapter/spec.ts /opt/mcp-adapter/
COPY images/azure-devops-mcp/spec.json /etc/mcp-adapter/spec.json
ENV MCP_HOST=127.0.0.1 MCP_PORT=8090 NODE_ENV=production
EXPOSE 8090
# Root: the adapter runs each server process as its own user (MCP_ADAPTER_UID_BASE + slot) with its own HOME.
CMD ["node", "/opt/mcp-adapter/main.ts"]
