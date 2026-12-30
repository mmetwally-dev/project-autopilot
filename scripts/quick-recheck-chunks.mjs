import { SAFE_FILE_PATH_RE } from "./gate-timeout-rerun.mjs";

// Return null unless every path fits safely. Check the final command after any
// caller-supplied transformation, such as the automatic .autopilot exclude.
export function buildQuickRecheckChunks(template, files, transform = (command) => command) {
  if (typeof template !== "string" || !template.includes("{files}") || !Array.isArray(files)) return null;
  const unique = [...new Set(files)].sort();
  if (!unique.length || unique.some((file) => typeof file !== "string" || !SAFE_FILE_PATH_RE.test(file))) return null;
  const result = [];
  let chunk = [];
  const commandFor = (items) => template.replaceAll("{files}", items.map((file) => `"${file}"`).join(" "));
  const fits = (items) => Buffer.byteLength(transform(commandFor(items)), "utf8") <= 7000;
  const singleFile = /^\s*node\s+\{files\}\s*$/.test(template);
  for (const file of unique) {
    if (!fits([file])) return null;
    if (chunk.length && (singleFile || !fits([...chunk, file]))) {
      result.push({ command: commandFor(chunk), kind: "test", files: chunk });
      chunk = [];
    }
    chunk.push(file);
  }
  if (chunk.length) result.push({ command: commandFor(chunk), kind: "test", files: chunk });
  return result;
}
