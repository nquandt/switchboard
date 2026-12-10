// Copied from nquandt/orchestra packages/handoff (which came from nquandt/sand src/handoff). Keep the copies in step.
import { Database, constants } from "bun:sqlite";
import { mkdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { LeaseLost, type Lock, type Replica, type Replication } from "./handoff.ts";

/**
 * The Azure parts of the handoff library:
 * - the lock is a lease on the blob `<path>/leader.lock`; a request for the
 *   lease is a write to the blob `<path>/leader.wanted`;
 * - the replica is Litestream on Azure Blob Storage (`abs`).
 *
 * In Azure, the managed identity of the container signs in: there are no
 * keys. The variable AZURE_CLIENT_ID selects a user-assigned identity. For
 * the Azurite emulator, set `endpoint` and the variable
 * LITESTREAM_AZURE_ACCOUNT_KEY.
 */

export interface AzureReplicaOptions {
  /** The storage account. */
  account: string;
  /** The blob container. */
  container: string;
  /** The folder of this database in the container. */
  path: string;
  /** The address of the blob service. Only for the emulator. */
  endpoint?: string;
  /** The time between two syncs to the blob store, for example "1s" (the default) or "60s". A crash loses the writes after the last sync. */
  syncInterval?: string;
  /** The `litestream` program. Default: the variable LITESTREAM_BIN, then "litestream". */
  litestream?: string;
  /** The VFS extension of Litestream. Default: the variable LITESTREAM_VFS, then "/opt/litestream/litestream.so". */
  vfs?: string;
}

const accountKey = () => process.env.LITESTREAM_AZURE_ACCOUNT_KEY;

/** The address of the replica in the form that Litestream reads. */
export function replicaUrl(options: AzureReplicaOptions): string {
  const query = options.endpoint ? `?endpoint=${options.endpoint}` : "";
  return `abs://${options.account}@${options.container}/${options.path}${query}`;
}

async function containerClient(options: AzureReplicaOptions) {
  // The imports are here, thus a service that uses a different store does not load the Azure SDK.
  const { BlobServiceClient, StorageSharedKeyCredential } = await import("@azure/storage-blob");
  const url = options.endpoint ?? `https://${options.account}.blob.core.windows.net`;
  const key = accountKey();
  if (key) {
    return new BlobServiceClient(url, new StorageSharedKeyCredential(options.account, key)).getContainerClient(
      options.container,
    );
  }
  const { DefaultAzureCredential } = await import("@azure/identity");
  return new BlobServiceClient(url, new DefaultAzureCredential()).getContainerClient(options.container);
}

const status = (error: unknown): number | undefined => (error as { statusCode?: number }).statusCode;

/** The lease on the blob `<path>/leader.lock`. */
export class BlobLock implements Lock {
  private lease: import("@azure/storage-blob").BlobLeaseClient | undefined;
  private blob: import("@azure/storage-blob").BlockBlobClient | undefined;

  constructor(private readonly options: AzureReplicaOptions) {}

  private async client() {
    if (this.blob) return this.blob;
    const container = await containerClient(this.options);
    // The deployment makes the container. The emulator starts empty.
    if (this.options.endpoint) await container.createIfNotExists();
    const blob = container.getBlockBlobClient(`${this.options.path}/leader.lock`);
    try {
      await blob.upload("", 0, { conditions: { ifNoneMatch: "*" } });
    } catch (error) {
      // 409: the blob is there. 412: the blob is there and has a lease.
      if (status(error) !== 409 && status(error) !== 412) throw error;
    }
    return (this.blob = blob);
  }

  async acquire(seconds: number): Promise<boolean> {
    const blob = await this.client();
    const lease = blob.getBlobLeaseClient();
    try {
      await lease.acquireLease(seconds);
    } catch (error) {
      if (status(error) === 409) return false;
      throw error;
    }
    this.lease = lease;
    return true;
  }

  async renew(): Promise<void> {
    if (!this.lease) throw new LeaseLost("this instance has no lease");
    try {
      await this.lease.renewLease({ abortSignal: AbortSignal.timeout(5_000) });
    } catch (error) {
      if (status(error) === 409 || status(error) === 412) throw new LeaseLost();
      throw error;
    }
  }

  async release(): Promise<void> {
    const lease = this.lease;
    this.lease = undefined;
    await lease?.releaseLease();
  }

  private async wanted() {
    return (await containerClient(this.options)).getBlockBlobClient(`${this.options.path}/leader.wanted`);
  }

  async request(): Promise<void> {
    const text = `${hostname()} ${new Date().toISOString()}`;
    await (await this.wanted()).upload(text, text.length);
  }

  async requests(): Promise<string> {
    try {
      return (await (await this.wanted()).getProperties({ abortSignal: AbortSignal.timeout(5_000) })).etag ?? "";
    } catch (error) {
      if (status(error) === 404) return "";
      throw error;
    }
  }

  async nextEpoch(): Promise<number> {
    const blob = await this.client();
    if (!this.lease) throw new LeaseLost("this instance has no lease");
    const conditions = { leaseId: this.lease.leaseId };
    const before = Number((await blob.getProperties({ conditions })).metadata?.epoch ?? 0);
    const epoch = (Number.isFinite(before) ? before : 0) + 1;
    await blob.setMetadata({ epoch: String(epoch), holder: hostname(), since: new Date().toISOString() }, { conditions });
    return epoch;
  }
}

let vfsLoaded = false;

/** Litestream with Azure Blob Storage. */
export class LitestreamReplica implements Replica<Database> {
  private readonly bin: string;
  private readonly vfs: string;

  constructor(private readonly options: AzureReplicaOptions) {
    this.bin = options.litestream ?? process.env.LITESTREAM_BIN ?? "litestream";
    this.vfs = options.vfs ?? process.env.LITESTREAM_VFS ?? "/opt/litestream/litestream.so";
  }

  async exists(): Promise<boolean> {
    const container = await containerClient(this.options);
    for await (const _ of container.listBlobsFlat({ prefix: `${this.options.path}/ltx/` })) return true;
    return false;
  }

  async openReader(): Promise<Database> {
    if (!vfsLoaded) {
      // The extension reads the address from the variables of the process when it loads.
      if (process.env.LITESTREAM_REPLICA_URL !== replicaUrl(this.options)) {
        throw new Error(`set the variable LITESTREAM_REPLICA_URL to "${replicaUrl(this.options)}"`);
      }
      const loader = new Database(":memory:");
      loader.loadExtension(this.vfs, "sqlite3_litestreamvfs_init");
      loader.close();
      vfsLoaded = true;
    }
    const db = new Database("file:replica.db?vfs=litestream", constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    // The open does not read. This statement makes sure that reads work.
    db.query("SELECT count(*) FROM sqlite_master").get();
    return db;
  }

  /** Write the configuration file of Litestream, and return its path. */
  private async config(path: string): Promise<string> {
    const file = join(dirname(path), "litestream.yml");
    const lines = [
      // More snapshots give a faster restore.
      "snapshot:",
      "  interval: 1h",
      "  retention: 24h",
      "dbs:",
      `  - path: ${path}`,
      "    replica:",
      "      type: abs",
      `      account-name: ${this.options.account}`,
      `      bucket: ${this.options.container}`,
      `      path: ${this.options.path}`,
      ...(this.options.endpoint ? [`      endpoint: ${this.options.endpoint}`] : []),
      ...(this.options.syncInterval ? [`      sync-interval: ${this.options.syncInterval}`] : []),
    ];
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(file, `${lines.join("\n")}\n`);
    return file;
  }

  async restore(path: string): Promise<void> {
    const config = await this.config(path);
    // A WAL file or Litestream metadata from a database before this one would damage the restored file.
    const meta = join(dirname(path), `.${basename(path)}-litestream`);
    for (const old of [path, `${path}-wal`, `${path}-shm`, meta]) await rm(old, { recursive: true, force: true });
    const child = Bun.spawn(
      [this.bin, "restore", "-config", config, "-if-replica-exists", "-integrity-check", "quick", path],
      { stdout: "inherit", stderr: "inherit" },
    );
    const code = await child.exited;
    if (code !== 0) throw new Error(`"litestream restore" failed with the exit code ${code}`);
  }

  replicate(path: string): Replication {
    const config = join(dirname(path), "litestream.yml");
    const child = Bun.spawn([this.bin, "replicate", "-config", config], { stdout: "inherit", stderr: "inherit" });
    return {
      exited: child.exited,
      kill: () => child.kill("SIGKILL"),
      // Litestream does a last sync when it gets this signal.
      stop: async () => {
        child.kill("SIGTERM");
        const code = await child.exited;
        if (code !== 0) throw new Error(`"litestream replicate" stopped with the exit code ${code}`);
      },
    };
  }
}
