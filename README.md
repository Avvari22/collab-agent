# Team Room: voice collaboration agent

You talk (or type) to a virtual team of four roles: **Product Owner, Project Manager, Developer, Tester**.
A silent facilitator decides who should answer. Each role then replies in turn, hearing what the previous
roles said, in its own voice. Replies stream in and are spoken sentence by sentence.

## Audio behaviour

| Behaviour | How it works |
|---|---|
| Speak to the team | Browser speech recognition (Web Speech API), live transcription into the input box |
| Distinct voices | Each role gets its own installed voice plus its own pitch and rate; change voices per role in the UI |
| Fast speech | Replies stream from the model and each finished sentence is spoken immediately |
| Barge-in | Clicking the mic, pressing Esc, or clicking Interrupt cancels speech and aborts the model calls |
| No echo | Listening is switched off while the team is speaking |
| Hands-free | Tick "Keep listening after the team answers" for a continuous conversation |
| Mute | Read-only mode with no voices |

## Build & test mode: the team writes and tests real code

Type (or say) what you want, for example *"A shopping cart module with add, remove, quantity limits and a 10 percent discount over 100 dollars"*,
then click **Build & test**. Saying "build ..." or "implement ..." with the mic also triggers it automatically.
The roles stop just talking and use tools on a shared project folder:

| Step | Role | What it does | Files |
|---|---|---|---|
| 1. Specification | Product Owner | Turns the request into goals and numbered, testable acceptance criteria | `SPEC.md` |
| 2. Implementation | Developer | Writes the logic from scratch in plain JavaScript (Node.js, no dependencies) and smoke-checks it | `src/**` |
| 3. Testing | Tester | Prepares test cases (ID, type, input, expected result), automates each one with `node:test`, executes them, reports PASS/FAIL per case | `TEST_CASES.md`, `tests/*.test.js`, `TEST_REPORT.md` |
| 4. Fix loop | Developer + Tester | If any test fails, the Developer fixes `src/` and the Tester re-runs (up to 2 rounds). The Developer cannot edit tests. | |
| 5. Summary | Project Manager | Spoken status: what was built, pass/fail result, open defects, next step | |

What you see and hear: each role speaks a short spoken summary; the file operations and test runs appear as small activity lines;
test runs show in green or red; click any file under **Project files** to read it. Files are saved on disk in `workspaces/<session-id>/`.
Ask for follow-ups ("add a coupon feature") and the team extends the existing code, spec and tests.

How it stays honest and contained:
- Each role may only write its own files (the Tester cannot touch `src/`, the Developer cannot touch `tests/`), and every path is confined to the session folder.
- Test results come from really running `node --test`; the Tester is told to report only what the runner printed.
- Programs run without a shell, with a 20 second limit, output caps and a minimal environment (your API key is not passed to them).
- **Important:** the code is written by an AI and runs with your user's permissions. Node can still read your files or use the network. For anything beyond personal experiments, run the app in Docker (below) or set `ENABLE_CODE_EXECUTION=false` to disable running code.

Run it in Docker (recommended):

```
docker build -t team-room .
docker run --rm -p 3000:3000 --env-file .env -v "$(pwd)/workspaces:/app/workspaces" team-room
```

Limits and extending: JavaScript only for now. To support another language (for example Python), add a runner next to `runNode` in
`src/tools.ts`, a matching test command in `run_tests`, and adjust the rules in `BUILD_RULES` in `src/agents.ts`.

## Project documents

Upload up to five reference files (PDF, Word `.docx`, `.txt`, `.md`, `.csv`, `.json`, `.log`) with the
**Project documents** panel (click or drag and drop). Text is extracted on the server and shared with all four roles,
so they answer from your spec, plan or notes and say so when the document does not cover a question.

- Limits: 15 MB per file, about 60,000 characters per document and 120,000 in total (longer files are trimmed, and the list shows "trimmed").
- Scanned or image-only PDFs have no text to read; export a text version instead.
- Re-uploading a file with the same name replaces it. Click × to remove one. "Start a new meeting" clears them all.
- Documents live in server memory for the session and are sent to the model with each reply, so avoid uploading confidential files you would not send to the API.

## Run it

1. Install Node.js 18.17 or newer (`node -v` to check).
2. Unzip the project and open a terminal in the `collab-agent` folder.
3. Install dependencies: `npm install`
4. Create your env file: `cp .env.example .env` (Windows: `copy .env.example .env`)
5. Open `.env` and set `ANTHROPIC_API_KEY` (create a key at https://console.anthropic.com).
6. Start the server: `npm start` (or `npm run dev` for auto-reload while editing).
7. Open **http://localhost:3000** in **Chrome or Edge**. Microphone access only works on `localhost` or HTTPS.
8. Click **Speak**, allow the microphone, and say something like: "Team, should we ship the login redesign this sprint?"
9. Optional: fill in **Project context** and upload your project documents so the roles stay grounded.

Safari and Firefox can play the voices, but speech recognition there is limited or missing; typing still works.

## Project layout

```
src/agents.ts        role definitions, role prompts, facilitator prompt
src/orchestrator.ts  facilitator call + sequential role turns + streaming events
src/tools.ts         workspace, role permissions, safe file and test execution tools
src/documents.ts     text extraction for uploaded files (PDF, DOCX, plain text)
src/server.ts        Express server: /api/roles, /api/chat (NDJSON stream), /api/upload, /api/document/remove, /api/workspace, /api/reset
public/index.html    UI
public/style.css     styling
public/app.js        speech in/out, streaming client, barge-in logic
```

## Customise

- **Add or change a role**: edit `ROLES` in `src/agents.ts` (add its id to `RoleId` and to the facilitator prompt).
- **Change how roles talk**: edit `roleSystemPrompt` (length limit, tone, rules).
- **Change the model**: set `ANTHROPIC_MODEL` in `.env`.
- **Better voices**: swap `speechSynthesis` in `public/app.js` for a cloud TTS service and play the returned audio; the sentence queue stays the same.
- **Persistence**: sessions live in memory (`Map` in `src/server.ts`); replace with Redis or a database for multi-user use.

## Troubleshooting

- "Missing ANTHROPIC_API_KEY": `.env` is missing or not in the project root.
- Mic button greyed out: use Chrome or Edge.
- "Microphone blocked": click the lock icon in the address bar and allow the microphone.
- Only one voice available: install more system voices; the per-role dropdown lists everything the browser sees.
- Port in use: set `PORT=3001` in `.env`.
