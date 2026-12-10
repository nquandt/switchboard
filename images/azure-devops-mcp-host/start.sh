#!/bin/sh
# Start the tunnel (restarted when it stops) and the adapter. The iroh key stays on the sandbox disk, so the endpoint
# ID that switchboard pinned stays the same after a resume. The tunnel says hello only after the adapter answers
# GET /healthz (MCP_HOST_READY_PATH), so the first request of a new sandbox does not reach a closed port.
set -e
mkdir -p /var/lib/mcp-host
chmod 700 /var/lib/mcp-host
(while true; do /usr/local/bin/mcp-tunnel host || true; sleep 2; done) &
exec node /opt/mcp-adapter/main.ts
