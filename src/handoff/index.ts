// Copied from nquandt/orchestra packages/handoff (which came from nquandt/sand src/handoff). Keep the copies in step.
/**
 * The handoff library: one SQLite writer and many readers, with Litestream on Azure Blob Storage and a blob lease
 * that selects the writer. Used by the sand control plane (src/control/serve.ts) and by orchestra-control
 * (services/orchestra-control/src/main.ts). It knows no service: the sequence is in handoff.ts, the Azure parts in
 * azure.ts.
 */
export * from "./handoff.ts";
export * from "./azure.ts";
