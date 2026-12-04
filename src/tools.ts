import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type Anthropic from "@anthropic-ai/sdk";
import type { RoleId } from "./agents.js";

/** Every session gets its own folder here. The team reads and writes only inside it. */
export const WORKSPACES_ROOT = path.resolve(process.cwd(), "workspaces");

const MAX_FILE_BYTES = 100_000;
const MAX_FILES = 40;
const RUN_TIMEOUT_MS = 20_000;
const MAX_MODEL_OUTPUT = 8_000;

export interface TestSummary {
  passed: number;
  failed: number;
  total: number;
}

export interface ToolContext {
  dir: string;
  role: RoleId;
  signal: AbortSignal;
  onTests: (t: TestSummary) => void;
}

export interface ToolResult {
  ok: boolean;
  output: string; // what the model sees
  detail: string; // one-line description for the UI
  changed?: boolean; // workspace files changed
}

/* ---------- Workspace ---------- */

export const workspaceDir = (id: string) => path.join(WORKSPACES_ROOT, id);

export async function ensureWorkspace(id: string): Promise<string> {
  const dir = workspaceDir(id);
  await fs.mkdir(dir, { recursive: true });
  const pkg = path.join(dir, "package.json");
  try {
    await fs.access(pkg);
  } catch {
    const body = { name: "team-project", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } };
    await fs.writeFile(pkg, JSON.stringify(body, null, 2) + "\n");
  }
  return dir;
}

export async function resetWorkspace(id: string): Promise<void> {
  await fs.rm(workspaceDir(id), { recursive: true, force: true });
}

/** Normalise a relative POSIX path; returns null for anything that could escape the workspace. */
export function cleanRel(rel: unknown): string | null {
  if (typeof rel !== "string" || !rel || rel.length > 200) return null;
  if (rel.includes("\0") || rel.includes("\\") || path.isAbsolute(rel)) return null;
  const norm = path.posix.normalize(rel);
  if (norm === "." || norm.startsWith("..") || norm.startsWith("/")) return null;
  return norm;
}

export function resolveInside(dir: string, rel: unknown): { rel: string; abs: string } | null {
  const clean = cleanRel(rel);
  if (!clean) return null;
  const abs = path.resolve(dir, clean);
  return abs.startsWith(dir + path.sep) ? { rel: clean, abs } : null;
}

export async function listWorkspace(dir: string): Promise<{ path: string; size: number }[]> {
  let entries: string[] = [];
  try {
    entries = (await fs.readdir(dir, { recursive: true })) as string[];
  } catch {
    return [];
  }
  const out: { path: string; size: number }[] = [];
  for (const e of entries) {
    const rel = e.split(path.sep).join("/");
    if (rel.startsWith("node_modules")) continue;
    const st = await fs.stat(path.join(dir, e)).catch(() => null);
    if (st?.isFile()) out.push({ path: rel, size: st.size });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/* ---------- Who may do what ---------- */

const WRITE_RULES: Record<RoleId, { patterns: RegExp[]; help: string }> = {
  product_owner: { patterns: [/^SPEC\.md$/], help: "SPEC.md" },
  developer: { patterns: [/^src\/.+\.(js|mjs|json)$/, /^README\.md$/], help: "src/**/*.js (or .mjs/.json) and README.md" },
  tester: {
    patterns: [/^tests\/.+\.(js|mjs|json|txt|csv)$/, /^TEST_CASES\.md$/, /^TEST_REPORT\.md$/],
    help: "tests/**, TEST_CASES.md and TEST_REPORT.md",
  },
  project_manager: { patterns: [], help: "nothing (read-only)" },
};

const ROLE_TOOLS: Record<RoleId, string[]> = {
  product_owner: ["read_file", "list_files", "write_file"],
  developer: ["read_file", "list_files", "write_file", "run_node"],
  tester: ["read_file", "list_files", "write_file", "run_tests"],
  project_manager: ["read_file", "list_files"],
};

const DEFS: Record<string, Anthropic.Tool> = {
  write_file: {
    name: "write_file",
    description: "Create or overwrite a text file in the shared project workspace. Path is relative, for example src/index.js. Always send the complete file content.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
  read_file: {
    name: "read_file",
    description: "Read a text file from the shared project workspace.",
    input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  list_files: {
    name: "list_files",
    description: "List all files currently in the shared project workspace.",
    input_schema: { type: "object", properties: {} },
  },
  run_node: {
    name: "run_node",
    description: "Run a JavaScript file from src/ or tests/ with Node.js (20 second limit) and return its output. Use for quick smoke checks.",
    input_schema: {
      type: "object",
      properties: { file: { type: "string" }, args: { type: "array", items: { type: "string" } } },
      required: ["file"],
    },
  },
  run_tests: {
    name: "run_tests",
    description: "Run every tests/*.test.js file with the Node.js test runner and return the results, including pass and fail counts.",
    input_schema: { type: "object", properties: {} },
  },
};

export const toolsFor = (role: RoleId): Anthropic.Tool[] => ROLE_TOOLS[role].map((n) => DEFS[n]);

/* ---------- Execution ---------- */

interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs Node on a file inside the workspace. No shell, minimal environment (the API key is NOT passed on). */
function runNode(args: string[], cwd: string, signal: AbortSignal): Promise<ProcResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const cap = (s: string, c: Buffer) => (s.length < 200_000 ? s + c.toString() : s);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", NODE_ENV: "test" };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const child = spawn(process.execPath, args, {
      cwd, env, signal, timeout: RUN_TIMEOUT_MS, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    child.stdout.on("data", (c: Buffer) => (stdout = cap(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = cap(stderr, c)));
    child.on("error", (e) => resolve({ code: null, stdout, stderr: stderr + e.message, timedOut: false }));
    child.on("close", (code, sig) => resolve({ code, stdout, stderr, timedOut: sig === "SIGKILL" }));
  });
}

function clip(text: string, max = MAX_MODEL_OUTPUT): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.65);
  return text.slice(0, head) + "\n...[output trimmed]...\n" + text.slice(-(max - head));
}

