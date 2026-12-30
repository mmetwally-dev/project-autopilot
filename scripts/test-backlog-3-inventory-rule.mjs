#!/usr/bin/env node
// Backlog #3: "inventory incomplete" findings must list every hit (reviewers)
// and be fixed by re-deriving the whole inventory (planner revision, implementer fix).
import {REVIEW_DEFECT_PATTERN_INSTRUCTION, DEFECT_PATTERN_FIX_INSTRUCTION} from "./review-feedback.mjs";
import {PLAN_REVIEW_DEFECT_PATTERN_INSTRUCTION, PLAN_REVIEW_DEFECT_PATTERN_FIX_INSTRUCTION, PLAN_REVIEW_SEVERITY_LINE} from "./plan-review-rounds.mjs";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

let failed = 0;
function check(name, cond) { if (cond) console.log(`PASS ${name}`); else { console.error(`FAIL ${name}`); failed += 1; } }
const reviewerRule = /run the search yourself[\s\S]*EVERY hit in that one finding, not examples/;
const fixRule = /re-derive the whole inventory by search \(grep the changed contracts across the repo\) and fix every hit/;

check("code_reviewer/verifier instruction carries the rule", reviewerRule.test(REVIEW_DEFECT_PATTERN_INSTRUCTION));
check("plan_reviewer instruction carries the rule", reviewerRule.test(PLAN_REVIEW_DEFECT_PATTERN_INSTRUCTION));
check("plan reviewer severity line (standalone + SpecKit brief) includes it", reviewerRule.test(PLAN_REVIEW_SEVERITY_LINE));
check("implementer fix instruction carries the rule", fixRule.test(DEFECT_PATTERN_FIX_INSTRUCTION));
check("planner revision fix instruction carries the rule", fixRule.test(PLAN_REVIEW_DEFECT_PATTERN_FIX_INSTRUCTION));

// The constants are interpolated into the actual briefs; check the wiring in source.
const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
check("review prompt branch interpolates the reviewer rule", /review \? `[^`]*\$\{DEFECT_PATTERN_REVIEW_INSTRUCTION\}/.test(src));
check("implementer retry feedback interpolates the fix rule", /\$\{DEFECT_PATTERN_FIX_INSTRUCTION\}, do not declare/.test(src));
check("standalone spec + plan revision briefs interpolate the planner fix rule", (src.match(/\(\$\{PLAN_REVIEW_DEFECT_PATTERN_FIX_INSTRUCTION\}\)/g) || []).length >= 3);
const rev = fs.readFileSync(path.join(here, "revision-files-changed.mjs"), "utf8");
check("SpecKit revision briefs use the planner fix rule", /fixRule = PLAN_REVIEW_DEFECT_PATTERN_FIX_INSTRUCTION/.test(rev));
process.exit(failed ? 1 : 0);
