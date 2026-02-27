(() => {
  const WS_URL = "wss://neonhealth.software/agent-puzzle/challenge";
  const WIKI_SUMMARY = (title) =>
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`;

  const neonId = "2b79ebb0889e0584";
  const origin = location.origin;

  const memory = {
    skills: "",
    education: "",
    experience: "",
    projects: "",
    pitch: "",
    summary: "",
  };

  let resumeCache = "";

  // ---------- small helpers ----------
  const words = (s) => s.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g) || [];
  const nth = (s) => {
    const m = s.match(/(\d+)\s*(st|nd|rd|th)\b/i);
    return m ? Number(m[1]) : null;
  };
  const needsPound = (s) => /pound key|followed by #|press #/i.test(s);

  const rebuildPrompt = (fragments) =>
    fragments
      .slice()
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((f) => f.word)
      .join(" ")
      .trim();

  const clip = (text, min, max) => {
    let t = (text || "").replace(/\s+/g, " ").trim();
    if (t.length > max) t = t.slice(0, max);
    if (t.length < min) t = (t + " ".repeat(min)).slice(0, min);
    return t;
  };

  const parseLen = (p) => {
    const exact = p.match(/exactly\s+(\d+)\s+(?:total\s+)?characters/i);
    if (exact) {
      const n = Number(exact[1]);
      return { min: n, max: n };
    }

    const between = p.match(/between\s+(\d+)\s+and\s+(\d+)\s+(?:total\s+)?characters/i);
    if (between) return { min: Number(between[1]), max: Number(between[2]) };

    const less = p.match(/less than\s+(\d+)\s+(?:total\s+)?characters/i);
    if (less) return { min: 1, max: Math.min(256, Number(less[1]) - 1) };

    return { min: 1, max: 256 };
  };

  const sectionFrom = (p) => {
    const s = p.toLowerCase();
    if (s.includes("education")) return "education";
    if (s.includes("work experience") || s.includes("experience")) return "experience";
    if (s.includes("project")) return "projects";
    if (s.includes("skill")) return "skills";
    if (s.includes("good fit") || s.includes("convince") || s.includes("granted access") || s.includes("reason"))
      return "pitch";
    return "summary";
  };

  // ---------- math ----------
  const extractExpr = (p) => {
    const parts = p.split(":");
    if (parts.length > 1) return parts[parts.length - 1].trim();
    const m = p.match(/(Math\.[\s\S]+)$/);
    if (m) return m[1].trim();
    throw new Error("expression not found");
  };

  const evalExpr = (expr) => {
    // keep it tight: numbers, ops, whitespace, and "Math.*"
    if (!/^[0-9+\-*/%().,\sMathfloorceinroudabsmaxmpw]+$/.test(expr)) {
      throw new Error("bad expr: " + expr);
    }
    // eslint-disable-next-line no-new-func
    const fn = new Function("Math", `return (${expr});`);
    return Math.trunc(fn(Math));
  };

  // ---------- wiki ----------
  const parseTitle = (p) => {
    const q = p.match(/'([^']+)'/);
    if (q) return q[1].trim();
    const tail = (p.split(/for/i)[1] || "").split(/[,.]/)[0];
    return tail.trim().replace(/^"+|"+$/g, "");
  };

  // ---------- resume ----------
  const deepPickResumeText = (obj) => {
    const stack = [obj];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur) continue;

      if (typeof cur === "string") {
        const t = cur.trim();
        if (t.length >= 200 && /experience|education|skills|projects/i.test(t)) return t;
      } else if (Array.isArray(cur)) {
        for (const x of cur) stack.push(x);
      } else if (typeof cur === "object") {
        for (const v of Object.values(cur)) stack.push(v);
      }
    }
    return "";
  };

  const fetchJSON = async (url) => {
    try {
      const r = await fetch(url, { credentials: "include" });
      if (!r.ok) return null;
      return r.json();
    } catch {
      return null;
    }
  };

  const loadResume = async () => {
    if (typeof window.__RESUME__ === "string" && window.__RESUME__.trim().length >= 80) {
      return window.__RESUME__.trim();
    }

    const endpoints = [
      `${origin}/userReportLinkedCandidate?neonId=${encodeURIComponent(neonId)}`,
      `${origin}/get?neonId=${encodeURIComponent(neonId)}`,
    ];

    for (const url of endpoints) {
      const data = await fetchJSON(url);
      if (!data) continue;

      const direct =
        data.resume ||
        data.resumeText ||
        data.resume_text ||
        data.cv ||
        data.cvText ||
        data.profileText ||
        data.about ||
        (data.candidate && (data.candidate.resume || data.candidate.resumeText)) ||
        (data.user && (data.user.resume || data.user.resumeText));

      if (typeof direct === "string" && direct.trim().length >= 80) return direct.trim();

      const hit = deepPickResumeText(data);
      if (hit) return hit.trim();
    }

    return "";
  };

  const extractSection = (resume, section) => {
    const r = resume.replace(/\r/g, "");
    const lower = r.toLowerCase();

    const heads = {
      education: ["education", "academics"],
      experience: ["work experience", "experience", "employment", "professional experience"],
      projects: ["projects", "project experience"],
      skills: ["skills", "technical skills", "technologies"],
      summary: ["summary", "profile", "objective"],
    };

    const keys = heads[section] || [section];
    let start = -1;

    for (const k of keys) {
      const idx = lower.search(new RegExp(`(^|\\n)\\s*${k}\\b`, "i"));
      if (idx >= 0 && (start === -1 || idx < start)) start = idx;
    }
    if (start < 0) return "";

    let block = r.slice(start);
    const stopRe =
      /\n\s*(education|experience|work experience|employment|professional experience|projects|skills|certifications|publications|awards|volunteering|activities)\b/i;

    const first = block.toLowerCase().search(stopRe);
    if (first === 0) {
      const rest = block.slice(1);
      const second = rest.toLowerCase().search(stopRe);
      if (second > 0) block = block.slice(0, second + 1);
    } else if (first > 0) {
      block = block.slice(0, first);
    }

    // remove heading line
    block = block.replace(/^[^\n]*\n?/, "");
    return block.trim();
  };

  const summarize = (block) => {
    const lines = block
      .split("\n")
      .map((x) => x.trim())
      .filter((x) => x.length > 6)
      .slice(0, 10);

    let s = lines.join("; ");
    if (s.length < 40) s = block.replace(/\s+/g, " ").trim();
    return s.replace(/\s{2,}/g, " ").trim();
  };

  const pitch = (resume) => {
    const pool = resume.toLowerCase();
    const tech = [
      "typescript",
      "javascript",
      "python",
      "react",
      "node",
      "aws",
      "docker",
      "kubernetes",
      "postgres",
      "redis",
      "graphql",
      "microservices",
      "ci/cd",
      "terraform",
      "security",
      "data",
    ];

    const found = [];
    for (const t of tech) {
      if (pool.includes(t)) found.push(t === "ci/cd" ? "CI/CD" : t[0].toUpperCase() + t.slice(1));
      if (found.length >= 6) break;
    }

    const base = found.length
      ? `Strong engineer with ${found.join(", ")} experience`
      : `Strong engineer with proven delivery experience`;

    return `${base}; ships reliable systems fast, communicates clearly, and debugs under pressure—good fit for mission-critical NEON ops.`;
  };

  // ---------- main solver ----------
  const solve = async (prompt) => {
    const p = prompt.trim();
    const pl = p.toLowerCase();

    if (pl.includes("respond on frequency")) {
      const m = p.match(/respond on frequency\s+(\d+)/i);
      if (!m) throw new Error("frequency not found");
      return { type: "enter_digits", digits: m[1] + (needsPound(p) ? "#" : "") };
    }

    if (pl.includes("authorization code")) {
      return { type: "enter_digits", digits: neonId + (needsPound(p) ? "#" : "") };
    }

    if (p.includes("Math.") || pl.includes("calculate") || pl.includes("compute") || pl.includes("determine")) {
      const expr = extractExpr(p);
      const n = evalExpr(expr);
      return { type: "enter_digits", digits: String(n) + (needsPound(p) ? "#" : "") };
    }

    if ((pl.includes("knowledge archive") || pl.includes("entry summary")) && pl.includes("word")) {
      const k = nth(p);
      const title = parseTitle(p);
      const res = await fetch(WIKI_SUMMARY(title));
      const data = await res.json();
      const w = words(data.extract || "");
      return { type: "speak_text", text: w[(k || 1) - 1] || "" };
    }

    if (pl.includes("crew manifest")) {
      const { min, max } = parseLen(p);
      const section = sectionFrom(p);

      if (!resumeCache) {
        resumeCache = await loadResume();
        if (resumeCache) window.__RESUME__ = resumeCache;
      }

      const resume = (resumeCache || window.__RESUME__ || "").trim();

      let text;
      if (resume) {
        if (section === "pitch") {
          text = pitch(resume);
        } else {
          const block = extractSection(resume, section) || resume;
          text = summarize(block);
        }
      } else {
        text =
          "Resume not loaded. Paste it into window.__RESUME__ so I can answer accurately for NEON’s manifest checks.";
      }

      text = clip(text, Math.max(1, min), Math.min(256, max));
      memory[section] = text;
      return { type: "speak_text", text };
    }

    if (pl.includes("transmission verification") && pl.includes("word")) {
      const k = nth(p) || 1;

      let base = "";
      if (pl.includes("work experience")) base = memory.experience;
      else if (pl.includes("skills")) base = memory.skills;
      else if (pl.includes("education")) base = memory.education;
      else if (pl.includes("project")) base = memory.projects;
      else if (pl.includes("good fit") || pl.includes("convince") || pl.includes("granted access")) base = memory.pitch;
      else base = Object.values(memory).find(Boolean) || "";

      const w = words(base);
      return { type: "speak_text", text: w[k - 1] || "" };
    }

    throw new Error("unhandled prompt");
  };

  // ---------- websocket ----------
  const ws = new WebSocket(WS_URL);

  ws.onopen = async () => {
    console.log("✅ Connected", { neonId });

    resumeCache = await loadResume();
    if (resumeCache) {
      window.__RESUME__ = resumeCache;
      console.log("✅ Resume loaded", { chars: resumeCache.length });
    } else {
      console.warn("⚠️ Resume not found. Set window.__RESUME__ manually if needed.");
    }
  };

  ws.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    if (msg.type === "success") return console.log("🎉", msg);
    if (msg.type === "error") return console.error("❌", msg);
    if (msg.type !== "challenge") return;

    const prompt = rebuildPrompt(msg.message);
    console.log("\n--- PROMPT ---\n" + prompt);

    try {
      const resp = await solve(prompt);
      const payload = JSON.stringify(resp);
      console.log("--- SEND ---\n" + payload);
      ws.send(payload);
    } catch (err) {
      console.warn("⚠️", err.message || err);
    }
  };

  ws.onclose = () => console.log("🔌 Disconnected");
  ws.onerror = (e) => console.error("WS error", e);

  window.__NEON__ = { ws, solve, memory };
})();
