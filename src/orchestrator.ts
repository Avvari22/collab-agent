import Anthropic from "@anthropic-ai/sdk";
import { BUILD_RULES, ROLES, ROLE_BY_ID, ROUTER_SYSTEM, roleSystemPrompt, type RoleId } from "./agents.js";
import type { ProjectDocument } from "./documents.js";
import { executeTool, listWorkspace, toolsFor, type TestSummary } from "./tools.js";

export interface Utterance {
  speaker: "human" | RoleId;
  text: string;
}

export interface Session {
  id: string;
  context: string;
  documents: ProjectDocument[];
  history: Utterance[];
  /** Absolute path of this session's project workspace. */
  workspace: string;
  lastTest?: TestSummary;
}

export type MeetingEvent =
  | { type: "plan"; mode: "discuss" | "build"; roles: RoleId[] }
  | { type: "phase"; label: string }
  | { type: "turn_start"; role: RoleId }
  | { type: "delta"; role: RoleId; text: string }
  | { type: "tool"; role: RoleId; name: string; detail: string; ok: boolean }
  | { type: "tests"; passed: number; failed: number; total: number; cycle: number }
  | { type: "files"; files: { path: string; size: number }[] }
  | { type: "turn_end"; role: RoleId }
  | { type: "done" }
  | { type: "error"; message: string };

const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const MAX_HISTORY = 40;
const MAX_TOOL_STEPS = 14; // tool calls rounds per role turn
const MAX_FIX_CYCLES = 2; // developer fix + tester retest rounds

let client: Anthropic | null = null;
function getClient(): Anthropic {
  if (!client) client = new Anthropic(); // reads ANTHROPIC_API_KEY from the environment
  return client;
}
/** Test hook: lets a script swap in a fake model client. */
export function __setClientForTests(c: unknown) {
  client = c as Anthropic;
}

function label(speaker: Utterance["speaker"]): string {
  return speaker === "human" ? "Human" : ROLE_BY_ID[speaker].name;
}

function transcript(history: Utterance[]): string {
  return history
    .slice(-MAX_HISTORY)
    .map((u) => `${label(u.speaker)}: ${u.text}`)
    .join("\n");
}

/* ---------- Facilitator ---------- */

async function planRound(
  session: Session,
  signal: AbortSignal
): Promise<{ mode: "discuss" | "build"; roles: RoleId[] }> {
  const fallback: RoleId[] = ["product_owner", "developer"];
  try {
    const res = await getClient().messages.create(
      {
        model: MODEL,
        max_tokens: 100,
        system: ROUTER_SYSTEM,
        messages: [
          {
            role: "user",
            content: `Meeting so far:\n${transcript(session.history)}\n\nChoose the mode and who should speak next. JSON only.`,
          },
        ],
      },
      { signal }
    );
    const block = res.content.find((b) => b.type === "text");
    const raw = block && block.type === "text" ? block.text : "";
    const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as { mode?: string; roles?: string[] };
    if (parsed.mode === "build") return { mode: "build", roles: [] };
    const valid = (parsed.roles ?? []).filter((r): r is RoleId => r in ROLE_BY_ID);
    const unique = [...new Set(valid)].slice(0, 4);
    return { mode: "discuss", roles: unique.length ? unique : fallback };
  } catch (err) {
    if (signal.aborted) throw err;
    return { mode: "discuss", roles: fallback };
  }
}

/* ---------- Plain spoken discussion ---------- */

async function* discussionTurn(session: Session, roleId: RoleId, signal: AbortSignal): AsyncGenerator<MeetingEvent> {
  const role = ROLE_BY_ID[roleId];
  yield { type: "turn_start", role: roleId };

  let spoken = "";
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let finished = false;
  let failure: unknown = null;

  const stream = getClient().messages.stream(
    {
      model: MODEL,
      max_tokens: 300,
      system: roleSystemPrompt(role, session.context, session.documents),
      messages: [
        {
          role: "user",
          content: `Meeting transcript so far:\n${transcript(session.history)}\n\nIt is now your turn, ${role.name}. Reply to the latest message in spoken form.`,
        },
      ],
    },
    { signal }
  );

  stream.on("text", (t) => {
    queue.push(t);
    wake?.();
  });
  stream.finalMessage().then(
    () => {
      finished = true;
      wake?.();
    },
    (e) => {
      failure = e;
      finished = true;
      wake?.();
    }
  );

  while (!finished || queue.length) {
    if (!queue.length) await new Promise<void>((r) => (wake = r));
    wake = null;
    while (queue.length) {
      const t = queue.shift()!;
      spoken += t;
      yield { type: "delta", role: roleId, text: t };
    }
  }

  if (spoken.trim()) {
    session.history.push({ speaker: roleId, text: failure ? spoken.trim() + " (interrupted)" : spoken.trim() });
  }
  if (failure) throw failure;
  yield { type: "turn_end", role: roleId };
}

/* ---------- Hands-on turn: the role uses tools on the shared workspace ---------- */

