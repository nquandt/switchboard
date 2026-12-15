---
version: unreleased
from: 0.15.0
deploy: same-flags
database: none
rollback: yes
---

# Upgrade to the next version (unreleased)

The new store is optional. A deploy with the same profile (no `store`) changes nothing: the file store, Litestream and
the writer handoff work as before.

## Before the deploy

Nothing is required. To move a deployment to sqliteless (platform ADR 0017) with this deploy, see "The store" in
[deploy.md](../deploy.md), and do these steps first:

1. Stop switchboard, so that nothing writes (for example, deactivate its active revision). The writer does its last
   sync to Blob Storage at the stop.
2. Get the current database: `litestream restore -o switchboard.db abs://<storage account>@sqlite/switchboard` (a
   sign-in with read access to the storage account).
3. Import it into the switchboard database of sqliteless with `warden import` (the sqliteless README has the
   arguments).
4. Set the secret `SWITCHBOARD_DB_TOKEN` (the bearer token of that database) in the environment of the deploy, and add
   `"store": { "url": "https://<host>/switchboard/" }` to the profile (`SWITCHBOARD_DEPLOY_PROFILE`).

## The deploy

The usual command. With `store` in the profile, the deploy needs `SWITCHBOARD_DB_TOKEN` in its environment (the
release workflow gives the secret of the same name to the Deploy step); without it the deploy stops with exit code 2
before any Azure call.

## After the deploy

Nothing is required.

## Checks

- `GET /healthz` answers, and `GET /v1/version` gives the new version.
- With sqliteless: the log line at the start says `database sqliteless (Hrana)`; the admin area shows the
  configuration and the stored connections of before.

## Rollback

A deploy of 0.15.0 is possible with the profile without `store`. After a move to sqliteless: remove `store` from the
profile and deploy. The file store then restores its last copy from Blob Storage: the writes made on sqliteless are
not in it.
