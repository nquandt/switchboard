#!/usr/bin/env bun
/**
 * Delete the old images of one repository of the container registry, so that the registry stays in the storage that its
 * SKU includes (Basic: 10 GB). The release workflow runs it after the push of a new image, before the deploy.
 *
 *   bun scripts/registry-cleanup.ts --registry <name> --repository <name> --tag <tag being deployed> \
 *     --resource-group <group of the app> --app <container app> [--subscription <id>] [--keep 10]  *     [--keep-tag <tag>]... [--dry-run]
 *
 * It keeps the newest `--keep` version tags (`1.2.3` or `v1.2.3`), the tag being deployed, each `--keep-tag` (for
 * mcp-tunnel: `src-<hash>` of the current sources, so the release copies that image and skips the Rust build), and each
 * image of this repository that the container app uses now (its tag or digest). It deletes every other tag (a commit tag of a branch
 * deploy too) and the untagged manifests. A manifest whose tags all go is deleted with `az acr repository delete`; a
 * manifest that keeps one tag loses only the others (`az acr repository untag`). No ACR Task (`az acr run`/`purge`
 * bills Task time).
 *
 * It deletes nothing when it cannot read the manifests or the app, when the tag being deployed is not in the repository,
 * or (untagged manifests only) when the repository has an image index, whose child manifests have no tag.
 */

import { parseArgs } from "node:util";

export interface Manifest {
  digest: string;
  tags: string[];
  mediaType?: string;
}

export interface CleanupPlan {
  /** Manifests to delete, with their tags. */
  deleteDigests: string[];
  /** Tags to remove from a manifest that keeps another tag. */
  untag: string[];
  /** The tags that stay. */
  keep: string[];
  /** Why the plan deletes less than the rule (empty: none). */
  notes: string[];
}

const VERSION_TAG = /^v?(\d+)\.(\d+)\.(\d+)$/;
const INDEX_TYPES = new Set(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"]);

/** Newest first. Only tags of the form `1.2.3` or `v1.2.3`. */
export function newestVersionTags(tags: string[], count: number): string[] {
  const versions = tags.flatMap((tag) => {
    const match = VERSION_TAG.exec(tag);
    return match ? [{ tag, major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }] : [];
  });
  versions.sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch || a.tag.localeCompare(b.tag));
  return versions.slice(0, count).map((version) => version.tag);
}

/**
 * The tags and digests of `<registry>.azurecr.io/<repository>` among the images of a container app. Other images are
 * not of this repository and protect nothing here. Each reference once (an app can run one image in more than one container).
 */
export function liveReferences(images: string[], registry: string, repository: string): { tags: string[]; digests: string[] } {
  const prefix = `${registry}.azurecr.io/${repository}`.toLowerCase();
  const tags: string[] = [];
  const digests: string[] = [];
  for (const image of images) {
    if (!image.toLowerCase().startsWith(prefix)) continue;
    const rest = image.slice(prefix.length);
    if (rest.startsWith("@")) digests.push(rest.slice(1));
    else if (rest.startsWith(":")) {
      const [tag = "", digest] = rest.slice(1).split("@");
      if (tag) tags.push(tag);
      if (digest) digests.push(digest);
    }
  }
  return { tags: [...new Set(tags)], digests: [...new Set(digests)] };
}

