/* Team Room front-end: speech in (Web Speech API), streamed agent replies, speech out (speechSynthesis). */
const $ = (s) => document.querySelector(s);
const els = {
  seats: $("#seats"), log: $("#log"), status: $("#status"), input: $("#input"), form: $("#composer"),
  mic: $("#mic"), micLabel: $("#micLabel"), stop: $("#stop"), send: $("#send"), ctx: $("#context"),
  lang: $("#lang"), build: $("#build"), files: $("#files"), wsdir: $("#wsdir"), viewer: $("#viewer"), file: $("#file"), drop: $("#drop"), docs: $("#docs"), hands: $("#handsfree"), mute: $("#mute"), reset: $("#reset"),
};

const state = {
  roles: [], byId: {}, sessionId: crypto.randomUUID(),
  controller: null, streaming: false,
  queue: [], speaking: false, epoch: 0,
  voices: [], voiceFor: {}, chosen: JSON.parse(localStorage.getItem("voiceChoice") || "{}"), bad: new Set(), warned: new Set(),
  listening: false, bubbles: {}, buffers: {},
};

/* ---------- Setup ---------- */
async function init() {
  state.roles = await (await fetch("/api/roles")).json();
  state.byId = Object.fromEntries(state.roles.map((r) => [r.id, r]));
  renderSeats();
  loadVoices();
  if ("speechSynthesis" in window) speechSynthesis.onvoiceschanged = loadVoices;
  if (!SR) {
    els.mic.disabled = true;
    els.micLabel.textContent = "No mic support";
    setStatus("Voice input needs Chrome or Edge. You can still type; the team will answer aloud.");
  }
}

function renderSeats() {
  els.seats.innerHTML = "";
  for (const r of state.roles) {
    const d = document.createElement("div");
    d.className = "seat";
    d.dataset.role = r.id;
    d.style.setProperty("--c", r.color);
    d.innerHTML = `<div class="badge">${r.short}</div><div class="name">${r.name}</div>
      <div class="voicerow"><select aria-label="Voice for ${r.name}"></select><button type="button" class="test" aria-label="Test ${r.name} voice">Test</button></div>
      <div class="bars"><i></i><i></i><i></i><i></i></div>`;
    d.querySelector("select").addEventListener("change", (e) => {
      state.voiceFor[r.id] = e.target.value;
      state.chosen[r.id] = e.target.value;
      state.bad.delete(e.target.value);
      localStorage.setItem("voiceChoice", JSON.stringify(state.chosen));
      testVoice(r.id);
    });
    d.querySelector(".test").addEventListener("click", () => testVoice(r.id));
    els.seats.appendChild(d);
  }
}

const NOVELTY = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Fred)\b/i;
const MALE = /\b(david|mark|ravi|daniel|alex|james|george|rishi|guy|ryan|thomas|oliver|aaron|arthur|gordon|male)\b/i;
const WANTED_GENDER = ["F", "M", "M", "F"]; // PO, PM, Dev, QA: alternate so neighbours sound different

function rankVoice(v) {
  let s = 0;
  if (/natural|neural|online/i.test(v.name)) s += 3;
  if (/microsoft/i.test(v.name)) s += 2;
  if (v.localService) s += 2;
  if (v.lang.replace("_", "-") === els.lang.value) s += 2;
  return s;
}

function loadVoices() {
  if (!("speechSynthesis" in window) || !state.roles.length) return;
  const all = speechSynthesis.getVoices().filter((v) => !NOVELTY.test(v.name));
  const en = all.filter((v) => v.lang.toLowerCase().startsWith("en"));
  state.voices = (en.length ? en : all).sort((a, b) => rankVoice(b) - rankVoice(a));

  const used = new Set();
  state.roles.forEach((r, i) => {
    const sel = els.seats.querySelector(`[data-role="${r.id}"] select`);
    if (!sel) return;
    sel.innerHTML = state.voices.map((v) => `<option value="${v.voiceURI}">${v.name}</option>`).join("");
    let pick = state.voices.find((v) => v.voiceURI === state.chosen[r.id]);
    if (!pick) {
      const free = state.voices.filter((v) => !used.has(v.voiceURI));
      const wantMale = WANTED_GENDER[i % 4] === "M";
      pick = free.find((v) => MALE.test(v.name) === wantMale) || free[0] || state.voices[0];
    }
    if (pick) { used.add(pick.voiceURI); sel.value = pick.voiceURI; state.voiceFor[r.id] = pick.voiceURI; }
  });
}

