#!/usr/bin/env node
// Backlog #7: a project config holding the frozen pre-e8ed2f4 default
// retry_full_gate_paths list is migrated (key dropped -> current default applies).
import assert from "node:assert/strict";
import { migrateV4Caps, migrateConfig } from "./config-migration.mjs";
import { toRuntimeConfig } from "./config-layout.mjs";
import { resolveRetryFullGatePaths, DEFAULT_RETRY_FULL_GATE_PATHS, matchesFullGatePath } from "./related-gate.mjs";

const OLD = [
  "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "**/package.json", "**/tsconfig*.json", "**/vitest.config.*", "**/vite.config.*", "**/jest.config.*",
  "**/eslint.config.*", "**/.eslintrc*", "**/next.config.*", "**/messages/**", "**/i18n/**", "**/locales/**",
  "**/migrations/**", "**/__mocks__/**", "**/fixtures/**", "**/test-setup*", "**/setupTests*",
  "**/test/setup*", "**/tests/setup*",
];
let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; };
const layout = paths => ({ schema_version: "4.0", tests: paths === undefined ? { retry_gate: "related" } : { retry_gate: "related", retry_full_gate_paths: paths } });
const runtimeGate = l => resolveRetryFullGatePaths(toRuntimeConfig(l));

// 1. old default -> migrated
let r = migrateV4Caps(layout([...OLD]));
ok(r.changed && !("retry_full_gate_paths" in r.layout.tests), "old default dropped");
ok(r.changes.length === 1 && r.changes[0].path === "tests.retry_full_gate_paths", "one migration line");
ok(r.layout.tests.retry_gate === "related", "sibling keys kept");
// 2. resolver returns current default afterwards
ok(JSON.stringify(runtimeGate(r.layout)) === JSON.stringify(DEFAULT_RETRY_FULL_GATE_PATHS), "resolver returns current default");
ok(!matchesFullGatePath("apps/web/messages/ar.json", runtimeGate(r.layout)), "messages no longer force FULL");
// 3. reordered old default -> migrated
r = migrateV4Caps(layout([...OLD].reverse()));
ok(r.changed && !("retry_full_gate_paths" in r.layout.tests), "reordered old default dropped");
// 4. customised lists untouched
for (const custom of [OLD.filter(p => p !== "**/i18n/**"), [...OLD, "docs/**"], [], ["package.json"]]) {
  r = migrateV4Caps(layout(custom));
  ok(!r.changed && JSON.stringify(r.layout.tests.retry_full_gate_paths) === JSON.stringify(custom), `custom list kept (${custom.length})`);
}
// 5. absent key untouched
r = migrateV4Caps(layout(undefined));
ok(!r.changed && !("retry_full_gate_paths" in r.layout.tests), "absent key untouched");
// 6. idempotent
const once = migrateV4Caps(layout([...OLD]));
const twice = migrateV4Caps(once.layout);
ok(!twice.changed && JSON.stringify(twice.layout) === JSON.stringify(once.layout), "idempotent");
// 7. gates section accepted too
r = migrateV4Caps({ schema_version: "4.0", gates: { retry_full_gate_paths: [...OLD] } });
ok(r.changed && !("retry_full_gate_paths" in r.layout.gates), "gates.* old default dropped");
// 8. via migrateConfig on a v4 file
const m = migrateConfig({ schema_version: "4.0", $schema: "x", tests: { retry_full_gate_paths: [...OLD] } });
ok(m.changed && !("retry_full_gate_paths" in m.config.tests), "migrateConfig drops it");

console.log(`test-config-migration-full-gate-paths: ${pass} passed`);
