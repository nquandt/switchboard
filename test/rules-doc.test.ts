import { expect, test } from "bun:test";
import { rulesDocStale } from "../scripts/rules-doc.ts";

test("docs/rules.md is up to date with the schema (run: bun scripts/rules-doc.ts)", () => {
  expect(rulesDocStale()).toBe(false);
});
