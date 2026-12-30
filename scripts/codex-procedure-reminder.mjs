#!/usr/bin/env node
// Optional Codex lifecycle hook for a local Project Autopilot workflow.
// Reminds the model to read an operator-written procedure file before it starts
// or resumes a mission or publishes the skill. Configure it with environment
// variables: AP_REMINDER_MEMORY_FILE (default ~/.codex/operations-memory.md) and
// AP_REMINDER_PROJECT_ROOTS (path-delimited list of project folders; default none).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const memoryFile = process.env.AP_REMINDER_MEMORY_FILE || path.join(os.homedir(), ".codex", "operations-memory.md");
const projectRoots = (process.env.AP_REMINDER_PROJECT_ROOTS || "").split(path.delimiter).filter(Boolean);

function inProject(cwd) {
  return projectRoots.some(root => cwd === root || cwd.startsWith(`${root}/`));
}

function normalize(text) {
  return text.normalize("NFKC").replace(/[\u064B-\u065F\u0670\u0640]/g, "").toLowerCase();
}

function relevantPrompt(prompt) {
  const text = normalize(prompt);
  const mission = /(?:مهم[هة]|mission|autopilot|\bap\s+(?:run|plan)\b|است[اأإئ]ن[ا]?ف|نست[اأإئ]ن[ا]?ف|استكمل|نكمل|اكمل|ابد[اأ]|تابع|نواصل|resume|restart|continue|start\s+(?:the\s+)?mission)/u.test(text);
  const production = /(?:برود|برودكشن|prod(?:uction)?|نشر\s+المهار|تحديث\s+المهار|نقل\s+المهار|نسخ[هة]\s+الانتاج|نشر.{0,35}(?:git|github|npm)|(?:publish|release).{0,35}(?:git|github|npm)|sync\s+(?:the\s+)?skill|release\s+(?:the\s+)?skill)/u.test(text);
  return {mission, production};
}

let input;
try {
  input = JSON.parse(fs.readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}

const event = input.hook_event_name;
const source = input.source;
const cwd = typeof input.cwd === "string" ? input.cwd : "";
const prompt = typeof input.prompt === "string" ? input.prompt : "";
const project = inProject(cwd);
const topics = event === "UserPromptSubmit" ? relevantPrompt(prompt) : {mission: false, production: false};

if (!project && !/project.autopilot|مهار[هة]\s+autopilot/u.test(normalize(prompt))) {
  process.exit(0);
}
if (event === "UserPromptSubmit" && !topics.mission && !topics.production) {
  process.exit(0);
}
if (event === "SessionStart" && !["startup", "resume", "compact"].includes(source)) {
  process.exit(0);
}

const section = topics.production && !topics.mission
  ? "the skill installation and GitHub/npm publication sections"
  : topics.mission && !topics.production
    ? 'the "When starting or resuming a mission" section'
    : "the mission and production procedures";
const message = fs.existsSync(memoryFile)
  ? `Read and follow ${section} from ${memoryFile} before acting. Check the linked Claude source memories for updates. Do not claim the procedures were followed without checking actual run evidence.\n\n${fs.readFileSync(memoryFile, "utf8")}`
  : `The required operating-memory file is missing at ${memoryFile}. Locate the Claude mission and release procedure memories before acting.`;

process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: event,
    additionalContext: message,
  },
}));
