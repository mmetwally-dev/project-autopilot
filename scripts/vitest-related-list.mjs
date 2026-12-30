#!/usr/bin/env node
// Lists the test files `vitest related <args>` would run, without running them.
// `vitest list` has no `related` support, so use the public vitest/node API
// (parseCLI + createVitest + getRelevantTestSpecifications), resolved from the
// project cwd. Prints one repo-relative path per line; any failure exits 1 so
// gate resume fails closed to a full rerun. Used by gate-resume.mjs.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

try {
  const cwd = process.cwd();
  const req = createRequire(path.join(cwd, "package.json"));
  const { parseCLI, createVitest } = await import(pathToFileURL(req.resolve("vitest/node")).href);
  const { options, filter } = parseCLI(["vitest", "related", ...process.argv.slice(2)]);
  const related = options.related?.length ? options.related : filter;
  if (!Array.isArray(related) || !related.length) throw new Error("missing related inputs");
  options.related = related.map((file) => path.resolve(cwd, file));
  if (options.exclude) {
    options.cliExclude = [].concat(options.exclude);
    delete options.exclude;
  }
  const ctx = await createVitest("test", { ...options, watch: false, run: true });
  try {
    const specs = await ctx.getRelevantTestSpecifications([]);
    const key = (spec) => `${spec.project?.name ?? ""}\0${spec.moduleId}`;
    const eligible = new Set((await ctx.globTestSpecifications([])).map(key));
    if (!specs.length || specs.some((spec) => !eligible.has(key(spec)))) {
      throw new Error("empty or inconsistent related selection");
    }
    const root = options.root || cwd;
    for (const spec of specs) {
      const rel = path.relative(root, spec.moduleId).split(path.sep).join("/");
      fs.writeSync(1, `${spec.project?.name ? `[${spec.project.name}] ${rel}` : rel}\n`);
    }
  } finally {
    await ctx.close();
  }
  process.exit(0);
} catch (err) {
  console.error(String(err?.stack || err));
  process.exit(1);
}
