// Copied from nquandt/orchestra packages/handoff (which came from nquandt/sand src/handoff). Keep the copies in step.
/**
 * The handoff library: one writer and many readers for one SQLite database
 * that Litestream keeps in a blob store.
 *
 * Each instance starts as a reader. It becomes the writer only after it holds
 * the lease and has restored the latest data. The writer before it syncs
 * before it releases the lease, thus the restore gets each committed write.
 *
 * A platform can move the traffic to a new instance a long time before it
 * stops the old one. Thus an instance that gets a write and is not the writer
 * asks the writer for the role. The writer syncs, releases the lease, and
 * stays a reader. Run only one instance that can write for each revision:
 * two such instances that get writes would move the role all the time.
 *
 * This file has the sequence only. It does not know Azure or Litestream: the
 * `Lock` and the `Replica` do that work (see `azure.ts`). Thus a test can run
 * the sequence with substitutes, and a different service can use it.
 */

/** A request cannot get a database now. The caller must try again. HTTP: 503 with `Retry-After`. */
export class UnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds = 1,
  ) {
    super(message);
    this.name = "UnavailableError";
  }
}

/** A different process has the lease now. The instance must stop its writes immediately. */
export class LeaseLost extends Error {
  constructor(message = "a different process has the lease") {
    super(message);
    this.name = "LeaseLost";
  }
}

/** The write lock. The instance that holds the lease is the writer. */
export interface Lock {
  /** Try to get the lease. False: a different process holds it. */
  acquire(seconds: number): Promise<boolean>;
  /** Extend the lease. Throw `LeaseLost` if it is gone; a different error means "not known". */
  renew(): Promise<void>;
  /** Give the lease back immediately. */
  release(): Promise<void>;
  /** Increase the epoch number in the lock, and return the new number. Only the holder can do this. */
  nextEpoch(): Promise<number>;
  /** Ask the holder to give the lease to a different instance. */
  request(): Promise<void>;
  /** A mark that changes with each `request`. */
  requests(): Promise<string>;
}

/** A replication that runs. */
export interface Replication {
  /** Do a last sync, then stop. */
  stop(): Promise<void>;
  /** Stop immediately, with no sync. For a writer that lost its lease. */
  kill(): void;
  /** Resolves when the replication stops, for any cause. */
  readonly exited: Promise<unknown>;
}

/** The copy of the database in the blob store. */
export interface Replica<D> {
  /** True if the blob store has a copy. */
  exists(): Promise<boolean>;
  /** Open the copy directly from the blob store, read-only. */
  openReader(): Promise<D>;
  /** Replace the local file with the latest copy. If there is no copy, remove the local file only. */
  restore(path: string): Promise<void>;
  /** Start to send the changes of the local file to the blob store. */
  replicate(path: string): Replication;
}

export type Role = "starting" | "reader" | "writer" | "stopped";

export interface HandoffOptions<D> {
  lock: Lock;
  replica: Replica<D>;
  /** The path of the local database file. Use a disk that only this instance has. */
  path: string;
  /** Open the local file to write. Set the pragmas and run the schema migrations here: only the writer runs it. */
  openWriter(path: string): D;
  /** "reader": this instance never tries to get the lease. Default "writer". */
  mode?: "writer" | "reader";
  /** The length of the lease. Default 30. */
  leaseSeconds?: number;
  /** The time between two renewals. Default 10 000. */
  renewMs?: number;
  /** The time between two tries to get the lease, or to find the first copy. Default 1 000. */
  retryMs?: number;
  /** The longest time that a write waits for the writer role. Default 5 000. */
  holdMs?: number;
  /** The time between two checks of the writer for a request to give the role away. Default 1 000. */
  checkMs?: number;
  log?: (message: string) => void;
}

interface Closable {
  close(): void;
}

export class Handoff<D extends Closable> {
  private state: Role = "starting";
  private reader: D | null = null;
  private writer: D | null = null;
  private replication: Replication | null = null;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private renewedAt = 0;
  /** The request mark when this instance became the writer. */
  private requestMark = "";
  private requestedAt = 0;
  /** This instance gave the role away. It does not try to get the lease again before this time. */
  private retiredUntil = 0;
  private busy = false;
  /** A different instance held the lease at the last try. */
  private contended = false;
  private holds = new Set<() => void>();
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private readonly writerListeners = new Set<() => void>();
  private currentEpoch = 0;