export function parseTap(tap: string): TestSummary {
  const num = (re: RegExp) => Number(tap.match(re)?.[1] ?? 0);
  const passed = num(/^# pass (\d+)/m);
  const failed = num(/^# fail (\d+)/m);
  return { passed, failed, total: num(/^# tests (\d+)/m) || passed + failed };
}

const execDisabled = (): ToolResult => ({
  ok: false,
  output: "Code execution is disabled on this server (ENABLE_CODE_EXECUTION=false).",
  detail: "code execution is disabled",
});

export async function executeTool(ctx: ToolContext, name: string, input: Record<string, unknown>): Promise<ToolResult> {
  if (!ROLE_TOOLS[ctx.role].includes(name)) {
    return { ok: false, output: `Tool ${name} is not available to your role.`, detail: `tried ${name} (not allowed)` };
  }
  const execEnabled = process.env.ENABLE_CODE_EXECUTION !== "false";

  switch (name) {
    case "write_file": {
      const target = resolveInside(ctx.dir, input.path);
      const rules = WRITE_RULES[ctx.role];
      if (!target || !rules.patterns.some((p) => p.test(target.rel))) {
        return { ok: false, output: `Not allowed. Your role may only write: ${rules.help}.`, detail: `blocked write to ${String(input.path)}` };
      }
      const content = typeof input.content === "string" ? input.content : "";
      if (Buffer.byteLength(content) > MAX_FILE_BYTES) {
        return { ok: false, output: `File too large (limit ${MAX_FILE_BYTES} bytes). Split it into smaller files.`, detail: `${target.rel} too large` };
      }
      const existing = await listWorkspace(ctx.dir);
      if (existing.length >= MAX_FILES && !existing.some((f) => f.path === target.rel)) {
        return { ok: false, output: `Workspace is full (${MAX_FILES} files).`, detail: "workspace full" };
      }
      await fs.mkdir(path.dirname(target.abs), { recursive: true });
      await fs.writeFile(target.abs, content);
      const lines = content.split("\n").length;
      return { ok: true, output: `Wrote ${target.rel} (${lines} lines).`, detail: `wrote ${target.rel} (${lines} lines)`, changed: true };
    }

    case "read_file": {
      const target = resolveInside(ctx.dir, input.path);
      if (!target) return { ok: false, output: "Invalid path.", detail: `invalid path ${String(input.path)}` };
      try {
        const text = await fs.readFile(target.abs, "utf8");
        return { ok: true, output: clip(text, 20_000), detail: `read ${target.rel}` };
      } catch {
        return { ok: false, output: `File not found: ${target.rel}. Use list_files to see what exists.`, detail: `${target.rel} not found` };
      }
    }

    case "list_files": {
      const files = await listWorkspace(ctx.dir);
      const out = files.length ? files.map((f) => `${f.path} (${f.size} bytes)`).join("\n") : "(the workspace has no files yet)";
      return { ok: true, output: out, detail: `listed ${files.length} files` };
    }

    case "run_node": {
      if (!execEnabled) return execDisabled();
      const target = resolveInside(ctx.dir, input.file);
      if (!target || !/^(src|tests)\/.+\.(js|mjs)$/.test(target.rel)) {
        return { ok: false, output: "You can only run .js or .mjs files under src/ or tests/.", detail: `blocked run of ${String(input.file)}` };
      }
      const args = (Array.isArray(input.args) ? input.args : []).filter((a): a is string => typeof a === "string" && a.length <= 200).slice(0, 5);
      const r = await runNode([target.rel, ...args], ctx.dir, ctx.signal);
      const status = r.timedOut ? "timed out after 20 seconds" : `exit code ${r.code}`;
      const out = `${status}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
      return { ok: r.code === 0, output: clip(out), detail: `ran ${target.rel} (${status})` };
    }

    case "run_tests": {
      if (!execEnabled) return execDisabled();
      const all = await listWorkspace(ctx.dir);
      const files = all.map((f) => f.path).filter((p) => /^tests\/.+\.test\.(js|mjs)$/.test(p));
      if (!files.length) {
        return { ok: false, output: "No test files found. Create files named tests/<name>.test.js first.", detail: "no test files found" };
      }
      const r = await runNode(["--test", "--test-reporter=tap", ...files], ctx.dir, ctx.signal);
      const sum = parseTap(r.stdout);
      if (r.timedOut) {
        return { ok: false, output: "Tests timed out after 20 seconds (possible infinite loop).", detail: "tests timed out" };
      }
      ctx.onTests(sum);
      const header = `RESULT: ${sum.passed} passed, ${sum.failed} failed, ${sum.total} total (exit code ${r.code})`;
      const body = r.stdout + (r.stderr ? `\n--- stderr ---\n${r.stderr}` : "");
      return { ok: true, output: `${header}\n${clip(body)}`, detail: `tests: ${sum.passed} passed, ${sum.failed} failed` };
    }

    default:
      return { ok: false, output: `Unknown tool ${name}.`, detail: `unknown tool ${name}` };
  }
}
