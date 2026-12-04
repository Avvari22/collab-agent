import "dotenv/config";
import express from "express";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROLES } from "./agents.js";
import { extractDocumentText, MAX_DOCS, MAX_DOC_CHARS, MAX_TOTAL_CHARS } from "./documents.js";
import { runRound, type Session } from "./orchestrator.js";
import { ensureWorkspace, listWorkspace, resetWorkspace, resolveInside, workspaceDir } from "./tools.js";

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("Missing ANTHROPIC_API_KEY. Copy .env.example to .env and add your key.");
  process.exit(1);
}

const app = express();
const sessions = new Map<string, Session>();
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

app.use(express.json({ limit: "100kb" }));
app.use(express.static(publicDir));

app.get("/api/roles", (_req, res) => {
  res.json(ROLES.map(({ id, name, short, color, voice }) => ({ id, name, short, color, voice })));
});

const cleanId = (id: unknown) => String(id ?? "").replace(/[^\w-]/g, "").slice(0, 64);

async function getSession(rawId: unknown): Promise<Session> {
  const id = cleanId(rawId) || randomUUID();
  let session = sessions.get(id);
  if (!session) {
    session = { id, context: "", documents: [], history: [], workspace: await ensureWorkspace(id) };
    sessions.set(id, session);
  }
  return session;
}

const docSummary = (s: Session) =>
  s.documents.map((d) => ({ name: d.name, chars: d.text.length, truncated: d.truncated }));

// Raw file bytes in the request body; the file name and session travel in the query string.
app.post("/api/upload", express.raw({ type: () => true, limit: "15mb" }), async (req, res) => {
  const sessionId = cleanId(req.query.sessionId);
  const name = path.basename(String(req.query.name ?? "document")).slice(0, 120);
  if (!sessionId || !Buffer.isBuffer(req.body) || !req.body.length) {
    res.status(400).json({ error: "Empty upload." });
    return;
  }
  const session = await getSession(sessionId);
  const others = session.documents.filter((d) => d.name !== name);
  if (others.length >= MAX_DOCS) {
    res.status(400).json({ error: `You can attach up to ${MAX_DOCS} documents. Remove one first.` });
    return;
  }
  try {
    let text = await extractDocumentText(name, req.body);
    const room = MAX_TOTAL_CHARS - others.reduce((n, d) => n + d.text.length, 0);
    if (room < 1000) throw new Error("Document budget is full. Remove a document first.");
    const limit = Math.min(MAX_DOC_CHARS, room);
    const truncated = text.length > limit;
    if (truncated) text = text.slice(0, limit);
    session.documents = [...others, { name, text, truncated }]; // same name replaces the old version
    res.json({ documents: docSummary(session) });
  } catch (err) {
    res.status(422).json({ error: err instanceof Error ? err.message : "Could not read that file." });
  }
});

app.post("/api/document/remove", (req, res) => {
  const { sessionId, name } = req.body ?? {};
  const session = sessions.get(String(sessionId));
  if (session) session.documents = session.documents.filter((d) => d.name !== name);
  res.json({ documents: session ? docSummary(session) : [] });
});

app.post("/api/reset", async (req, res) => {
  const id = cleanId(req.body?.sessionId);
  if (id) {
    sessions.delete(id);
    await resetWorkspace(id);
  }
  res.json({ ok: true });
});

// Files the team has produced in this session's project workspace.
app.get("/api/workspace", async (req, res) => {
  const id = cleanId(req.query.sessionId);
  res.json({ dir: id ? workspaceDir(id) : "", files: id ? await listWorkspace(workspaceDir(id)) : [] });
});

app.get("/api/workspace/file", async (req, res) => {
  const id = cleanId(req.query.sessionId);
  const target = id ? resolveInside(workspaceDir(id), req.query.path) : null;
  if (!target) {
    res.status(400).type("text/plain").send("Invalid path");
    return;
  }
  try {
    res.type("text/plain").send(await (await import("node:fs/promises")).readFile(target.abs, "utf8"));
  } catch {
    res.status(404).type("text/plain").send("Not found");
  }
});

app.post("/api/chat", async (req, res) => {
  const { sessionId, message, context, mode } = req.body ?? {};
  if (typeof message !== "string" || !message.trim()) {
    res.status(400).json({ error: "message is required" });
    return;
  }

  const session = await getSession(sessionId);
  if (typeof context === "string") session.context = context.slice(0, 4000);

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.flushHeaders();

  // Abort the model calls if the browser disconnects (barge-in, stop button, tab closed).
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  const send = (event: unknown) => res.write(JSON.stringify(event) + "\n");

  try {
    for await (const event of runRound(session, message.trim().slice(0, 2000), controller.signal, mode === "build" ? "build" : "auto")) {
      send(event);
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      console.error("Round failed:", msg);
      send({ type: "error", message: msg });
    }
  } finally {
    res.end();
  }
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`Collaboration agent running at http://localhost:${port}`));