  private readonly leaseSeconds: number;
  private readonly renewMs: number;
  private readonly retryMs: number;
  private readonly holdMs: number;
  private readonly checkMs: number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: HandoffOptions<D>) {
    this.leaseSeconds = options.leaseSeconds ?? 30;
    this.renewMs = options.renewMs ?? 10_000;
    this.retryMs = options.retryMs ?? 1_000;
    this.holdMs = options.holdMs ?? 5_000;
    this.checkMs = options.checkMs ?? 1_000;
    this.log = options.log ?? ((message) => console.log(`handoff: ${message}`));
  }

  get role(): Role {
    return this.state;
  }

  /** The epoch number of this writer. 0 if this instance was never the writer. */
  get epoch(): number {
    return this.currentEpoch;
  }

  /** True if a read can get a database now. Use it for the readiness probe. */
  get ready(): boolean {
    return this.state !== "stopped" && (this.writer !== null || this.reader !== null);
  }

  /** Subscribe to writer promotions. The listener also runs immediately when this instance is already the writer. */
  onWriter(listener: () => void): () => void {
    this.writerListeners.add(listener);
    if (this.state === "writer") this.notifyWriter(listener);
    return () => this.writerListeners.delete(listener);
  }

  private notifyWriter(listener?: () => void): void {
    for (const notify of listener ? [listener] : this.writerListeners) {
      try {
        notify();
      } catch (error) {
        this.log(`a writer listener failed: ${error}`);
      }
    }
  }

  /** Start as a reader, then try to become the writer in the background. */
  async start(): Promise<void> {
    await this.openReader();
    this.loop = this.run();
  }

  /** The database for a read. */
  read(): D {
    const db = this.writer ?? this.reader;
    if (!db) throw new UnavailableError("the database is not ready");
    return db;
  }

  /** The database for a write. It waits a short time for the writer role. */
  async write(): Promise<D> {
    if (this.state === "writer" && this.writer) return this.writer;
    if (this.state !== "stopped" && this.options.mode !== "reader") {
      this.askForRole();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.holds.delete(done);
          resolve();
        };
        const timer = setTimeout(done, this.holdMs);
        this.holds.add(done);
      });
      if (this.state === "writer" && this.writer) return this.writer;
    }
    throw new UnavailableError("this instance is not the writer now");
  }

  /**
   * The first part of a shutdown: refuse writes, do the last sync, and release
   * the lease. Reads continue until `close`.
   */
  async release(): Promise<void> {
    if (this.state === "stopped") return;
    // If the writer gives the role away now, let it complete its last sync.
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 20));
    const wasWriter = this.state === "writer";
    this.state = "stopped";
    this.endHolds();
    this.wake?.();
    await this.loop?.catch(() => {});
    this.stopRenewals();
    if (!wasWriter) return;
    const replication = this.replication;
    this.replication = null;
    try {
      await replication?.stop();
      this.log("the last sync is complete");
    } finally {
      await this.options.lock.release().catch((error) => this.log(`the release of the lease failed: ${error}`));
      this.log("released the lease");
    }
  }

  /** The last part of a shutdown: close the databases. */
  async close(): Promise<void> {
    await this.release();
    this.writer?.close();
    this.reader?.close();
    this.writer = this.reader = null;
  }

  // ---- internals

  /** A write came to this instance, thus the traffic is here now. Ask the writer for the role. */
  private askForRole(): void {
    const now = Date.now();
    if (!this.contended || now < this.retiredUntil || now - this.requestedAt < 3_000) return;
    this.requestedAt = now;
    this.options.lock.request().catch((error) => this.log(`the request for the writer role failed: ${error}`));
  }

  /** The writer: look for a request, and give the role away if there is one. */
  private async check(): Promise<void> {
    if (this.busy || this.state !== "writer") return;
    this.busy = true;
    try {
      if ((await this.options.lock.requests()) === this.requestMark) return;
      if (this.state !== "writer") return;
      this.log("a different instance asked for the writer role");
      this.state = "starting";
      this.retiredUntil = Date.now() + this.leaseSeconds * 1000;
      this.stopRenewals();
      const replication = this.replication;
      this.replication = null;
      try {
        await replication?.stop();
        this.log("the last sync is complete");
      } catch (error) {
        this.log(`the last sync failed: ${error}`);
      }
      this.writer?.close();
      this.writer = null;
      await this.options.lock.release().catch((error) => this.log(`the release of the lease failed: ${error}`));
      this.log("released the lease");
      await this.openReader();
    } catch (error) {
      this.log(`the check for a request failed: ${error}`);
    } finally {
      this.busy = false;
    }
  }

  private endHolds(): void {
    for (const done of [...this.holds]) done();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  private async openReader(): Promise<void> {
    if (this.reader || this.state === "stopped") return;
    try {
      if (!(await this.options.replica.exists())) return;
      this.reader = await this.options.replica.openReader();
      if (this.state === "starting") this.state = "reader";
      this.log("reads use the copy in the blob store");
    } catch (error) {
      this.log(`cannot open the copy in the blob store: ${error}`);
    }
  }

  private async run(): Promise<void> {
    while (this.state !== "stopped") {
      if (this.state === "writer") {
        await this.sleep(this.retryMs);
        continue;
      }
      try {
        if (this.options.mode === "reader" || Date.now() < this.retiredUntil) {
          await this.openReader();
        } else if (await this.options.lock.acquire(this.leaseSeconds)) {
          this.contended = false;
          await this.promote();
          continue;
        } else {
          this.contended = true;
          // A write waits here, thus the traffic is here now.
          if (this.holds.size > 0) this.askForRole();
          if (!this.reader) await this.openReader();
        }
      } catch (error) {
        this.log(`${error}`);
      }
      await this.sleep(this.retryMs);
    }
  }

  private async promote(): Promise<void> {
    const { lock, replica, path } = this.options;
    this.renewedAt = Date.now();
    // The restore can be longer than the lease, thus the renewals start first.
    this.renewTimer = setInterval(() => void this.renew(), this.renewMs);
    try {
      this.currentEpoch = await lock.nextEpoch();
      this.requestMark = await lock.requests();
      await replica.restore(path);
      if (this.state === "stopped" || !this.renewTimer) throw new LeaseLost("the lease ended during the restore");
      this.writer = this.options.openWriter(path);
      const replication = replica.replicate(path);
      this.replication = replication;
      void replication.exited.then(() => {
        if (this.replication === replication) void this.demote("the replication stopped");
      });
    } catch (error) {
      this.stopRenewals();
      this.writer?.close();
      this.writer = null;
      this.replication?.kill();
      this.replication = null;
      await lock.release().catch(() => {});
      throw error;
    }
    if (this.state === ("stopped" as Role)) return;
    this.state = "writer";
    this.log(`this instance is the writer, epoch ${this.currentEpoch}`);
    this.checkTimer = setInterval(() => void this.check(), this.checkMs);
    const reader = this.reader;
    this.reader = null;
    reader?.close();
    this.endHolds();
    this.notifyWriter();
  }

  private stopRenewals(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = null;
  }

  private async renew(): Promise<void> {
    try {
      await this.options.lock.renew();
      this.renewedAt = Date.now();
    } catch (error) {
      // An error that is not "lost" can be a short network problem. The lease is safe
      // until its end, less a margin for a sync that is in progress.
      const margin = Math.min(this.renewMs, (this.leaseSeconds * 1000) / 3);
      const safe = Date.now() - this.renewedAt < this.leaseSeconds * 1000 - margin;
      if (error instanceof LeaseLost || !safe) await this.demote(`the renewal of the lease failed: ${error}`);
      else this.log(`the renewal of the lease failed, try again: ${error}`);
    }
  }

  /** Stop the writes immediately and become a reader again. */
  private async demote(reason: string): Promise<void> {
    if (!this.renewTimer && this.state !== "writer") return;
    this.log(`${reason}; this instance stops its writes`);
    this.stopRenewals();
    const wasStopped = this.state === "stopped";
    if (!wasStopped) this.state = "starting";
    const replication = this.replication;
    this.replication = null;
    // No last sync: a writer without the lease must not upload.
    replication?.kill();
    this.writer?.close();
    this.writer = null;
    // If this instance has the lease still, the next writer must not wait for its end.
    await this.options.lock.release().catch(() => {});
    if (!wasStopped) await this.openReader();
  }
}