function testVoice(roleId) {
  if (!("speechSynthesis" in window)) return;
  const wasMuted = els.mute.checked;
  els.mute.checked = false;
  interrupt();
  // Chrome can drop a speak() issued in the same tick as cancel(), so wait a moment.
  setTimeout(() => {
    els.mute.checked = false;
    enqueueSpeech(roleId, `Hi, I'm the ${state.byId[roleId].name}. Can you hear me?`);
    els.mute.checked = wasMuted;
  }, 150);
  els.mute.checked = wasMuted;
}

/* ---------- Status + transcript helpers ---------- */
function setStatus(text, live = false) {
  els.status.textContent = text;
  els.status.classList.toggle("live", live);
}

function addMessage(kind, who, text, color) {
  els.log.querySelector(".empty")?.remove();
  const m = document.createElement("div");
  m.className = `msg ${kind}`;
  if (color) m.style.setProperty("--c", color);
  m.innerHTML = `<div><div class="who"></div><div class="text"></div></div>`;
  m.querySelector(".who").textContent = who;
  m.querySelector(".text").textContent = text;
  els.log.appendChild(m);
  els.log.scrollTop = els.log.scrollHeight;
  return m.querySelector(".text");
}

function markSeat(roleId, cls, on) {
  els.seats.querySelectorAll(".seat").forEach((s) => {
    s.classList.toggle(cls, on && s.dataset.role === roleId);
  });
}

/* ---------- Speech output ---------- */
function enqueueSpeech(roleId, text) {
  if (els.mute.checked || !("speechSynthesis" in window) || !text.trim()) return;
  state.queue.push({ roleId, text: text.trim() });
  pump();
}

function pump() {
  if (state.speaking) return;
  const item = state.queue.shift();
  if (!item) {
    markSeat(null, "speaking", false);
    if (!state.streaming) onIdle();
    return;
  }
  state.speaking = true;
  stopListening(); // never listen while the team talks (avoids hearing ourselves)
  const epoch = state.epoch;
  const role = state.byId[item.roleId];
  const voiceId = state.voiceFor[item.roleId];
  const v = item.fallback || state.bad.has(voiceId) ? null : state.voices.find((x) => x.voiceURI === voiceId);

  const u = new SpeechSynthesisUtterance(item.text);
  if (v) { u.voice = v; u.lang = v.lang; }
  u.pitch = item.fallback ? 1 : role.voice.pitch;
  u.rate = item.fallback ? 1 : role.voice.rate;
  u.volume = 1;

  let started = false, settled = false;
  const finish = (failReason) => {
    if (settled) return;
    settled = true;
    clearTimeout(watchdog);
    if (epoch !== state.epoch) return; // interrupted by the user
    state.speaking = false;
    if (failReason && !item.fallback && v) {
      // This voice produced no sound: remember that and retry once with the system default voice.
      state.bad.add(voiceId);
      if (!state.warned.has(item.roleId)) {
        state.warned.add(item.roleId);
        addMessage("note", "Voice", `${role.name}'s voice "${v.name}" did not play (${failReason}). Using the default voice instead; pick another in the dropdown.`);
      }
      state.queue.unshift({ ...item, fallback: true });
    } else if (failReason && !state.warned.has("all")) {
      state.warned.add("all");
      addMessage("note", "Voice", "The browser could not play speech. Check your system volume and that the browser has a text-to-speech voice installed. You can still read the replies here.");
    }
    pump();
  };
  const watchdog = setTimeout(() => {
    if (started) return;
    speechSynthesis.cancel();
    finish("no audio started");
  }, 6000);

  u.onstart = () => { started = true; clearTimeout(watchdog); markSeat(item.roleId, "speaking", true); setStatus(`${role.name} is speaking`, true); };
  u.onend = () => finish();
  u.onerror = (e) => finish(["canceled", "interrupted"].includes(e.error) ? undefined : e.error || "error");
  speechSynthesis.resume(); // Chrome can leave the engine paused after idle
  speechSynthesis.speak(u);
}

/** Split streamed text into whole sentences so speech can start before the reply is finished. */
function flushSentences(roleId, final) {
  let buf = state.buffers[roleId] || "";
  let m;
  while ((m = buf.match(/^([\s\S]*?[.!?])\s+/))) {
    enqueueSpeech(roleId, m[1]);
    buf = buf.slice(m[0].length);
  }
  if (final && buf.trim()) { enqueueSpeech(roleId, buf); buf = ""; }
  state.buffers[roleId] = buf;
}

