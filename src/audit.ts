/**
 * The audit of tool calls: one JSON line for each call, with the same shape on every interface: the owner, the person, the
 * interface, the caller attributes (for sand: sandbox, session, labels), the tool, the tier, the outcome and the time.
 * Never the arguments, the result or a credential. The admin writes of secrets, keys, agent credentials and the
 * configuration are records of the same shape (`admin.*` events), with names and ids only.
 */
import type { Tier } from "./config.ts";

export interface AuditRecord {
  at: string;
  /**
   * `tool.call`, or an admin write (no value is ever recorded; `owner` is the admin, `upstream` the kind, `tool` the
   * target): `admin.secret.*` and `admin.key.*` (the name), `admin.credential.*` (the agent or service owner, with
   * `attributes.target` and `attributes.upstream`; `connect` is the start of a sign-in, which only the admin's browser
   * can finish), `admin.credential.delete_all` (the kill switch of an upstream: `tool` is the upstream, with
   * `attributes.upstream` and `attributes.count`, the number of connections deleted), `admin.config.save` (the new version id, with
   * `attributes.version`, `basedOn` when given, `change` and the `target` upstream of an upstream change).
   * `request.denied`: a request refused after the caller's token check and before any tool (no `upstream`, `tool` or
   * `tier`; outcome `denied`, with the `reason` in `detail`), such as `profile_mismatch` (auth.ts `sandCaller`).
   */
  event:
    | "tool.call"
    | "request.denied"
    | "admin.secret.put"
    | "admin.secret.delete"
    | "admin.key.put"
    | "admin.key.delete"
    | "admin.credential.put"
    | "admin.credential.delete"
    | "admin.credential.connect"
    | "admin.credential.delete_all"
    | "admin.config.save";
  /** Whose connections the call used (auth.ts `Caller.owner`). */
  owner: string;
  /** The person behind the call, or null (an agent with no person). */
  userId: string | null;
  interface: string;
  attributes: Record<string, string>;
  profile: string | null;
  requestId: string | null;
  upstream: string;
  tool: string;
  tier: Tier | null;
  outcome: "ok" | "tool_error" | "denied" | "credential_missing" | "upstream_error" | "unknown_tool";
  ms: number;
  /** More about the outcome, such as `{ reason, rules }` of a denied call; null when there is nothing more. */
  detail?: Record<string, unknown> | null;
}

export interface AuditSink {
  write(record: AuditRecord): void;
}

export class LogAuditSink implements AuditSink {
  constructor(private readonly log: (line: string) => void = (line) => console.log(line)) {}

  write(record: AuditRecord): void {
    this.log(JSON.stringify(record));
  }
}

export class MemoryAuditSink implements AuditSink {
  readonly records: AuditRecord[] = [];

  write(record: AuditRecord): void {
    this.records.push(record);
  }
}

/** Writes each record to every sink. */
export class TeeAuditSink implements AuditSink {
  constructor(private readonly sinks: AuditSink[]) {}

  write(record: AuditRecord): void {
    for (const sink of this.sinks) sink.write(record);
  }
}
