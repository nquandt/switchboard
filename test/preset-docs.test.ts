import { expect, test } from "bun:test";
import { staleDocs } from "../scripts/preset-docs.ts";

test("docs/presets is up to date with presets/ (run: bun scripts/preset-docs.ts)", () => {
  expect(staleDocs()).toEqual([]);
});