/* ---------- Speech input ---------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;

function startListening() {
  if (!SR || state.listening) return;
  interrupt(); // barge-in: speaking over the team silences them
  rec = new SR();
  rec.lang = els.lang.value;
  rec.interimResults = true;
  rec.continuous = false;
  let manualStop = false;
  rec.stopManually = () => { manualStop = true; rec.abort(); };

  rec.onstart = () => { state.listening = true; updateMic(); setStatus("Listening…", true); };
  rec.onresult = (e) => {
    let interim = "", final = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) final += r[0].transcript; else interim += r[0].transcript;
    }
    els.input.value = final || interim;
    if (final.trim()) send(final.trim());
  };
  rec.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      els.hands.checked = false;
      setStatus("Microphone blocked. Allow mic access for this site and try again.");
    }
  };
  rec.onend = () => {
    state.listening = false;
    updateMic();
    const idle = !state.streaming && !state.speaking && !state.queue.length;
    if (!manualStop && idle && els.hands.checked) setTimeout(startListening, 250);
    else if (idle) setStatus("Idle");
  };
  try { rec.start(); } catch { /* already started */ }
}

function stopListening() {
  if (rec && state.listening) rec.stopManually();
}

function updateMic() {
  els.mic.setAttribute("aria-pressed", String(state.listening));
  els.micLabel.textContent = state.listening ? "Listening" : "Speak";
}

function onIdle() {
  setStatus("Idle");
  if (els.hands.checked && SR && !state.listening) startListening();
}

/* ---------- Talking to the server ---------- */
function interrupt() {
  state.epoch++;
  state.queue = [];
  state.speaking = false;
  state.buffers = {};
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  state.controller?.abort();
  state.streaming = false;
  markSeat(null, "speaking", false);
  markSeat(null, "thinking", false);
  els.stop.hidden = true;
}

async function send(text, mode = "auto") {
  if (!text) return;
  stopListening();
  interrupt();
  els.input.value = "";
  addMessage("human", "You", text);

  const ctrl = new AbortController();
  state.controller = ctrl;
  state.streaming = true;
  els.stop.hidden = false;
  setStatus("Team is thinking…", true);

  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: state.sessionId, message: text, context: els.ctx.value, mode }),
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) throw new Error(`Server error ${res.status}`);

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) handleEvent(JSON.parse(line));
      }
    }
  } catch (err) {
    if (err.name !== "AbortError") addMessage("error", "Error", err.message);
  } finally {
    if (state.controller === ctrl) {
      state.streaming = false;
      els.stop.hidden = true;
      markSeat(null, "thinking", false);
      if (!state.speaking && !state.queue.length) onIdle();
    }
  }
}

function ensureBubble(roleId) {
  if (!state.bubbles[roleId]) {
    const r = state.byId[roleId];
    state.bubbles[roleId] = addMessage("agent", r.name, "", r.color);
  }
  return state.bubbles[roleId];
}

function handleEvent(ev) {
  switch (ev.type) {
    case "plan":
      if (ev.mode === "build") {
        addMessage("note", "Build mode", "The team will write a spec, build the code, then prepare and run test cases. This can take a minute or two.");
      }
      break;
    case "phase":
      addMessage("phase", "", ev.label);
      setStatus(`${ev.label}…`, true);
      break;
    case "turn_start":
      state.buffers[ev.role] = "";
      state.bubbles[ev.role] = null; // created on the first words, so tool activity shows above the spoken summary
      markSeat(ev.role, "thinking", true);
      break;
    case "delta":
      ensureBubble(ev.role).textContent += ev.text;
      state.buffers[ev.role] = (state.buffers[ev.role] || "") + ev.text;
      flushSentences(ev.role, false);
      els.log.scrollTop = els.log.scrollHeight;
      break;
    case "tool": {
      const r = state.byId[ev.role];
      addMessage("tool" + (ev.ok ? "" : " bad"), r.name, `${r.short} · ${ev.detail}`, r.color);
      setStatus(`${r.name}: ${ev.detail}`, true);
      break;
    }
    case "tests": {
      addMessage(`tests ${ev.failed ? "fail" : "pass"}`, "Test run", `${ev.passed} passed, ${ev.failed} failed (${ev.total} total)`);
      break;
    }
    case "files":
      renderFiles(ev.files);
      break;
    case "turn_end":
      flushSentences(ev.role, true);
      markSeat(ev.role, "thinking", false);
      break;
    case "error":
      addMessage("error", "Error", ev.message);
      break;
  }
}

