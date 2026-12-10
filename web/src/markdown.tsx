// A small Markdown renderer for the setup steps of a preset: paragraphs, lists, tables, **bold**, `code` and
// [links](https://...). The text comes from the presets in the repository; it is rendered as React elements, never as
// HTML. A `code` span that is a URL gets a copy button.
import { useState, type ReactNode } from "react";
import { cx } from "./ui.tsx";

/** Fills `{{baseUrl}}` and `{{callbackUrl}}` from the address of switchboard. */
export function fillSetup(text: string, baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const values: Record<string, string> = { baseUrl: base, callbackUrl: `${base}/connect/callback` };
  return text.replace(/\{\{(\w+)\}\}/g, (all, key: string) => values[key] ?? all);
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="ml-1 rounded border border-slate-300 px-1 text-[10px] text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? "copied" : "copy"}
    </button>
  );
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const key = out.length;
    if (match[1] !== undefined) {
      const code = match[1];
      out.push(
        <span key={key} className="whitespace-nowrap">
          <code className="mono rounded bg-slate-100 px-1 text-[0.9em] dark:bg-slate-800">{code}</code>
          {/^https?:\/\/\S+$/.test(code) && <CopyButton text={code} />}
        </span>,
      );
    } else if (match[2] !== undefined) {
      out.push(<strong key={key}>{inline(match[2])}</strong>);
    } else {
      out.push(
        <a key={key} className="text-sky-700 underline dark:text-sky-400" href={match[4]} target="_blank" rel="noreferrer">
          {match[3]}
        </a>,
      );
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));

/** Renders the Markdown of one setup step. */
export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = text.split(/\n{2,}/);
  return (
    <div className={cx("space-y-2 text-sm", className)}>
      {blocks.map((block, index) => {
        const lines = block.split("\n");
        if (lines.every((line) => line.trim().startsWith("|"))) {
          const [head, , ...rows] = lines;
          return (
            <div key={index} className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr>{cells(head!).map((cell, i) => <th key={i} className="border-b border-slate-200 px-1 py-0.5 text-left dark:border-slate-700">{inline(cell)}</th>)}</tr>
                </thead>
                <tbody>
                  {rows.map((row, r) => (
                    <tr key={r}>{cells(row).map((cell, i) => <td key={i} className="border-b border-slate-100 px-1 py-0.5 align-top dark:border-slate-800">{inline(cell)}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (lines.every((line) => /^\s*- /.test(line))) {
          return <ul key={index} className="list-disc space-y-0.5 pl-5">{lines.map((line, i) => <li key={i}>{inline(line.replace(/^\s*- /, ""))}</li>)}</ul>;
        }
        if (lines.every((line) => /^\s*\d+\. /.test(line))) {
          return <ol key={index} className="list-decimal space-y-0.5 pl-5">{lines.map((line, i) => <li key={i}>{inline(line.replace(/^\s*\d+\. /, ""))}</li>)}</ol>;
        }
        return <p key={index}>{inline(lines.join(" "))}</p>;
      })}
    </div>
  );
}
