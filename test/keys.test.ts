import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { KeyVaultKeyStore, KeyFormatError, namesKey, rsaPrivateJwk } from "../src/keys.ts";
import { KeyVaultSecretStore } from "../src/secrets.ts";
import { fakeVault } from "./fake-vault.ts";

const VAULT = "https://switchboard-kv.vault.azure.net";
// Keys made for the run: no key material is in the repository.
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const rsaPem = rsa.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const rsaPkcs8 = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ecPem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = rsa.publicKey.export({ type: "spki", format: "pem" }).toString();
const noSleep = async () => {};

describe("PEM to JWK", () => {
  test("reads an RSA private key in PKCS#1 and PKCS#8, with the same RFC 7638 thumbprint", () => {
    const one = rsaPrivateJwk(rsaPem);
    const two = rsaPrivateJwk(rsaPkcs8);
    expect(one.jwk).toMatchObject({ kty: "RSA", e: "AQAB" });
    expect(one.jwk.d).toBeString();
    expect(one.thumbprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(two.thumbprint).toBe(one.thumbprint);
  });

  test("refuses a public key, an EC key and text that is no key", () => {
    expect(() => rsaPrivateJwk(publicPem)).toThrow(KeyFormatError);
    expect(() => rsaPrivateJwk(ecPem)).toThrow("not an RSA key");
    expect(() => rsaPrivateJwk("-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----\n")).toThrow(KeyFormatError);
  });
});

describe("Key Vault keys", () => {
  test("imports a sign-only RSA key as managed-<name>, lists it, recovers a deleted name, and deletes it", async () => {
    const vault = fakeVault(VAULT);
    const store = new KeyVaultKeyStore(`${VAULT}/`, vault.identity, { fetch: vault.fetch, sleep: noSleep });
    const imported = await store.import("github-app-key", rsaPem, "user:admin-1");
    expect(imported).toMatchObject({ name: "github-app-key", keyUrl: `${VAULT}/keys/managed-github-app-key`, kid: `${VAULT}/keys/managed-github-app-key/v1` });
    const stored = vault.keys.get("managed-github-app-key")!;
    expect(stored.jwk).toMatchObject({ kty: "RSA", key_ops: ["sign"] });
    expect(stored.tags).toEqual({ updatedBy: "user:admin-1", thumbprint: imported.thumbprint });
    // Nothing of the private key in the answer.
    expect(JSON.stringify(imported)).not.toContain(String(stored.jwk.d));

    vault.keys.set("not-managed", { jwk: {}, version: 1, updated: 1, tags: {} });
    expect(await store.list()).toEqual([{ name: "github-app-key", kid: `${VAULT}/keys/managed-github-app-key`, updatedAt: expect.any(String) }]);

    await store.delete("github-app-key");
    expect(await store.list()).toEqual([]);
    // The vault keeps the deleted key (soft delete): a new import of the name recovers it first.
    const again = await store.import("github-app-key", rsaPem, "user:admin-1");
    expect(again.kid).toBe(`${VAULT}/keys/managed-github-app-key/v1`);
    expect(vault.requests.some((request) => request.method === "POST" && request.path === "/deletedkeys/managed-github-app-key/recover")).toBe(true);
    await expect(store.import("Bad_Name", rsaPem, "user:admin-1")).rejects.toThrow(KeyFormatError);
    await expect(store.import("ec", ecPem, "user:admin-1")).rejects.toThrow(KeyFormatError);
  });

  test("a keyUrl names a key with or without its version", () => {
    expect(namesKey(`${VAULT}/keys/managed-a`, `${VAULT}/keys/managed-a`)).toBe(true);
    expect(namesKey(`${VAULT}/keys/managed-a/abc`, `${VAULT}/keys/managed-a`)).toBe(true);
    expect(namesKey(`${VAULT}/keys/managed-ab`, `${VAULT}/keys/managed-a`)).toBe(false);
  });
});

test("a managed secret whose name was deleted is recovered, then written", async () => {
  const vault = fakeVault(VAULT);
  const store = new KeyVaultSecretStore(VAULT, vault.identity, { fetch: vault.fetch, sleep: noSleep });
  await store.put("gh-oauth-client-secret", "first", "user:admin-1");
  await store.delete("gh-oauth-client-secret", "user:admin-1");
  await store.put("gh-oauth-client-secret", "second", "user:admin-1");
  expect(await store.get("gh-oauth-client-secret")).toBe("second");
  expect(vault.requests.filter((request) => request.method === "POST").map((request) => request.path)).toEqual(["/deletedsecrets/managed-gh-oauth-client-secret/recover"]);
  expect(() => new KeyVaultSecretStore(`${VAULT}/secrets`, vault.identity)).toThrow("HTTPS URI of a Key Vault");
});