/* ---------- Project workspace (files the team produced) ---------- */
function renderFiles(list) {
  els.files.innerHTML = "";
  if (!list.length) {
    els.files.innerHTML = '<li class="m">Nothing built yet. Use “Build &amp; test”.</li>';
    return;
  }
  for (const f of list) {
    const li = document.createElement("li");
    li.innerHTML = '<button type="button" class="f"></button><span class="m"></span>';
    li.querySelector(".f").textContent = f.path;
    li.querySelector(".m").textContent = f.size >= 1024 ? `${(f.size / 1024).toFixed(1)} KB` : `${f.size} B`;
    li.querySelector(".f").addEventListener("click", () => openFile(f.path));
    els.files.appendChild(li);
  }
}

async function refreshFiles() {
  const res = await fetch(`/api/workspace?sessionId=${state.sessionId}`);
  const data = await res.json();
  els.wsdir.textContent = data.dir;
  renderFiles(data.files);
}

async function openFile(filePath) {
  const res = await fetch(`/api/workspace/file?sessionId=${state.sessionId}&path=${encodeURIComponent(filePath)}`);
  $("#viewerName").textContent = filePath;
  $("#viewerBody").textContent = await res.text();
  els.viewer.showModal();
}
$("#viewerClose").addEventListener("click", () => els.viewer.close());

/* ---------- Project documents ---------- */
function renderDocs(list) {
  els.docs.innerHTML = "";
  for (const d of list) {
    const li = document.createElement("li");
    const kb = d.chars >= 1000 ? `${Math.round(d.chars / 1000)}k chars` : `${d.chars} chars`;
    li.innerHTML = `<span class="n"></span><span class="m"></span><button type="button" aria-label="Remove document">×</button>`;
    li.querySelector(".n").textContent = d.name;
    li.querySelector(".n").title = d.name;
    li.querySelector(".m").textContent = d.truncated ? `${kb}, trimmed` : kb;
    li.querySelector("button").addEventListener("click", async () => {
      const res = await fetch("/api/document/remove", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: state.sessionId, name: d.name }),
      });
      renderDocs((await res.json()).documents);
    });
    els.docs.appendChild(li);
  }
}

async function uploadFiles(files) {
  for (const file of files) {
    setStatus(`Reading ${file.name}…`, true);
    try {
      const res = await fetch(`/api/upload?sessionId=${state.sessionId}&name=${encodeURIComponent(file.name)}`, {
        method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
      renderDocs(data.documents);
      const doc = data.documents.find((d) => d.name === file.name);
      addMessage("note", "Document added", `${file.name} is now shared with the whole team${doc?.truncated ? " (long file, only the first part is used)" : ""}.`);
    } catch (err) {
      addMessage("error", "Upload failed", `${file.name}: ${err.message}`);
    }
  }
  setStatus("Idle");
}

els.file.addEventListener("change", () => { uploadFiles([...els.file.files]); els.file.value = ""; });
els.drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); els.file.click(); } });
["dragenter", "dragover"].forEach((t) => els.drop.addEventListener(t, (e) => { e.preventDefault(); els.drop.classList.add("over"); }));
["dragleave", "drop"].forEach((t) => els.drop.addEventListener(t, (e) => { e.preventDefault(); els.drop.classList.remove("over"); }));
els.drop.addEventListener("drop", (e) => uploadFiles([...e.dataTransfer.files]));

/* ---------- UI wiring ---------- */
els.form.addEventListener("submit", (e) => { e.preventDefault(); send(els.input.value.trim()); });
els.build.addEventListener("click", () => {
  const text = els.input.value.trim();
  if (!text) { setStatus("Type (or say, then stop) what to build, then click Build & test"); els.input.focus(); return; }
  send(text, "build");
});
els.mic.addEventListener("click", () => (state.listening ? stopListening() : startListening()));
els.stop.addEventListener("click", () => { interrupt(); setStatus("Interrupted"); });
els.hands.addEventListener("change", () => { if (els.hands.checked && !state.streaming && !state.speaking) startListening(); });
els.mute.addEventListener("change", () => { if (els.mute.checked) { state.epoch++; state.queue = []; state.speaking = false; speechSynthesis.cancel(); } });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { interrupt(); stopListening(); setStatus("Interrupted"); } });
els.reset.addEventListener("click", async () => {
  interrupt(); stopListening();
  await fetch("/api/reset", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: state.sessionId }) });
  state.sessionId = crypto.randomUUID();
  renderDocs([]);
  renderFiles([]);
  els.wsdir.textContent = "";
  els.log.innerHTML = '<p class="empty">New meeting started. Press the microphone and speak, or type below.</p>';
  setStatus("Idle");
});

init().then(refreshFiles);