/** What to delete. A pure function: the manifests of the repository, the tag being deployed, and the live images. */
export function cleanupPlan(input: { manifests: Manifest[]; deployTag: string; live: { tags: string[]; digests: string[] }; keepVersions?: number; keepTags?: string[] }): CleanupPlan {
  const keepVersions = input.keepVersions ?? 10;
  const allTags = input.manifests.flatMap((manifest) => manifest.tags);
  if (!allTags.includes(input.deployTag)) {
    return { deleteDigests: [], untag: [], keep: allTags, notes: [`the tag ${input.deployTag} is not in the repository: nothing is deleted`] };
  }
  const keepTags = new Set([...newestVersionTags(allTags, keepVersions), input.deployTag, ...input.live.tags, ...(input.keepTags ?? [])]);
  const liveDigests = new Set(input.live.digests);
  const hasIndex = input.manifests.some((manifest) => manifest.mediaType !== undefined && INDEX_TYPES.has(manifest.mediaType));
  const plan: CleanupPlan = { deleteDigests: [], untag: [], keep: [], notes: [] };
  let untaggedKept = 0;
  for (const manifest of input.manifests) {
    if (liveDigests.has(manifest.digest)) {
      plan.keep.push(...manifest.tags);
      continue;
    }
    if (manifest.tags.length === 0) {
      if (hasIndex) untaggedKept++;
      else plan.deleteDigests.push(manifest.digest);
      continue;
    }
    const kept = manifest.tags.filter((tag) => keepTags.has(tag));
    plan.keep.push(...kept);
    if (kept.length === 0) plan.deleteDigests.push(manifest.digest);
    else plan.untag.push(...manifest.tags.filter((tag) => !keepTags.has(tag)));
  }
  if (untaggedKept) plan.notes.push(`the repository has an image index: its ${untaggedKept} untagged manifests stay (they can be the images of an index)`);
  plan.keep.sort();
  plan.untag.sort();
  plan.deleteDigests.sort();
  return plan;
}

async function az(args: string[]): Promise<string> {
  const command = process.platform === "win32" ? ["cmd", "/c", "az", ...args] : ["az", ...args];
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`az ${args.slice(0, 3).join(" ")} failed:\n${err.trim()}`);
  return out.trim();
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      registry: { type: "string" },
      repository: { type: "string" },
      tag: { type: "string" },
      "resource-group": { type: "string" },
      app: { type: "string" },
      subscription: { type: "string" },
      keep: { type: "string", default: "10" },
      "keep-tag": { type: "string", multiple: true, default: [] },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const { registry, repository, tag, app } = values;
  const group = values["resource-group"];
  const keep = Number(values.keep);
  if (!registry || !repository || !tag || !group || !app || !Number.isInteger(keep) || keep < 1) {
    console.error("usage: bun scripts/registry-cleanup.ts --registry <name> --repository <name> --tag <tag> --resource-group <group> --app <app> [--subscription <id>] [--keep 10] [--keep-tag <tag>]... [--dry-run]");
    process.exit(2);
  }
  const subscription = values.subscription ? ["--subscription", values.subscription] : [];
  const manifests = (JSON.parse(await az(["acr", "manifest", "list-metadata", ...subscription, "--registry", registry, "--name", repository, "--only-show-errors", "-o", "json"])) as { digest: string; tags?: string[] | null; mediaType?: string }[])
    .map((item) => ({ digest: item.digest, tags: item.tags ?? [], mediaType: item.mediaType }));
  // A list, not `containerapp show`: an app that is not there is an empty list; a failure (no access) stops here.
  const images = JSON.parse(
    await az(["containerapp", "list", ...subscription, "--resource-group", group, "--query", `[?name=='${app}'].properties.template.containers[].image | []`, "-o", "json"]),
  ) as string[];
  const live = liveReferences(images, registry, repository);
  const plan = cleanupPlan({ manifests, deployTag: tag, live, keepVersions: keep, keepTags: values["keep-tag"] });
  console.log(`registry cleanup of ${registry}/${repository}: ${manifests.length} manifests; live: ${[...live.tags, ...live.digests].join(", ") || "none"}`);
  for (const note of plan.notes) console.log(`note: ${note}`);
  console.log(`keep: ${plan.keep.join(" ") || "none"}`);
  console.log(`delete ${plan.deleteDigests.length} manifests, untag ${plan.untag.length} tags${values["dry-run"] ? " (dry run: nothing changes)" : ""}`);
  if (!values["dry-run"]) {
    for (const digest of plan.deleteDigests) {
      await az(["acr", "repository", "delete", ...subscription, "--name", registry, "--image", `${repository}@${digest}`, "--yes", "-o", "none"]);
    }
    for (const old of plan.untag) {
      await az(["acr", "repository", "untag", ...subscription, "--name", registry, "--image", `${repository}:${old}`, "-o", "none"]);
    }
    console.log("registry cleanup: done");
  }
}
