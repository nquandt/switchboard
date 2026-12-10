import { expect, test } from "bun:test";
import { cleanupPlan, liveReferences, newestVersionTags, type Manifest } from "../scripts/registry-cleanup.ts";

const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const manifest = (digest: string, ...tags: string[]): Manifest => ({ digest, tags, mediaType: "application/vnd.docker.distribution.manifest.v2+json" });
/** Versions 0.1.0 to 0.<n>.0, each its own manifest sha256:v<minor>. */
const versions = (n: number) => Array.from({ length: n }, (_, index) => manifest(`sha256:v${index + 1}`, `0.${index + 1}.0`));
const none = { tags: [], digests: [] };

test("newestVersionTags: numeric order, newest first, other tags are not versions", () => {
  expect(newestVersionTags(["0.9.0", "0.10.0", "0.2.1", "abc1234", "0.10.0-rc1", "v1.0.0", "latest"], 3)).toEqual(["v1.0.0", "0.10.0", "0.9.0"]);
  expect(newestVersionTags(["v0.8.1", "v0.8.0", "0.1.0-c93da1c"], 10)).toEqual(["v0.8.1", "v0.8.0"]);
});

test("keeps the newest 10 version tags and deletes the older ones and the commit tags", () => {
  const manifests = [...versions(13), manifest("sha256:c1", "d198235"), manifest("sha256:c2", "5cc3faf")];
  const plan = cleanupPlan({ manifests, deployTag: "0.13.0", live: none });
  expect(plan.deleteDigests).toEqual(["sha256:c1", "sha256:c2", "sha256:v1", "sha256:v2", "sha256:v3"]);
  expect(plan.untag).toEqual([]);
  expect(plan.keep).toHaveLength(10);
  expect(plan.keep).not.toContain("0.3.0");
  expect(plan.notes).toEqual([]);
});

test("the live tag and the tag being deployed stay, also when they are old or not versions", () => {
  const manifests = [...versions(12), manifest("sha256:c1", "d198235")];
  const plan = cleanupPlan({ manifests, deployTag: "d198235", live: { tags: ["0.1.0"], digests: [] } });
  expect(plan.keep).toContain("0.1.0");
  expect(plan.keep).toContain("d198235");
  expect(plan.deleteDigests).toEqual(["sha256:v2"]);
});

test("a live digest keeps its manifest and all its tags", () => {
  const plan = cleanupPlan({ manifests: [...versions(11), manifest("sha256:old", "abc1234")], deployTag: "0.11.0", live: { tags: [], digests: ["sha256:v1"] } });
  expect(plan.deleteDigests).toEqual(["sha256:old"]);
  expect(plan.keep).toContain("0.1.0");
});

test("a manifest that keeps one tag loses only its other tags", () => {
  const plan = cleanupPlan({ manifests: [manifest("sha256:a", "0.2.0", "abc1234"), manifest("sha256:b", "0.1.0")], deployTag: "0.2.0", live: none, keepVersions: 1 });
  expect(plan.untag).toEqual(["abc1234"]);
  expect(plan.deleteDigests).toEqual(["sha256:b"]);
});

test("untagged manifests are deleted", () => {
  const plan = cleanupPlan({ manifests: [manifest("sha256:a", "0.1.0"), manifest("sha256:u1"), manifest("sha256:u2")], deployTag: "0.1.0", live: none });
  expect(plan.deleteDigests).toEqual(["sha256:u1", "sha256:u2"]);
});

test("with an image index in the repository, the untagged manifests stay", () => {
  const manifests = [{ digest: "sha256:i", tags: ["0.1.0"], mediaType: OCI_INDEX }, manifest("sha256:u1"), manifest("sha256:old", "abc")];
  const plan = cleanupPlan({ manifests, deployTag: "0.1.0", live: none });
  expect(plan.deleteDigests).toEqual(["sha256:old"]);
  expect(plan.notes).toHaveLength(1);
});

test("nothing is deleted when the tag being deployed is not in the repository", () => {
  const plan = cleanupPlan({ manifests: [...versions(20), manifest("sha256:u")], deployTag: "0.21.0", live: none });
  expect(plan.deleteDigests).toEqual([]);
  expect(plan.untag).toEqual([]);
  expect(plan.notes[0]).toContain("0.21.0");
});

test("v-prefixed version tags (Agent Plane, Footing) count as versions", () => {
  const manifests = Array.from({ length: 12 }, (_, index) => manifest(`sha256:${index}`, `v0.${index}.0`));
  const plan = cleanupPlan({ manifests, deployTag: "v0.11.0", live: { tags: ["v0.10.0"], digests: [] } });
  expect(plan.deleteDigests).toEqual(["sha256:0", "sha256:1"]);
});

test("a --keep-tag stays (mcp-tunnel's src-<hash>); other src- tags go", () => {
  const manifests = [manifest("sha256:a", "v0.2.0", "src-aaaa"), manifest("sha256:b", "v0.1.0", "src-bbbb"), manifest("sha256:c", "src-cccc")];
  const plan = cleanupPlan({ manifests, deployTag: "v0.2.0", live: none, keepVersions: 1, keepTags: ["src-aaaa", "src-cccc"] });
  expect(plan.keep).toEqual(["src-aaaa", "src-cccc", "v0.2.0"]);
  expect(plan.deleteDigests).toEqual(["sha256:b"]);
  expect(plan.untag).toEqual([]);
});

test("liveReferences: only the images of this repository, by tag or by digest", () => {
  const images = [
    "exampleacr.azurecr.io/sand-control:0.23.0",
    "exampleacr.azurecr.io/sand-control@sha256:abc",
    "exampleacr.azurecr.io/sand-control:0.22.0@sha256:def",
    "exampleacr.azurecr.io/iroh-relay:1.6.0",
    "other.azurecr.io/sand-control:9.9.9",
    "exampleacr.azurecr.io/sand-control-extra:1.0.0",
  ];
  expect(liveReferences(images, "exampleacr", "sand-control")).toEqual({ tags: ["0.23.0", "0.22.0"], digests: ["sha256:abc", "sha256:def"] });
  expect(liveReferences([], "exampleacr", "sand-control")).toEqual({ tags: [], digests: [] });
  // The same image in two containers (an app and its sidecar) is one reference.
  expect(liveReferences(["r.azurecr.io/footing:v0.1.3", "r.azurecr.io/footing:v0.1.3"], "r", "footing")).toEqual({ tags: ["v0.1.3"], digests: [] });
  // Switchboard's app runs three images of one registry: each repository sees only its own.
  const app = ["sb.azurecr.io/switchboard:v0.11.1", "sb.azurecr.io/azure-devops-mcp:v0.11.1", "sb.azurecr.io/mcp-tunnel:v0.11.1"];
  expect(liveReferences(app, "sb", "mcp-tunnel")).toEqual({ tags: ["v0.11.1"], digests: [] });
  expect(liveReferences(app, "sb", "switchboard")).toEqual({ tags: ["v0.11.1"], digests: [] });
});
