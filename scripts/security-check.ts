import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const SRC_DIR = join(ROOT, "src");

const FORBIDDEN_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "Vertex AI host (aiplatform.googleapis.com)", regex: /aiplatform\.googleapis\.com/i },
  { label: "Vertex AI publisher path (publishers/google/models)", regex: /publishers\/google\/models/i },
];

// Only the runtime Vertex AI guard itself may mention aiplatform.googleapis.com.
const ALLOWLIST = new Set(["src/utils/security.ts"]);

function walk(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walk(full));
    } else if (full.endsWith(".ts") || full.endsWith(".js") || full.endsWith(".mjs")) {
      results.push(full);
    }
  }
  return results;
}

const violations: string[] = [];
for (const file of walk(SRC_DIR)) {
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  if (ALLOWLIST.has(rel)) continue;
  const content = readFileSync(file, "utf8");
  for (const { label, regex } of FORBIDDEN_PATTERNS) {
    if (regex.test(content)) {
      violations.push(`${rel}: forbidden ${label}`);
    }
  }
}

if (violations.length > 0) {
  console.error("security-check FAILED:\n" + violations.map((v) => `  - ${v}`).join("\n"));
  process.exit(1);
}

console.log("security-check PASSED: zero Vertex AI references in src/");
