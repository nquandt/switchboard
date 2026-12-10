#!/usr/bin/env bun
/**
 * Writes docs/presets/<name>.md from the presets in presets/ (the fields and the setup steps).
 *
 *   bun scripts/preset-docs.ts           # write the files
 *   bun scripts/preset-docs.ts --check   # exit 1 when a file is not up to date
 *
 * test/preset-docs.test.ts fails when the files are stale. The base URL is shown as `https://<switchboard>`.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { PRESETS, setupSteps, type Preset } from "../src/presets.ts";

export const DOCS_DIR = join(import.meta.dir, "..", "docs", "presets");
const BASE_URL = "https://<switchboard>";

const TYPES: Record<string, string> = {
  string: "text",
  number: "whole number",
  secret: "secret (stored in switchboard's secret store)",
  key: "private key (.pem, imported into switchboard's Key Vault)",
};

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/** The Markdown of one preset. */
export function presetDoc(preset: Preset): string {
  const lines = [
    `# ${preset.title}`,
    "",
    "<!-- Generated from presets/" + preset.name + ".json by scripts/preset-docs.ts. Do not edit. -->",
    "",
    preset.description,
    "",
  ];
  if (preset.preview) lines.push("This preset is a preview.", "");
  if (preset.docs) lines.push(`Server docs: ${preset.docs}`, "");
  lines.push(
    `In the admin area: **Upstreams > Add > ${preset.title}**. The admin area shows these steps with your own address.`,
    "",
    "## Fields",
    "",
    "| Field | Key | Type | Required | Default |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const field of preset.fields) {
    const required = field.required ? "yes" : field.requiredWhen ? `when \`${field.requiredWhen}\` is set` : "no";
    lines.push(`| ${cell(field.label)} | \`${field.key}\` | ${TYPES[field.type ?? "string"]} | ${required} | ${field.default ? `\`${cell(field.default)}\`` : ""} |`);
  }
  lines.push("", "## Setup", "", `Below, \`${BASE_URL}\` is the address of your switchboard.`, "");
  for (const [index, step] of setupSteps(preset, BASE_URL).entries()) {
    lines.push(`### ${index + 1}. ${step.title}`, "", step.body, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** The presets whose doc file is missing or different. */
export function staleDocs(): string[] {
  return PRESETS.filter((preset) => {
    const file = join(DOCS_DIR, `${preset.name}.md`);
    return !existsSync(file) || readFileSync(file, "utf8").replace(/\r\n/g, "\n") !== presetDoc(preset);
  }).map((preset) => preset.name);
}

if (import.meta.main) {
  if (process.argv.includes("--check")) {
    const stale = staleDocs();
    if (stale.length > 0) {
      console.error(`stale preset docs: ${stale.join(", ")}. Run: bun scripts/preset-docs.ts`);
      process.exit(1);
    }
  } else {
    mkdirSync(DOCS_DIR, { recursive: true });
    for (const preset of PRESETS) writeFileSync(join(DOCS_DIR, `${preset.name}.md`), presetDoc(preset));
    console.log(`wrote ${PRESETS.length} files to docs/presets`);
  }
}
