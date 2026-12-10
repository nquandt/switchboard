/**
 * Encryption of stored secrets: AES-256-GCM with a key that is not in the database (`SWITCHBOARD_SEAL_KEY`, base64 of
 * 32 bytes; in Azure a Key Vault secret reference of the container app). The Blob Storage replica of the database thus
 * holds no usable secret. The associated data binds a sealed value to its row, so a value cannot be moved to another
 * person or upstream.
 */
export class Sealer {
  private constructor(private readonly key: CryptoKey) {}

  static async fromBase64(value: string): Promise<Sealer> {
    const raw = Buffer.from(value, "base64");
    if (raw.length !== 32) throw new Error("the seal key must be 32 bytes, base64");
    return new Sealer(await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]));
  }

  static newKey(): string {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
  }

  async seal(plain: string, context: string): Promise<Uint8Array> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) },
      this.key,
      new TextEncoder().encode(plain),
    );
    const out = new Uint8Array(12 + data.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(data), 12);
    return out;
  }

  /** Throws when the value was changed, sealed with another key, or sealed for another context. */
  async open(sealed: Uint8Array, context: string): Promise<string> {
    const bytes = new Uint8Array(sealed);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(context) },
      this.key,
      bytes.slice(12),
    );
    return new TextDecoder().decode(plain);
  }
}
