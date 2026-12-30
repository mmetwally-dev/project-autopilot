// Backlog #3 (j): one-shot lister child. Runs in the TARGET checkout with the
// checkout's own vitest and prints how many test specifications the related
// gate would select vs. how many a full run would run — WITHOUT executing any
// test. argv[2] = path to a JSON spec {repo, files, exclude, config}.
// Output: one line `AUTOPILOT_SELECTED_RATIO={"selected":N,"total":M}`.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export const SELECTED_RATIO_MARKER = "AUTOPILOT_SELECTED_RATIO=";

async function main() {
  const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const repo = path.resolve(spec.repo);
  process.chdir(repo);
  const req = createRequire(path.join(repo, "package.json"));
  const { createVitest } = await import(pathToFileURL(req.resolve("vitest/node")).href);
  const options = {
    watch: false,
    run: true,
    root: repo,
    reporters: [],
    related: spec.files.map((f) => path.resolve(repo, f)),
    ...(Array.isArray(spec.exclude) && spec.exclude.length ? { cliExclude: spec.exclude } : {}),
    ...(spec.config ? { config: path.resolve(repo, spec.config) } : {}),
  };
  const vitest = await createVitest("test", options, {});
  try {
    const key = (s) => `${s.project?.name ?? ""}\u0000${s.moduleId}`;
    const total = new Set((await vitest.globTestSpecifications([])).map(key));
    const selected = new Set((await vitest.getRelevantTestSpecifications([])).map(key));
    // selected must be a subset of the eligible set on the same tree.
    const inSet = [...selected].filter((k) => total.has(k)).length;
    const out = { selected: inSet, total: total.size };
    // Test/diagnostic aid: list the selected / eligible specs (project-qualified).
    if (spec.includeFiles === true) {
      out.selectedFiles = [...selected].map((k) => k.replace("\u0000", ":")).sort();
      out.totalFiles = [...total].map((k) => k.replace("\u0000", ":")).sort();
    }
    process.stdout.write(`\n${SELECTED_RATIO_MARKER}${JSON.stringify(out)}\n`);
  } finally {
    await vitest.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(() => process.exit(0), (err) => {
    process.stderr.write(`selected-ratio lister failed: ${err?.stack || err}\n`);
    process.exit(2);
  });
}
