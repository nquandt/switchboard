---
version: unreleased
from: 0.16.2
deploy: same-flags
database: none
rollback: yes
---

# Upgrade to the next version

The sand adapter reads `x-sand-profile`, the profile that Sand fixed for the session (docs/rules.md, "How the rules
work"). A Sand that does not send the header sees no change.

## Before the deploy

Nothing is required. A profile that Sand names must be in `profiles` of the configuration, else it grants nothing.

## The deploy

The usual command.

## After the deploy

Nothing is required.

## Checks

- `GET /healthz` answers, and `GET /v1/version` gives the new version.
- A sandbox whose session has a fixed profile sees only the tools of that profile.
- In the admin audit search, outcome `denied`: a `request.denied` record with `profile_mismatch` is a sandbox that
  asked for another profile in its path.

## Rollback

A deploy of 0.16.2 is possible. It ignores `x-sand-profile`: a sandbox gets the profile of its path again, or none.