async function* toolTurn(
  session: Session,
  roleId: RoleId,
  task: string,
  signal: AbortSignal,
  cycle: number
): AsyncGenerator<MeetingEvent> {
  const role = ROLE_BY_ID[roleId];
  yield { type: "turn_start", role: roleId };

  const system = roleSystemPrompt(role, session.context, session.documents) + BUILD_RULES[roleId];
  const tools = toolsFor(roleId);
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: `Meeting transcript so far:\n${transcript(session.history)}\n\nYour task now:\n${task}` },
  ];

  let finalText = "";
  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const msg = await getClient().messages.stream({ model: MODEL, max_tokens: 8000, system, tools, messages }, { signal }).finalMessage();
    messages.push({ role: "assistant", content: msg.content });

    const uses = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
    const text = msg.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join(" ")
      .trim();

    if (!uses.length) {
      finalText = text; // only the closing message is spoken; chatter between tool calls is dropped
      break;
    }

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const use of uses) {
      if (msg.stop_reason === "max_tokens") {
        results.push({
          type: "tool_result",
          tool_use_id: use.id,
          is_error: true,
          content: "Your output was cut off before this call finished. Write smaller files (split the work across files) and try again.",
        });
        continue;
      }
      const r = await executeTool(
        { dir: session.workspace, role: roleId, signal, onTests: (t) => (session.lastTest = t) },
        use.name,
        (use.input ?? {}) as Record<string, unknown>
      );
      yield { type: "tool", role: roleId, name: use.name, detail: r.detail, ok: r.ok };
      if (use.name === "run_tests" && session.lastTest && r.ok) {
        yield { type: "tests", ...session.lastTest, cycle };
      }
      if (r.changed) yield { type: "files", files: await listWorkspace(session.workspace) };
      results.push({ type: "tool_result", tool_use_id: use.id, content: r.output, is_error: !r.ok });
    }
    messages.push({ role: "user", content: results });
  }

  if (!finalText) finalText = "I've done what I could within my step limit. Please check the workspace files.";
  session.history.push({ speaker: roleId, text: finalText });
  yield { type: "delta", role: roleId, text: finalText };
  yield { type: "turn_end", role: roleId };
}

/* ---------- Build pipeline: spec, implement, test, fix, retest, summary ---------- */

async function* buildPipeline(session: Session, signal: AbortSignal): AsyncGenerator<MeetingEvent> {
  yield { type: "phase", label: "Specification" };
  yield* toolTurn(
    session, "product_owner",
    "Turn the human's latest request into SPEC.md as described in your build rules, then give your spoken summary.",
    signal, 0
  );

  yield { type: "phase", label: "Implementation" };
  yield* toolTurn(
    session, "developer",
    "Implement the specification from scratch (or extend the existing code) under src/, as described in your build rules, then give your spoken summary.",
    signal, 0
  );

  let cycle = 0;
  for (;;) {
    session.lastTest = undefined;
    yield { type: "phase", label: cycle === 0 ? "Testing" : `Retesting (round ${cycle})` };
    yield* toolTurn(
      session, "tester",
      cycle === 0
        ? "Prepare the test cases, automate them, execute them with run_tests and write the report, as described in your build rules."
        : "The developer has fixed the code. Run the tests again with run_tests (add new test cases only if you find gaps), then update TEST_REPORT.md with the new results and give your spoken summary.",
      signal, cycle
    );

    const t = session.lastTest as TestSummary | undefined;
    if (!t || t.failed === 0 || cycle >= MAX_FIX_CYCLES) break;

    cycle++;
    yield { type: "phase", label: `Fixing defects (round ${cycle})` };
    yield* toolTurn(
      session, "developer",
      `The Tester's run found ${t.failed} failing test(s). Read TEST_REPORT.md and the failing tests in tests/, find the root cause in src/ and fix the code. Do not change the tests. Then give a short spoken update on what you fixed.`,
      signal, cycle
    );
  }

  const last = session.lastTest as TestSummary | undefined;
  yield { type: "phase", label: "Summary" };
  yield* toolTurn(
    session, "project_manager",
    `Summarise the delivery for the human. Latest test run: ${
      last ? `${last.passed} passed, ${last.failed} failed out of ${last.total}` : "no test run was recorded"
    }. Follow your build rules.`,
    signal, cycle
  );
}

/* ---------- Entry point ---------- */

export async function* runRound(
  session: Session,
  humanText: string,
  signal: AbortSignal,
  requestedMode: "auto" | "build" = "auto"
): AsyncGenerator<MeetingEvent> {
  session.history.push({ speaker: "human", text: humanText });

  const plan = requestedMode === "build" ? { mode: "build" as const, roles: [] as RoleId[] } : await planRound(session, signal);
  yield { type: "plan", mode: plan.mode, roles: plan.roles };

  if (plan.mode === "build") {
    yield* buildPipeline(session, signal);
  } else {
    for (const roleId of plan.roles) yield* discussionTurn(session, roleId, signal);
  }
  yield { type: "done" };
}

export { ROLES };
