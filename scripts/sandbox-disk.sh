#!/bin/sh
# Make a sandbox disk image from images/<image>/Dockerfile. The Dockerfile builds from the repository root, but
# `aca sandboxgroup disk create --source` uploads the whole folder, so copy only the files the image needs.
# The deploy (scripts/deploy.ts, mcpHosts) does the same with the list DISK_SOURCES; keep the two lists the same.
# Usage: scripts/sandbox-disk.sh <image> <resource group> <sandbox group> <region> <disk name>
set -eu
image=$1 rg=$2 group=$3 region=$4 name=$5
root=$(cd "$(dirname "$0")/.." && pwd)
ctx=$(mktemp -d)
trap 'rm -rf "$ctx"' EXIT
cd "$root"
for path in tunnel/Cargo.toml tunnel/Cargo.lock tunnel/src src/adapter images/azure-devops-mcp "images/$image"; do
  mkdir -p "$ctx/$(dirname "$path")"
  cp -R "$path" "$ctx/$path"
done
cp "images/$image/Dockerfile" "$ctx/Dockerfile"
# Git Bash on Windows: give aca.exe a Windows path.
source=$ctx
if command -v cygpath >/dev/null 2>&1; then source=$(cygpath -w "$ctx"); fi
aca sandboxgroup disk create -g "$rg" --group "$group" --region "$region" --name "$name" --source "$source"
