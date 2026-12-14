# Upgrade a deployment

This document tells a person or an agent how to move a deployed switchboard from one version to a newer version. For
a first deploy and the deploy command, use [deploy.md](deploy.md).

## The files

| File | What it has |
| --- | --- |
| `CHANGELOG.md` | What changed in each version. |
| `docs/upgrades/<version>.md` | The upgrade note of one version: what an operator must do to go from the version before it to this version. |
| `docs/upgrades/unreleased.md` | The upgrade note of the changes that have no version yet. The release renames it to `<version>.md`. |

Each version after 0.14.1 has an upgrade note. For 0.14.1 and before, read the CHANGELOG and the "Upgrade" sections
of [deploy.md](deploy.md). `test/upgrade-notes.test.ts` makes sure of this.

## The format of an upgrade note

An upgrade note starts with a header between two `---` lines. Each line has one key and one value.

| Key | Values | Meaning |
| --- | --- | --- |
| `version` | `<x.y.z>` or `unreleased` | The version of this note. |
| `from` | `<x.y.z>` | The version before it. An upgrade goes through each note in sequence. Do not skip a note. |
| `deploy` | `same-flags`, `new-flags` | `new-flags`: the profile, a secret of the environment `poc` or a setting must change before the deploy. |
| `database` | `none`, `additive`, `changes` | `additive`: a new migration that the version before can still read. `changes`: read the note before you start. |
| `rollback` | `yes`, `no`, `check` | `yes`: a deploy of the version before is possible. `check`: possible, after the step in `## Rollback`. |

The body has these sections, in this sequence. A section with nothing to do contains the line "Nothing.".

1. `## Before the deploy`: the changes to the profile, the secrets, the configuration or Azure.
2. `## The deploy`: the deploy command, if it is not the usual command.
3. `## After the deploy`: what the operator or an admin must do or may do now.
4. `## Checks`: what shows that the upgrade is correct.
5. `## Rollback`: how to go back, and what is lost.

## The procedure

WARNING: Get the approval of the owner before step 5. A deploy changes the service that people and agents use.

1. Find the version that runs: `curl https://<switchboard>/v1/version`.
2. Find the target version. Use a tag `v<x.y.z>`.
3. Make a list of the upgrade notes. Start with the note whose `from` is the version that runs. Stop with the note of
   the target version. If a note is missing, stop and tell the owner.
4. Read each note in sequence. Do each step of `## Before the deploy`. Collect each note with `database: changes` or
   `rollback: no` or `rollback: check`.
5. Deploy the tag: the release workflow on the tag, or `bun scripts/deploy.ts --config <profile> --image-tag v<x.y.z>`
   ([deploy.md](deploy.md), "Deploy").
6. Do the steps of `## After the deploy` of each note, in sequence.
7. Do the checks: `GET /healthz` gives the new image tag, `GET /v1/version` gives the target version, and each
   `## Checks` section of the notes.

## For a release

Before the tag, rename `docs/upgrades/unreleased.md` to `docs/upgrades/<version>.md`, and set `version` in its
header. Make a new `docs/upgrades/unreleased.md` (`from` is the new version) when the next change needs one.
