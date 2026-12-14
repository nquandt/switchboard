---
version: unreleased
from: 0.14.1
deploy: same-flags
database: none
rollback: check
---

# Upgrade to the next version

## Before the deploy

Nothing. The image is built with Bun 1.4.5 (`oven/bun:1.4.5-slim`). If you run switchboard with no image (`bun
src/main.ts`), run `mise install` in the checkout first.

## The deploy

The usual command.

## After the deploy

Nothing is required. An admin may do these:

- Give a rule an end: the field `expires` (an ISO 8601 date and time with a time zone, such as
  `2027-03-31T18:00:00Z`). From that time the rule grants nothing. A call that only that rule opened is denied with
  the reason `grant_expired`. See [rules.md](../rules.md).
- Remove the rules that ended. The checks of the rule editor warn about each one (`rule_expired`).
- Look for the new audit records `admin.credential.connect`: an admin started the OAuth connect of an agent or a
  service owner. A tool or a query that reads the audit and allows only known events must accept it.

## Checks

- `GET /v1/version` gives the new version.
- In the admin area, "Rules": the configuration loads with no error.

## Rollback

A deploy of 0.14.1 is possible. Before it, remove `expires` from each rule, or remove each rule that has it.
0.14.1 does not know `expires`: it drops the field when it reads the configuration, and the rule then grants again
with no end. A save of the configuration in 0.14.1 also removes the field from the new version.
