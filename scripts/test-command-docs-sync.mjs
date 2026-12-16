#!/usr/bin/env node
// Keep the public command tables in README.md and SKILL.md in sync with the
// actual `ap help` output. New CLI routes must be documented in both places.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { usageText } = require("../bin/ap.cjs");
let failed = 0;
let ran = 0;

function check(name, ok, detail = "") {
  ran += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` :: ${detail}`}`);
  if (!ok) failed += 1;
}

function markdownSection(markdown, heading) {
  const startMarker = `## ${heading}`;
  const start = markdown.indexOf(startMarker);
  if (start < 0) return "";
  const bodyStart = start + startMarker.length;
  const next = markdown.indexOf("\n## ", bodyStart);
  return markdown.slice(bodyStart, next < 0 ? markdown.length : next);
}

function commandColumn(sectionText) {
  return sectionText
    .split(/\r?\n/)
    .map((line) => line.match(/^\|\s*(.*?)\s*\|/)?.[1] ?? "")
    .filter(Boolean)
    .join("\n");
}

function routeFromUsageLine(line) {
  const signature = line.trim().split(/\s{2,}/, 1)[0];
  const tokens = signature.split(/\s+/);
  const command = tokens[1];
  const subcommand = tokens[2];
  const routedSubcommands = new Set(["finding", "adapter"]);
  const configSubcommands = new Set(["show", "fill"]);
  if (routedSubcommands.has(command) && subcommand && !/^[<[\"']/.test(subcommand)) {
    return `${command} ${subcommand}`;
  }
  if (command === "config" && configSubcommands.has(subcommand)) {
    return `${command} ${subcommand}`;
  }
  return command;
}

function documentedRoute(sectionText, route, { prefix = "" } = {}) {
  const normalized = sectionText.replace(/\\\|/g, "|").replace(/`/g, "");
  return normalized.includes(`${prefix}${route}`);
}

const help = usageText();
check("ap help text is available", typeof help === "string" && help.startsWith("Project Autopilot"));

const routes = [...new Set(
  help
    .split(/\r?\n/)
    .filter((line) => /^  ap\s+/.test(line))
    .map(routeFromUsageLine)
    .filter(Boolean),
)];
check("ap help exposes command routes", routes.length > 0, help);

const readme = readFileSync(join(ROOT, "README.md"), "utf8");
const skill = readFileSync(join(ROOT, "SKILL.md"), "utf8");
const readmeCommands = markdownSection(readme, "Commands");
const skillCommands = markdownSection(skill, "Command reference");
const readmeCommandColumn = commandColumn(readmeCommands);
const skillCommandColumn = commandColumn(skillCommands);
check("README.md has a Commands section", readmeCommands.length > 0);
check("SKILL.md has a Command reference section", skillCommands.length > 0);

for (const route of routes) {
  check(
    `README documents ap ${route}`,
    documentedRoute(readmeCommandColumn, route, { prefix: "ap " }),
    `missing route from README.md Commands: ap ${route}`,
  );
  check(
    `SKILL documents ${route}`,
    documentedRoute(skillCommandColumn, route),
    `missing route from SKILL.md Command reference: ${route}`,
  );
}

const exactSyntax = [
  ["README note add", readmeCommands, 'ap note "<decision>" [--yes]'],
  ["README note clear", readmeCommands, "ap note --clear"],
  ["README finding drop note", readmeCommands, 'ap finding drop <n> [--note "<why>"] [--yes]'],
  ["SKILL note add", skillCommands, 'note "<decision>" [--yes]'],
  ["SKILL note clear", skillCommands, "note --clear"],
  ["SKILL finding drop note", skillCommands, 'finding drop <n> [--note "<why>"] [--yes]'],
];
for (const [label, text, syntax] of exactSyntax) {
  check(label, text.includes(`\`${syntax}\``), `missing exact syntax: ${syntax}`);
}

console.log(`\n${ran - failed}/${ran} command documentation checks passed`);
if (failed > 0) process.exit(1);
