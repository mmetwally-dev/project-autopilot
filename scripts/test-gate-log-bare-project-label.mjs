#!/usr/bin/env node
import assert from "node:assert/strict";
import { parseVitestGateLog } from "./gate-log-parser.mjs";
import { timeoutRerunPlan } from "./gate-timeout-rerun.mjs";

const expectedFiles = [
  "tests/unit/admin-branches-status.test.ts",
  "tests/unit/admin-users-status.test.ts",
  "apps/web/src/lib/admin/provisioning/delivery.test.ts",
];

// 1. Real excerpt with bare project label (`node`) and matching summary lines
const bareLabelLog = ` Test Files  3 failed | 784 passed | 5 skipped (792)
      Tests  3 failed | 9114 passed | 20 skipped (9137)
   Start at  02:36:37
   Duration  1768.90s (transform 84.07s, setup 239.26s, import 877.60s, tests 3627.41s, environment 575.71s)


⎯⎯⎯⎯⎯⎯⎯ Failed Tests 3 ⎯⎯⎯⎯⎯⎯⎯

 FAIL   node  tests/unit/admin-branches-status.test.ts > admin branches status service (setBranchStatusLocked) > returns { already: true } with zero DB writes and zero audit rows on idempotent repeats
Error: Hook timed out in 60000ms.
If this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".
 ❯ tests/unit/admin-branches-status.test.ts:151:3
    149|   let sql: AdminBranchSqlPglite;
    150|
    151|   beforeEach(async () => {
       |   ^
    152|     sql = await setupPgliteDb();
    153|   });

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/3]⎯

 FAIL   node  tests/unit/admin-users-status.test.ts > setUserStatusLocked (T045) > enforces max_users capacity on reactivate and writes ADMIN_CAPACITY_DENIED in admin mode only
Error: Hook timed out in 60000ms.
If this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".
 ❯ tests/unit/admin-users-status.test.ts:182:3
    180|   let sql: UserAuthSqlPglite;
    181|
    182|   beforeEach(async () => {
       |   ^
    183|     sql = await setupPgliteDb();
    184|   });

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/3]⎯

 FAIL   node  apps/web/src/lib/admin/provisioning/delivery.test.ts > delivery helper (FR-022) > acquires lease before budget check so a concurrent caller cannot persist BUDGET_EXHAUSTED during the final permitted attempt
Error: Test timed out in 30000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".
 ❯ apps/web/src/lib/admin/provisioning/delivery.test.ts:894:3
    892|   });
    893|
    894|   it('acquires lease before budget check so a concurrent caller cannot…
       |   ^
    895|     activeSql = await createDeliveryPglite();
    896|     const op = await seedAuthCreated(activeSql);

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[3/3]⎯
`;

const parsed = parseVitestGateLog(bareLabelLog);
assert.ok(parsed !== null);
assert.deepEqual(parsed.failureDetails.map(d => d.file), expectedFiles);
assert.equal(parsed.failureDetails.every(d => d.timeout === true), true);
assert.deepEqual(parsed.timeoutFiles, expectedFiles);

// 2. timeoutRerunPlan with configured template returns a plan with the 3 files
const template = 'npx vitest run --exclude "tests/integration/**" {files}';
const plan = timeoutRerunPlan("npx vitest run", template, bareLabelLog);
assert.ok(plan !== null);
assert.deepEqual(plan.files, expectedFiles);
assert.equal(
  plan.commandFor(expectedFiles[0]),
  'npx vitest run --exclude "tests/integration/**" "tests/unit/admin-branches-status.test.ts"',
);

// 3. Bare-label block with a non-timeout Error is not in timeoutFiles
const mixedBareLog = ` Test Files  2 failed | 10 passed (12)
      Tests  2 failed | 50 passed (52)

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL   node  tests/unit/admin-branches-status.test.ts > hook timeout
Error: Hook timed out in 60000ms.

 FAIL   node  tests/unit/real-failure.test.ts > assertion failure
AssertionError: expected 1 to be 2
`;

const mixedParsed = parseVitestGateLog(mixedBareLog);
assert.deepEqual(mixedParsed.failureDetails.map(d => d.file), [
  "tests/unit/admin-branches-status.test.ts",
  "tests/unit/real-failure.test.ts",
]);
assert.deepEqual(mixedParsed.failureDetails.map(d => d.timeout), [true, false]);
assert.deepEqual(mixedParsed.timeoutFiles, ["tests/unit/admin-branches-status.test.ts"]);

// 4. Pipe-delimited `|node|` form still works
const pipedLog = ` Test Files  1 failed | 5 passed (6)
      Tests  1 failed | 10 passed (11)

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  |node|  tests/unit/admin-users-status.test.ts > timeout test
Error: Test timed out in 30000ms.
`;

const pipedParsed = parseVitestGateLog(pipedLog);
assert.deepEqual(pipedParsed.failureDetails.map(d => d.file), ["tests/unit/admin-users-status.test.ts"]);
assert.deepEqual(pipedParsed.failureDetails.map(d => d.timeout), [true]);
assert.deepEqual(pipedParsed.timeoutFiles, ["tests/unit/admin-users-status.test.ts"]);

// 5. Unidentifiable file token stays a non-timeout detail
const unidentifiableLog = ` Test Files  1 failed | 0 passed (1)
      Tests  1 failed | 0 passed (1)

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL   node  not_a_file_token > timeout test
Error: Test timed out in 30000ms.
`;

const unidentifiableParsed = parseVitestGateLog(unidentifiableLog);
assert.equal(unidentifiableParsed.failureDetails.length, 1);
assert.equal(unidentifiableParsed.failureDetails[0].timeout, false);
assert.deepEqual(unidentifiableParsed.timeoutFiles, []);

console.log("All bare project label gate-log tests passed.");
