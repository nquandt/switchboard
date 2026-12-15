---
version: unreleased
from: 0.16.1
deploy: same-flags
database: none
rollback: yes
---

# Upgrade to the next version

Only the platform status changes: its database check says `sqliteless` when `SWITCHBOARD_DB_URL` selects sqliteless.
Before, it said `local file` for each store without a blob handoff.

## Before the deploy

Nothing is required.

## The deploy

The usual command.

## After the deploy

Nothing is required.

## Checks

- `GET /healthz` answers, and `GET /v1/version` gives the new version.
- With sqliteless: the platform dashboard shows `database — sqliteless` for Switchboard.

## Rollback

A deploy of 0.16.1 is possible. Its status check says `local file` again; the store does not change.
