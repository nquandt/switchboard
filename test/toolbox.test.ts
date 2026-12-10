import { expect, test } from "bun:test";
import { loadPatterns, loadedTools, searchLimit, searchTools } from "../src/toolbox.ts";

const tools = [
  { name: "github__get_me", description: "Get the signed-in user." },
  { name: "github__add_issue_comment", description: "Add a comment to an issue." },
  { name: "github__create_pull_request", description: "Open a pull request." },
  { name: "github__add_pull_request_review_comment", description: "Add a review comment to a pull request." },
];

test("loadPatterns reads comma separated and repeated patterns, and drops invalid ones", () => {
  expect(loadPatterns(new URL("http://x/mcp?load=a__b,%20c__*&load=a__b&load=bad%20space&load="))).toEqual(["a__b", "c__*"]);
  expect(loadPatterns(new URL("http://x/mcp"))).toEqual([]);
});

test("loadedTools matches whole names, with * for any text", () => {
  const names = (patterns: string[]) => loadedTools(tools, patterns).map((tool) => tool.name);
  expect(names(["github__get_me"])).toEqual(["github__get_me"]);
  expect(names(["github__get"])).toEqual([]);
  expect(names(["github__*pull_request*"])).toEqual(["github__create_pull_request", "github__add_pull_request_review_comment"]);
  expect(names(["*"])).toHaveLength(4);
  expect(names([])).toEqual([]);
  // A dot in a pattern is a dot, not any character.
  expect(loadedTools([{ name: "a__bxc" }], ["a__b.c"])).toEqual([]);
});

test("searchTools ranks name matches before description matches", () => {
  const names = (query: string, limit = 10) => searchTools(tools, query, limit).map((tool) => tool.name);
  expect(names("pull request comment")).toEqual([
    "github__add_pull_request_review_comment",
    "github__create_pull_request",
    "github__add_issue_comment",
  ]);
  expect(names("signed")).toEqual(["github__get_me"]);
  expect(names("pull", 1)).toEqual(["github__create_pull_request"]);
  expect(names("nothing")).toEqual([]);
  expect(names("")).toHaveLength(4);
});

test("searchLimit keeps the limit from 1 to 50", () => {
  expect(searchLimit(undefined)).toBe(10);
  expect(searchLimit(0)).toBe(1);
  expect(searchLimit(500)).toBe(50);
  expect(searchLimit(3.7)).toBe(3);
  expect(searchLimit("5")).toBe(10);
});
