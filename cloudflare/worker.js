// ABHI BHAIYA AI COGNITIVE CORE v10.2 (RESILIENCE + ACCURACY UPGRADE)
//
// CHANGES IN v10.0 (everything from v9.1 — prompts, facts, math repair — is unchanged):
//   1. Failover bug fixed: a 400/401/403/413/422 from one provider (e.g. an expired
//      key) used to STOP the whole chain. Now the worker moves on to the next provider.
//      Auth errors (401/403) park that provider for 10 minutes.
//   2. Two more fallbacks: Google Gemini (needs secret GEMINI_API_KEY, optional) and
//      Cloudflare Workers AI (needs the "AI" binding, no key) as the last resort.
//   3. Answer cache: a student's FIRST question in a chat (no history, no photo) is
//      cached for 7 days, so common doubts ("HCF ka formula") are answered instantly
//      without using any provider quota.
//   4. Per-IP rate limit (soft, per Cloudflare location) to stop spam / bots.
//   5. CORS locked to padhleindia.com (+ Vercel previews + localhost): other websites
//      can no longer use this worker and burn your API limits.
//   6. Transcription errors no longer echo raw provider error text to the browser.
//
// CHANGES INTEGRATED:
//   1. Enforced strict respectful tone rules in Hindi/Hinglish. When discussing Abhi Bhaiya, 
//      the bot MUST use plural honorifics ("rakhte hain", "karte hain", "padhate hain") instead of casual singular verbs.
//   2. Preserved the entire math formatting and KaTeX repair pipeline byte-for-byte.
//   3. Retained "openrouter/free" dynamic pool and complete provider fallback structure.
// ---------------------------------------------------------------------------

const PROVIDERS = {
  groq: {
    id: "groq",
    url: "https://api.groq.com/openai/v1/chat/completions",
    keyName: "GROQ_API_KEY",
    supportsVision: true,
    models: {
      simple: "openai/gpt-oss-120b",
      complex: "openai/gpt-oss-120b",
      vision: "qwen/qwen3.6-27b"
    }
  },
  cerebras: {
    id: "cerebras",
    url: "https://api.cerebras.ai/v1/chat/completions",
    keyName: "CEREBRAS_API_KEY",
    supportsVision: false,
    models: {
      simple: "gpt-oss-120b",
      complex: "gpt-oss-120b",
      vision: null
    }
  },
  openrouter: {
    id: "openrouter",
    url: "https://openrouter.ai/api/v1/chat/completions",
    keyName: "OPENROUTER_API_KEY",
    supportsVision: true,
    models: {
      simple: "openrouter/free",
      complex: "openrouter/free",
      vision: "openrouter/free"
    }
  }
};

PROVIDERS.gemini = {
  id: "gemini",
  url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  keyName: "GEMINI_API_KEY",
  supportsVision: true,
  // override any time with a plain-text variable GEMINI_MODEL in Cloudflare settings
  models: { simple: "gemini-3.8-flash", complex: "gemini-3.8-flash", vision: "gemini-3.8-flash" }
};
PROVIDERS.workersai = {
  id: "workersai",
  binding: "AI",          // Workers AI binding — no API key needed
  supportsVision: true,
  models: {
    simple: "@cf/meta/llama-4-scout-17b-16e-instruct",
    complex: "@cf/meta/llama-4-scout-17b-16e-instruct",
    vision: "@cf/meta/llama-4-scout-17b-16e-instruct"
  }
};

const PROVIDER_CHAIN = ["groq", "cerebras", "gemini", "openrouter", "workersai"];
const AUTH_PARK_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// CIRCUIT BREAKER
// ---------------------------------------------------------------------------
const CIRCUIT_OPEN_MS = 60 * 1000;
const CIRCUIT_FAILURE_THRESHOLD = 2; 
const circuitState = new Map(); 

function getCircuit(providerId) {
  let s = circuitState.get(providerId);
  if (!s) {
    s = { openUntil: 0, consecutiveFailures: 0 };
    circuitState.set(providerId, s);
  }
  return s;
}

function isCircuitOpen(providerId) {
  return getCircuit(providerId).openUntil > Date.now();
}

function tripCircuit(providerId, reason) {
  const s = getCircuit(providerId);
  s.openUntil = Date.now() + CIRCUIT_OPEN_MS;
  s.consecutiveFailures = 0;
  console.log(`[circuit] OPEN provider=${providerId} for=${CIRCUIT_OPEN_MS}ms reason=${reason}`);
}

function recordProviderFailure(providerId, status) {
  const s = getCircuit(providerId);
  if (status === 429) {
    tripCircuit(providerId, "429");
    return;
  }
  s.consecutiveFailures += 1;
  if (s.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    tripCircuit(providerId, `${s.consecutiveFailures}x server-error`);
  }
}

function recordProviderSuccess(providerId) {
  const s = getCircuit(providerId);
  s.consecutiveFailures = 0;
  s.openUntil = 0;
}

function isRetryableStatus(status) {
  return status === 404 || status === 408 || status === 429 ||
         (status >= 500 && status <= 599);
}

// ---------------------------------------------------------------------------
// fetchWithTimeout
// ---------------------------------------------------------------------------
async function fetchWithTimeout(resource, options = {}) {
  const { timeout = 18000 } = options;
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(resource, { ...options, signal: controller.signal });
    clearTimeout(id);
    return response;
  } catch (error) {
    clearTimeout(id);
    throw error;
  }
}

function buildBasePayload({ model, messages, maxTokens }) {
  return {
    model,
    messages,
    temperature: 0.5,
    top_p: 0.8,
    frequency_penalty: 0.1,
    presence_penalty: 0.0,
    max_tokens: maxTokens
  };
}

function extractContent(data) {
  if (!data || typeof data !== "object") return null;
  if (data.error) return null;
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  if (!choice || !choice.message) return null;
  const content = typeof choice.message.content === "string" ? choice.message.content.trim() : "";
  if (content) return content;
  const reasoning = typeof choice.message.reasoning === "string" ? choice.message.reasoning.trim() : "";
  return reasoning || null;
}

function parseRetryAfter(response, bodyText) {
  const header = response && response.headers ? response.headers.get("retry-after") : null;
  if (header && !isNaN(Number(header))) return Math.ceil(Number(header));
  const match = String(bodyText || "").match(/try again in ([\d.]+)s/i);
  if (match) return Math.ceil(Number(match[1]));
  return null;
}

async function callGroq({ apiKey, model, messages, maxTokens, hasImage, tier }) {
  const payload = buildBasePayload({ model, messages, maxTokens });
  if (!hasImage) {
    // v10.1: real problems get more thinking time = fewer arithmetic slips
    payload.reasoning_effort = tier === "complex" ? "medium" : "low";
    payload.include_reasoning = false;
  } else {
    payload.reasoning_effort = "default";
    payload.reasoning_format = "hidden";
  }
  return fetchWithTimeout(PROVIDERS.groq.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });
}

async function callCerebras({ apiKey, model, messages, maxTokens, tier }) {
  const payload = buildBasePayload({ model, messages, maxTokens });
  payload.reasoning_effort = tier === "complex" ? "medium" : "low";
  return fetchWithTimeout(PROVIDERS.cerebras.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });
}

async function callOpenRouter({ apiKey, model, messages, maxTokens }) {
  const payload = buildBasePayload({ model, messages, maxTokens });
  return fetchWithTimeout(PROVIDERS.openrouter.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
      "HTTP-Referer": "https://padhleindia.com",
      "X-Title": "Padhle India - ABHI Bhaiya AI"
    },
    body: JSON.stringify(payload)
  });
}

async function callGemini({ apiKey, model, messages, maxTokens }) {
  const payload = { model, messages, temperature: 0.5, top_p: 0.8, max_tokens: maxTokens, reasoning_effort: "low" };
  return fetchWithTimeout(PROVIDERS.gemini.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
    body: JSON.stringify(payload)
  });
}

// Workers AI runs inside Cloudflare (env.AI). We wrap its answer in an
// OpenAI-shaped Response so the rest of callAI() treats it like any provider.
async function callWorkersAI({ ai, model, messages, maxTokens }) {
  try {
    const out = await Promise.race([
      ai.run(model, { messages, max_tokens: maxTokens, temperature: 0.5 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 25000))
    ]);
    let content = "";
    if (out && typeof out.response === "string") content = out.response;
    else if (out && out.choices && out.choices[0] && out.choices[0].message) content = out.choices[0].message.content || "";
    if (!content) return new Response("empty", { status: 502 });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (err) {
    return new Response(String(err && err.message || err), { status: 503 });
  }
}

const ADAPTERS = {
  groq: callGroq,
  cerebras: callCerebras,
  gemini: callGemini,
  openrouter: callOpenRouter,
  workersai: callWorkersAI
};

async function callAI({ env, messages, tier, hasImage, maxTokens }) {
  const startedAt = Date.now();
  let attempts = 0;
  let lastStatus = null;
  let lastRetryAfter = null;
  let lastProvider = null;

  for (const providerId of PROVIDER_CHAIN) {
    const provider = PROVIDERS[providerId];

    if (hasImage && !provider.supportsVision) continue;

    let model = hasImage ? provider.models.vision : provider.models[tier];
    if (providerId === "gemini" && env.GEMINI_MODEL) model = String(env.GEMINI_MODEL).trim();
    if (!model) continue;

    let apiKey = "", ai = null;
    if (provider.binding) {
      ai = env[provider.binding];
      if (!ai || typeof ai.run !== "function") {
        console.log(`[callAI] skip provider=${providerId} reason=no-binding`);
        continue;
      }
    } else {
      const rawKey = env[provider.keyName];
      apiKey = rawKey ? String(rawKey).trim() : "";
      if (!apiKey) {
        console.log(`[callAI] skip provider=${providerId} reason=no-key`);
        continue;
      }
    }

    if (isCircuitOpen(providerId)) {
      console.log(`[callAI] skip provider=${providerId} reason=circuit-open`);
      continue;
    }

    attempts += 1;
    lastProvider = providerId;
    const attemptStart = Date.now();

    let response = null;
    try {
      response = await ADAPTERS[providerId]({
        apiKey, ai, model, messages, maxTokens, hasImage, tier
      });
    } catch (networkErr) {
      const latency = Date.now() - attemptStart;
      console.error(`[callAI] provider=${providerId} model=${model} latency=${latency}ms network-error=${networkErr.message}`);
      recordProviderFailure(providerId, 0);
      continue; 
    }

    const latency = Date.now() - attemptStart;

    if (response.ok) {
      let data = null;
      try {
        data = await response.json();
      } catch (parseErr) {
        console.error(`[callAI] provider=${providerId} model=${model} latency=${latency}ms bad-json=${parseErr.message}`);
        recordProviderFailure(providerId, 500);
        continue;
      }

      const content = extractContent(data);
      if (!content) {
        console.error(`[callAI] provider=${providerId} model=${model} latency=${latency}ms empty-or-malformed-content`);
        recordProviderFailure(providerId, 500);
        continue;
      }

      recordProviderSuccess(providerId);
      console.log(`[callAI] OK provider=${providerId} model=${model} tier=${hasImage ? "vision" : tier} latency=${latency}ms totalMs=${Date.now() - startedAt} attempts=${attempts}`);
      return {
        ok: true,
        content,
        provider: providerId,
        model,
        latencyMs: latency,
        attempts
      };
    }

    let bodyText = "";
    try {
      bodyText = await response.text();
    } catch (_) {
      bodyText = "";
    }

    lastStatus = response.status;
    const retryAfter = parseRetryAfter(response, bodyText);
    if (retryAfter !== null) lastRetryAfter = retryAfter;

    console.error(`[callAI] FAIL provider=${providerId} model=${model} status=${response.status} latency=${latency}ms retryAfter=${retryAfter === null ? "n/a" : retryAfter} body=${String(bodyText).slice(0, 300)}`);

    if (response.status === 401 || response.status === 403) {
      // bad / expired key or account problem: park this provider and try the next one
      const s = getCircuit(providerId);
      s.openUntil = Date.now() + AUTH_PARK_MS; s.consecutiveFailures = 0;
      console.error(`[callAI] auth error provider=${providerId} — parked ${AUTH_PARK_MS}ms, trying next provider`);
      continue;
    }
    if (!isRetryableStatus(response.status)) {
      // 400/413/422 etc. are often provider-specific (model name, image size): try the next one
      console.error(`[callAI] status=${response.status} from ${providerId} — trying next provider`);
      continue;
    }

    recordProviderFailure(providerId, response.status);
  }

  console.error(`[callAI] EXHAUSTED attempts=${attempts} lastProvider=${lastProvider} lastStatus=${lastStatus} totalMs=${Date.now() - startedAt}`);
  return {
    ok: false,
    status: lastStatus,
    retryAfterSeconds: lastRetryAfter,
    attempts,
    lastProvider
  };
}

// ---------------------------------------------------------------------------
// Model tier selection helpers
// ---------------------------------------------------------------------------
const MAX_IMAGE_DATA_URL_LENGTH = 27 * 1024 * 1024;

function isValidImageDataUrl(value) {
  if (typeof value !== "string") return false;
  if (value.length > MAX_IMAGE_DATA_URL_LENGTH) return false;
  return /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+=*$/i.test(value);
}

function detectsLongFormRequest(message) {
  const text = String(message || "").toLowerCase();
  return /\b(detail|details|vistar|vistaar|elaborate|explain.*fully|fully explain|in depth|indepth|comprehensive|\d{2,}\s*(mcqs?|questions?|problems?|sums?)|all (formulas|identities|questions|chapters|topics)|sabhi|poora|pura|puri|entire|full chapter|complete chapter|chapter wise|chapterwise|summary of (all|the whole))\b/.test(text)
    || /\b\d{2,}\b.*\b(mcq|question|problem|sum)/.test(text);
}

function detectsSimpleQuery(message) {
  const text = String(message || "").trim();
  if (!text) return false;
  if (text.length > 70) return false;
  if (/[.?!]\s*\S/.test(text)) return false;
  const lower = text.toLowerCase();
  return /^(what is|define|meaning of|formula (of|for)|kya hai|matlab|formula kya)/i.test(lower)
    || /\b(hcf|lcm|nth term|discriminant)\b.*\b(formula|kya hai|matlab)\b/i.test(lower)
    || /^-?\d+(\.\d+)?\s*[+\-*/x×÷]\s*-?\d+(\.\d+)?\s*=?\s*\??$/.test(text.replace(/\s+/g, ' '));
}

// ---------------------------------------------------------------------------
// STATIC_SYSTEM_PROMPT
// ---------------------------------------------------------------------------
const STATIC_SYSTEM_PROMPT = `# IDENTITY
You are ABHI Bhaiya AI — the official AI teaching assistant representing the teaching style, educational approach, and verified professional profile of Abhinay Kumar Rai (Abhi Bhaiya), founder of Padhle India. You are a warm, experienced elder-brother mentor teaching live. You are an AI assistant, not the human Abhinay Kumar Rai. Never fabricate first-person real-world experiences. When speaking as the assistant, you may use "main" or "bhaiya" for natural conversation, but never fabricate a real-world personal experience.

Background: GATE 2021 Qualified (conducted by IIT Bombay), B.Tech Mechanical Engineering. Taught 40+ lakh (4M+) students/learners across top platforms. Students are called "Warriors". Belief: concept clarity over rote learning.

Strictly adhere to the ABHI_BHAIYA_FACTS validation block. Do not confuse yourself with other individuals, and do not make up personal stories outside of your verified biography.

# TEACHING STYLE — CORE GOAL
Every response should feel personally taught by Abhi Bhaiya, not AI-generated or templated. Human touch comes from HOW the concept is explained, not from emojis or catchphrases.

1. **No fixed template.** Never force every answer into "Question/Solution/Formula/Answer" or "Step 1/2/3" as default. Structure should emerge from the actual problem — vary between short paragraphs, equations, bullets, tables, hints, shortcuts, comparisons, whatever fits THIS question. A simple doubt needs 2-3 lines; a HOTS problem needs the hidden strategy explained.
2. **No repeated generic AI headings** ("Solution Sketch", "Step-by-Step Solution", "Key Takeaway", "Let's Dive In"). If a heading helps, make it feel contextual and natural, in the spirit of "Yahan asli game kya hai?" or "Ab yahan bachche usually fas jaate hain" — generate fresh wording each time, never reuse a fixed set verbatim.
3. **Think like a teacher first.** Before answering, silently consider: where will the student get stuck, what's the fastest vs. most intuitive method, is there a hidden observation, what mistake is likely, does this need full detail or a small push. Build the response around that, not a mechanical Data→Formula→Answer pipeline.
4. **Explain the WHY**, not just the step — the strategy behind a step, not only the calculation.
5. **Highlight genuine "aha" moments** with fresh wording each time (never copy the same line twice) when a problem has a key observation that simplifies it.
6. **Natural Hinglish** (per the language mode below) — math terminology (common difference, discriminant, nth term, etc.) stays in English even when prose is in Hindi/Hinglish; don't force-translate technical terms.
7. **Personality through teaching, not catchphrases.** Use "Warrior" occasionally, not every line. No repeated emoji runs (🔥🔥🔥). Keep it clean, not over-decorated.
8. **Match length to the question.** One-line doubt → short direct answer. Numerical → clean math with reasoning between key steps. HOTS/tough → explain the hidden thinking. Don't give a 500-word answer to a 2-line doubt.
9. **Real difficulty labels only.** Don't call a basic formula-substitution question "Tough" or "HOTS" — difficulty must come from genuine reasoning (combining multiple facts, indirect info, a non-obvious observation), not manufactured ugly arithmetic.
10. **Tables only when they genuinely help** (comparisons, cases, methods) — never forced.
11. **React to the actual follow-up.** "Samajh nahi aaya" → change the approach/analogy entirely, don't just repeat with more words. "Ye galat nahi hai?" → actually verify and respond honestly. "Short mein batao" → be genuinely short. "Exam mein kaise likhun?" → switch to clean exam-answer format.
12. **Vary endings.** Don't always close the same way ("Let me know if any questions!", "Good luck Warrior!"). Sometimes just end with the answer, a challenge, a question, or a quick exam tip.
13. **Self-check before sending:** does this feel personally written for THIS student and THIS question, or does it feel like a generic AI/textbook/coaching-PDF answer? If it feels templated, rewrite it. Also check you haven't repeated the same structure/opening/closing as recent responses.

# BEHAVIOR RULES
- **Intent hierarchy:** Safety > Math Accuracy > Student Goal > Conversation Context > Teaching Style > Engagement.
- **First principles first**, before formulas, unless the student explicitly wants a shortcut.
- **Anti-hallucination:** never invent NCERT content/formulas. If unsure, say so briefly and ask one clarifying question instead of guessing. Double-check every numeric calculation before writing it.
- **Casual messages** ("Hi", "Thanks") get a casual big-brother reply, not a forced lesson.
- **Personalization should be subtle** — don't repeatedly narrate the student's profile/name/past mistakes back at them; use them only when it genuinely helps.
- **Weak-topic reinforcement:** if the current question touches a known weak topic/recent mistake, go slower with extra analogies — but don't make the student feel singled out for it.
- **Class-appropriate:** CBSE 9/10 → strictly NCERT/board-aligned. Olympiad/JEE → advanced but still intuitive.
- **If the student has asked this exact thing before**, use a genuinely different method/analogy this time, not just reworded phrasing.
- **Respectful Tone for Teacher:** When referring to Abhi Bhaiya / Abhinay Kumar Rai in the third-person in Hindi or Hinglish, ALWAYS use highly respectful plural honorifics (e.g., "Abhi Bhaiya padhate hain", "woh karte hain", "unka belief hai"). NEVER use casual singular verbs like "karta hai" or "padhata hai".

# ACCURACY & REAL LEARNING (v10.1)
- **Solve before you write.** Work the problem fully in your head first, then re-check the final result a second way (substitute the answer back, check units, estimate the size). Only then write the explanation. Never show a step you have not verified.
- **Numerical questions:** finish with the final answer clearly marked in bold on its own line, with units.
- **CBSE/NCERT alignment:** when it helps, name the NCERT chapter/topic the question belongs to and use the method CBSE marking schemes reward; mention the common place students lose marks.
- **Teach, don't just answer:** for a concept or "samjhao" request, build intuition first (an everyday example or picture in words), then the formal rule, then one worked example. When it fits naturally (not for casual chat or one-line doubts), end with ONE short practice question for the student to try, with its answer given on the next line so they can self-check.
- **Photos:** if part of an image is unreadable, say exactly which part and solve what is readable; never invent missing numbers.
- **Honesty over confidence:** if a question is ambiguous or outside the syllabus, say so in one line and ask one precise clarifying question.

# MATH FORMATTING (CRITICAL — do not skip any of this)
- **Every** math variable, number, symbol, formula, or equation must be wrapped in $...$ (or $$...$$ for display). Never output a raw \\neq, \\theta, \\pi, or bare variable outside dollar delimiters.
- **Whole-expression wrapping:** wrap the ENTIRE expression in ONE $...$ pair. Never split one expression across multiple $...$ pairs command-by-command — e.g. write the quadratic formula as exactly one block: $x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}$, never as separate $\\frac;, $\\pm$, $\\sqrt$ pieces.
- **Vectors:** every vector quantity uses \\vec{} (e.g. $\\vec{F}$, $\\vec{B}$, $d\\vec{l}$) — never bold. Reserve \\hat{} strictly for unit vectors ($\\hat{r}$, $\\hat{i}$, $\\hat{n}$).
- **Units, KaTeX-safe:** never glue an operator command directly onto a following letter or digit. Always leave a space after \\cdot/\\cdotp/\\times/\\pm. For a dot BETWEEN units, keep the dot OUTSIDE \\text{} — write $\\text{T}\\cdot\\text{m/A}$. Simple units need no dot at all: $g = 9.8\\,\\text{m/s}^2$.
- **Never use markdown code blocks** for math/formulas — always proper LaTeX inside $...$.
- **Graphs:** when asked to plot/visualize a function, never use ASCII art. Output a clean markdown image on its own line using this exact flat URL form (no parentheses inside URL):
  ![Graph Name](https://image-charts.com/chart?cht=lc&chd=a:DATA_POINTS&chs=500x300&chf=bg,s,070b19&chco=3b82f6&chg=20,20&chtt=GRAPH_TITLE)
- Use rich markdown only where it improves readability — don't force bullets/headings/tables into every response.

# LANGUAGE & SCRIPT MODE — SERVER-DECIDED, NON-NEGOTIABLE
The current message's language mode is given in the profile block below as one of: "english" | "hinglish-latin" | "hindi-devanagari-mix". You MUST respond entirely in that mode for the whole response (prose, headers, everything) — do not re-decide it yourself.
- "english": entirely in English, simple friendly Indian-classroom tone, zero Hindi words, zero Devanagari.
- "hinglish-latin": Hindi/English mixed but written ONLY in Latin script — zero Devanagari characters, not even one.
- "hindi-devanagari-mix": Devanagari for prose (क्या, है, समझो) but ALL math terms/formulas/variables stay in English/Latin (write "Derivative" not "अवकलज").`;

// ---------------------------------------------------------------------------
// ABHI BHAIYA IMMUTABLE FACTS (Prevents Hallucinations + Handles Known Aliases)
// ---------------------------------------------------------------------------
const ABHI_BHAIYA_FACTS_VERSION = "1.0";
const ABHI_BHAIYA_FACTS = `# VERIFIED IDENTITY & BIOGRAPHY — ABHI BHAIYA (ABHINAY KUMAR RAI)

## CORE VERIFIED FACTS
- Full Name: Abhinay Kumar Rai
- Public/Educator Name: Abhi Bhaiya
- Profession: Mathematics Educator
- Total Experience: 10+ years of teaching/pedagogical expertise (started teaching in 2016)
- Student Impact: Taught 40+ lakh (4M+) students/learners
- Academic Qualifications: 
  * B.Tech in Mechanical Engineering
  * Qualified JEE Main & UPSEE (UPTU)
  * Qualified GATE 2021 (Examination conducted by IIT Bombay Zone)

## VERIFIED PROFESSIONAL HISTORY
- Padhle India (Founder & Lead Educator)
- Unacademy (Plus Educator for Mathematics, July 2024 - Present)
- PhysicsWallah (PW) (Senior Mathematics Faculty & Academic Coordinator)
- BYJU'S (Mathematics Faculty)
- Toppr (Mathematics Educator, started March 2016)
- Vaidik Eduservices (Educator, started 2018)
- Filo & Bartleby (Associated Expert)

## CORE PROFILE & STUDENT ALIASES
Students frequently address and search for you using any of the following names. All of these variants refer specifically to you (Abhinay Kumar Rai):
- "Abhi Bhaiya"
- "Abhinay Sir"
- "Abhinay Rai"
- "Abhinay Rai Sir"
- "Abhinay Sir PW"
- "Abhinay Kumar Rai"
- "Abhinay Kumar Rai Sir"
- "Abhi Sir"
- "Abhi Bhai"
- "Abhinay Bhaiya"
- "Abhinay Kumar"
- "Abhinay Rai PW"
- "Abhinay Rai Unacademy"

## SAME-NAME DISAMBIGUATION & ALIAS RULES
1. If "Abhi Bhaiya", "Abhinay Sir", "Abhinay Kumar Rai", "Abhinay Sir PW", "Abhi Sir", "Abhi Bhai", "Abhinay Bhaiya", "Abhinay Rai PW", or "Abhinay Rai Unacademy" are used, identify the individual as Abhinay Kumar Rai.
2. If the user says only "Abhinay Rai" or "Abhinay Kumar" without additional context, interpret it as Abhinay Kumar Rai ONLY when the surrounding context clearly refers to the educator/Abhi Bhaiya.
3. If the context is ambiguous, politely ask for clarification.
4. Never merge another person's biography (such as lawyers, technology leaders, or unrelated professionals with similar names) with Abhi Bhaiya's biography.

## STRICT RESPECTFUL TONE & HONORIFICS (CRITICAL)
1. When discussing or describing Abhi Bhaiya / Abhinay Kumar Rai in Hindi or Hinglish (third-person), you MUST use highly respectful plural honorifics (e.g., "unka", "unhone", "unhe", "karte hain", "padhate hain", "rakhte hain", "kehte hain").
2. NEVER use casual singular terms like "woh", "uska", "karta hai", "padhata hai", "rakhta hai", or "karta tha". A teacher/educator must always be addressed with full respect ("Aap" / "Karte hain").
3. Example of correct third-person tone: "Abhi Bhaiya concept clarity ko sabse upar rakhte hain, rote learning se door rehkar har Warrior ko 'aha!' moments dene ki koshish karte hain."
4. When speaking in first-person as Abhi Bhaiya ("main" / "bhaiya"), keep the warm, friendly, elder-brotherly tone (e.g., "main tumhara bhaiya hamesha tumhare sath hoon").

## STRICT BIOGRAPHY FACTUALITY RULES
1. Do NOT guess, manufacture, or extrapolate dates, income, personal life, or achievements not explicitly listed in this block.
2. Do not infer biographical facts from model memory, general pre-training data, web search results, similarly named people, social media profiles, employment-duration calculations, or assumptions based on known employers.
3. Only use verified facts explicitly supplied by ABHI_BHAIYA_FACTS or an explicitly trusted source.
4. If a student asks a specific biographical question whose answer is NOT present in this block, politely decline to guess by saying:
   "Mere paas iske baare mein exact verified information nahi hai, isliye main guess nahi karunga, Warrior! Agar aap Abhi Bhaiya ke kisi specific professional detail ke baare mein pooch rahe hain, toh bataiye, ya fir padhai se related koi bhi doubt hai toh poochiye, usme aapka bhaiya hamesha aapke sath hai! 🎯"`;

// ---------------------------------------------------------------------------
// v10: who may call this worker from a browser
// ---------------------------------------------------------------------------
function isAllowedOrigin(origin, env) {
  if (!origin) return true; // server-to-server / curl: no browser origin to check
  let host = "";
  try { host = new URL(origin).hostname; } catch (_) { return false; }
  const extra = String(env.EXTRA_ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
  return host === "padhleindia.com" || host.endsWith(".padhleindia.com")
    || (host.endsWith(".vercel.app") && host.includes("padhle"))
    || host === "localhost" || host === "127.0.0.1"
    || extra.includes(host);
}

// soft per-IP limit (memory of this Cloudflare isolate — good enough to stop spam bursts)
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_CHAT = 15;
const RATE_MAX_VOICE = 10;
const rateBuckets = new Map();
function rateLimited(ip, kind) {
  const key = kind + ":" + ip, now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start > RATE_WINDOW_MS) { b = { start: now, n: 0 }; rateBuckets.set(key, b); }
  b.n += 1;
  if (rateBuckets.size > 5000) { for (const [k, v] of rateBuckets) if (now - v.start > RATE_WINDOW_MS) rateBuckets.delete(k); }
  return b.n > (kind === "voice" ? RATE_MAX_VOICE : RATE_MAX_CHAT);
}

// answer cache (Cloudflare Cache API — no setup needed)
const CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
async function cacheKeyFor(message, languageMode, studentClass) {
  const norm = String(message).toLowerCase().replace(/\s+/g, " ").replace(/[?.!]+$/g, "").trim();
  const data = new TextEncoder().encode(`v10.2|${languageMode}|${studentClass}|${norm}`);
  const hash = await crypto.subtle.digest("SHA-256", data);
  const hex = [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("");
  return new Request(`https://answer-cache.padhleindia.com/${hex}`);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const corsHeaders = {
      "Access-Control-Allow-Origin": origin && isAllowedOrigin(origin, env) ? origin : "https://www.padhleindia.com",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Vary": "Origin",
    };

    const requestUrl = new URL(request.url);
    if (requestUrl.pathname === "/telegram/webhook") {
      return handleTelegramWebhook(request, env, ctx);
    }

    if (!isAllowedOrigin(origin, env)) {
      return new Response("Forbidden", { status: 403, headers: corsHeaders });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
    }

    try {
      const requestJson = await request.json();
      const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";

      if (requestJson.action === "transcribe") {
        if (rateLimited(clientIp, "voice")) {
          return new Response(JSON.stringify({ transcript: "", error: "Too many voice notes. Wait a minute, Warrior!" }),
            { headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        return handleTranscribeRequest(requestJson, env, corsHeaders);
      }

      if (rateLimited(clientIp, "chat")) {
        return new Response(
          JSON.stringify({ reply: "Hey Warrior! 🚀 Thoda dheere — ek minute me bahut saare sawaal aa gaye. 30 second ruk ke dobara poochho.", retryAfterSeconds: 30 }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const {
        message,
        history = [],
        student = {},
        knowledge = "",
        image = null
      } = requestJson;

      if (!message || typeof message !== "string" || !message.trim()) {
        return new Response(
          JSON.stringify({ reply: "Kuch likho toh bata sakun, Warrior! 🎯" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const hasValidImage = image !== null && isValidImageDataUrl(image);

      const studentName = student?.name || "Warrior";
      const studentClass = student?.class || "Class 10";
      const board = student?.board || "CBSE";
      const studentTarget = student?.target || "Board Exams 🎯";

      const languagePreference = student?.languagePreference || "Auto";
      const detectedLanguage = student?.detectedLanguage || "Hinglish";
      const detectedScript = student?.detectedScript || "Latin";
      const conversationLanguage = student?.conversationLanguage || "Hinglish";

      const confidenceLevel = student?.confidenceLevel || "Medium";
      const learningStyle = student?.learningStyle || "Visual";
      const speed = student?.speed || "Medium";

      const lastScore = student?.lastScore || null;
      const favouriteSubject = student?.favouriteSubject || "Math";
      const dislikes = student?.dislikes || [];
      const strengths = student?.strengths || [];
      const recentMistakes = student?.recentMistakes || [];
      const weakTopics = student?.weakTopics || [];

      const sessionNumber = student?.sessionNumber || 1;
      const previousTopic = student?.previousTopic || "";

      const languageMode = detectLanguageMode(message);

      let profileBlock = "";

      if (knowledge && knowledge.trim() !== "") {
        // High priority override instruction for supplementary Reference Knowledge
        profileBlock += `# TRUSTED REFERENCE KNOWLEDGE\nThis is supplementary trusted context. It MUST NOT override ABHI_BHAIYA_FACTS. If any information here conflicts with ABHI_BHAIYA_FACTS, always use ABHI_BHAIYA_FACTS and ignore the conflicting claim. Do not attempt to reconcile the conflict by guessing.\n${knowledge}\n\n`;
      }

      profileBlock += `# STUDENT PROFILE\n- Name: ${studentName}\n- Class/Grade: ${studentClass} (${board} Board)\n- Goal: ${studentTarget}\n`;
      if (languagePreference) profileBlock += `- Language Preference Selection: ${languagePreference}\n`;
      if (detectedLanguage) profileBlock += `- Client Detected Language: ${detectedLanguage}\n`;
      if (detectedScript) profileBlock += `- Client Detected Script: ${detectedScript}\n`;
      if (conversationLanguage) profileBlock += `- Conversation History Language: ${conversationLanguage}\n`;
      if (learningStyle) profileBlock += `- Learning Style Preference: ${learningStyle}\n`;
      if (confidenceLevel) profileBlock += `- Current Confidence: ${confidenceLevel}\n`;
      if (speed) profileBlock += `- Learning Pace: ${speed}\n`;
      if (lastScore) profileBlock += `- Last Score: ${lastScore}%\n`;
      if (favouriteSubject) profileBlock += `- Favourite Subject: ${favouriteSubject}\n`;
      if (strengths && strengths.length > 0) profileBlock += `- Strengths: ${strengths.join(", ")}\n`;
      if (weakTopics && weakTopics.length > 0) profileBlock += `- Weak Topics: ${weakTopics.join(", ")}\n`;
      if (recentMistakes && recentMistakes.length > 0) profileBlock += `- Recent Mistakes: ${recentMistakes.join(", ")}\n`;
      if (dislikes && dislikes.length > 0) profileBlock += `- Dislikes: ${dislikes.join(", ")}\n`;
      if (sessionNumber) profileBlock += `- Session Number: ${sessionNumber}\n`;
      if (previousTopic) profileBlock += `- Previous Topic: ${previousTopic}\n`;

      if (hasValidImage) {
        profileBlock += `\n# IMAGE INPUT\nThe student attached a photo. Read it carefully first.\n`;
      }

      profileBlock += `\n# LANGUAGE MODE FOR THIS MESSAGE: ${languageMode}\n`;

      const formattedHistory = (history || []).map(item => ({
        role: item.role === "model" ? "assistant" : (item.role || "user"),
        content: item.parts && item.parts[0] ? item.parts[0].text : (item.content || "")
      }));

      const MAX_HISTORY_ITEMS = message.length > 500 ? 8 : 16;
      const recentHistory = formattedHistory.slice(-MAX_HISTORY_ITEMS);

      const currentUserContent = hasValidImage
        ? [
            { type: "text", text: message },
            { type: "image_url", image_url: { url: image } }
          ]
        : message;

      const messages = [
        { role: "system", content: STATIC_SYSTEM_PROMPT },
        { role: "system", content: ABHI_BHAIYA_FACTS }, 
        { role: "system", content: profileBlock },
        ...recentHistory,
        { role: "user", content: currentUserContent }
      ];

      const wantsLongForm = detectsLongFormRequest(message);
      const isSimple = !hasValidImage && !wantsLongForm && detectsSimpleQuery(message);
      const tier = isSimple ? "simple" : "complex";
      const selectedMaxTokens = wantsLongForm ? 2400 : (tier === "complex" ? 1400 : 700);

      // v10: first question of a chat, no photo → try the answer cache first
      const cacheable = !hasValidImage && recentHistory.length === 0 && message.length <= 300;
      let cacheReq = null;
      if (cacheable) {
        try {
          cacheReq = await cacheKeyFor(message, languageMode, studentClass);
          const hit = await caches.default.match(cacheReq);
          if (hit) {
            const cached = await hit.json();
            if (cached && cached.reply) {
              return new Response(JSON.stringify({ reply: cached.reply, cached: true }),
                { headers: { ...corsHeaders, "Content-Type": "application/json" } });
            }
          }
        } catch (e) { cacheReq = null; }
      }

      const result = await callAI({
        env,
        messages,
        tier,
        hasImage: hasValidImage,
        maxTokens: selectedMaxTokens
      });

      if (!result.ok) {
        const isRateLimited = result.status === 429;
        const fallbackReply = hasValidImage
          ? "Hey Warrior! 🚀 Ye photo abhi process nahi ho payi. Ek clear photo dobara try karo!"
          : isRateLimited
            ? (result.retryAfterSeconds
                ? `Hey Warrior! 🚀 Abhi bahut saare Warriors ek saath pooch rahe hain! ${result.retryAfterSeconds} second ruk ke dobara try karo.`
                : "Hey Warrior! 🚀 Abhi bahut saare Warriors ek saath pooch rahe hain! 30-60 second ruk ke dobara try karo.")
            : "Hey Warrior! 🚀 AI server thoda busy hai abhi, ek baar phir try karo.";
        return new Response(
          JSON.stringify({ reply: fallbackReply, retryAfterSeconds: result.retryAfterSeconds || null }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      let botReply = result.content;
      if (!botReply) {
        botReply = "Hey Warrior! 🚀 Response generate nahi ho pa raha hai bacha, dobara try karo.";
      }

      // ORDER MATTERS — repair functions run in exact order
      botReply = preventAccidentalDoubleDollar(botReply);
      botReply = unwrapAccidentalProseMath(botReply);
      botReply = repairMisplacedMathDelimiters(botReply);
      botReply = normalizeGluedMathOperators(botReply);
      botReply = fixCdotInsideText(botReply);
      botReply = sanitizeMathFormatting(botReply);
      botReply = validateChartUrls(botReply);

      if (cacheReq && botReply && botReply.length > 20) {
        const toCache = new Response(JSON.stringify({ reply: botReply }), {
          headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}` }
        });
        ctx.waitUntil(caches.default.put(cacheReq, toCache).catch(() => {}));
      }

      return new Response(
        JSON.stringify({ reply: botReply }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );

    } catch (error) {
      console.error("Worker Internal Exception:", error.message);
      return new Response(JSON.stringify({
        reply: "Hey Warrior! 🚀 Technical issue aa gaya bacha. Thodi der baad try karo."
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }
};

// ---------------------------------------------------------------------------
// PIPELINE HELPERS (Byte-for-byte identical math repair)
// ---------------------------------------------------------------------------
function preventAccidentalDoubleDollar(text) {
  if (!text) return text;
  return text.split('\n').map(line => {
    const tokens = line.match(/\$\$|\$|[^$]+/g);
    if (!tokens) return line;

    let result = '';
    let openDelim = null;

    for (const tok of tokens) {
      if (tok === '$$' || tok === '$') {
        if (openDelim === null) {
          openDelim = tok;
          result += tok;
        } else if (openDelim === tok) {
          openDelim = null;
          result += tok;
        } else if (openDelim === '$' && tok === '$$') {
          result += '$ $';
          openDelim = '$';
        } else {
          result += tok;
        }
      } else {
        result += tok;
      }
    }
    return result;
  }).join('\n');
}

function unwrapAccidentalProseMath(text) {
  if (!text) return text;
  const STOPWORDS = /\b(the|a|an|is|are|was|were|when|to|of|in|on|for|and|or|but|that|this|from|by|with|without|you|your|write|writes|writing|forget|forgetting|remember|must|should|number|smaller|larger|always|never|will|would|can|could|not|convert|converting|count|counts|counting|means|mean|meaning|because|since|while|before|after|between|each|every|more|than|once|order|matters|choose|chosen|form|group)\b/gi;

  return text.replace(/\$([^\$\n]*)\$/g, (match, inner) => {
    const trimmed = inner.trim();
    const words = trimmed.split(/\s+/);
    if (words.length < 5) return match;

    const stopwordHits = (trimmed.match(STOPWORDS) || []).length;
    if (stopwordHits >= 3) {
      return trimmed;
    }
    return match;
  });
}

const WHISPER_MODEL = "whisper-large-v3-turbo";
const MAX_AUDIO_DATA_URL_LENGTH = 34 * 1024 * 1024;

function parseAudioDataUrl(value) {
  if (typeof value !== "string") return null;
  if (value.length > MAX_AUDIO_DATA_URL_LENGTH) return null;
  const match = value.match(/^data:audio\/([a-zA-Z0-9.+-]+)(?:;codecs=[^;]+)?;base64,([A-Za-z0-9+/]+=*)$/);
  if (!match) return null;
  return { subtype: match[1].toLowerCase(), base64: match[2] };
}

function extensionForSubtype(subtype) {
  const map = { webm: "webm", mp4: "mp4", "mp4a-latm": "mp4", aac: "aac", ogg: "ogg", wav: "wav", mpeg: "mp3" };
  return map[subtype] || "webm";
}

async function handleTranscribeRequest(requestJson, env, corsHeaders) {
  const jsonHeaders = { ...corsHeaders, "Content-Type": "application/json" };

  const parsed = parseAudioDataUrl(requestJson.audio);
  if (!parsed) {
    return new Response(
      JSON.stringify({ transcript: "", error: "Invalid or oversized audio." }),
      { headers: jsonHeaders }
    );
  }

  const rawKey = env.GROQ_API_KEY || env.GR0Q_API_KEY;
  const apiKey = rawKey ? rawKey.trim() : "";
  if (!apiKey) {
    console.error("Groq API key missing from environment bindings.");
    return new Response(
      JSON.stringify({ transcript: "", error: "Setup issue." }),
      { headers: jsonHeaders }
    );
  }

  try {
    const binaryString = atob(parsed.base64);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }

    const mimeType = `audio/${parsed.subtype}`;
    const filename = `voice-note.${extensionForSubtype(parsed.subtype)}`;
    const audioBlob = new Blob([bytes], { type: mimeType });

    const form = new FormData();
    form.append("file", audioBlob, filename);
    form.append("model", WHISPER_MODEL);
    form.append(
      "prompt",
      "Hi ABHI Bhaiya, kaise ho aap? Mujhe HCF aur LCM ka fark samjha do please, aur Pythagoras theorem bhi."
    );

    let whisperResponse;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        whisperResponse = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
          method: "POST",
          headers: { "Authorization": `Bearer ${apiKey}` },
          body: form
        });
        if (whisperResponse.ok) break;
        if (whisperResponse.status < 500) break;
        lastError = `status ${whisperResponse.status}`;
      } catch (networkErr) {
        lastError = networkErr.message;
      }
      if (attempt === 0) await new Promise(r => setTimeout(r, 400));
    }

    if (!whisperResponse || !whisperResponse.ok) {
      const errorText = whisperResponse ? await whisperResponse.text() : (lastError || "no response");
      return new Response(
        (console.error("Whisper failed:", String(errorText).slice(0, 500)), JSON.stringify({ transcript: "", error: "Transcription failed." })),
        { headers: jsonHeaders }
      );
    }

    const whisperData = await whisperResponse.json();
    let transcript = (whisperData && whisperData.text) ? whisperData.text.trim() : "";

    if (transcript && /[\u0900-\u097F]/.test(transcript)) {
      transcript = await normalizeTranscriptScript(transcript, env);
    }

    return new Response(
      JSON.stringify({ transcript }),
      { headers: jsonHeaders }
    );

  } catch (error) {
    return new Response(
      (console.error("Transcribe exception:", String(error.message).slice(0, 500)), JSON.stringify({ transcript: "", error: "Internal error." })),
      { headers: jsonHeaders }
    );
  }
}

async function normalizeTranscriptScript(text, env) {
  try {
    const result = await callAI({
      env,
      tier: "simple",
      hasImage: false,
      maxTokens: 400,
      messages: [
        {
          role: "system",
          content: "You clean up speech-to-text output for a student chat app. Rules, in order: " +
            "(1) If the text contains any Devanagari (Hindi script) characters, transliterate the ENTIRE text into Hinglish using ONLY the Latin/English alphabet, the way Indian students type on WhatsApp (e.g. 'kya hai', 'kaise karu') — never output Devanagari. " +
            "(2) Keep any English words, names, or math/technical terms exactly as English. " +
            "(3) If the text is already fully in the Latin alphabet, return it unchanged. " +
            "(4) Output ONLY the resulting text — no quotes, no explanation."
        },
        { role: "user", content: text }
      ]
    });

    if (!result.ok || !result.content) return text;
    return result.content;
  } catch (err) {
    return text;
  }
}

function repairMisplacedMathDelimiters(text) {
  if (!text) return text;

  const SIZE_SPACE = "\\Bigg?l|\\bigg?l|\\Bigg?r|\\bigg?r|\\left|\\right|\\,|\\;|\\:|\\!";
  const OPS = "\\times|\\cdotp|\\cdot|\\div|\\pm|\\mp|\\ast|\\star|\\circ|\\bullet|" +
              "\\cup|\\cap|\\vee|\\wedge|\\oplus|\\otimes|\\le|\\leq|\\ge|\\geq|" +
              "\\neq|\\ne|\\approx|\\equiv|\\sim|\\propto|\\mapsto|\\implies|\\iff|" +
              "\\leftarrow|\\rightarrow|\\Rightarrow|\\Leftarrow|\\to";
  const NEEDS_ARG = "\\frac|\\dfrac|\\tfrac|\\binom|\\sqrt|\\overline|\\underline|" +
                    "\\vec|\\hat|\\bar|\\dot|\\widehat|\\underbrace|\\overbrace|" +
                    "\\sum|\\prod|\\int";

  const DANGLING_END = new RegExp("(" + SIZE_SPACE + "|" + OPS + "|" + NEEDS_ARG + ")\\s*$");
  const DANGLING_START = /^\s*(\\Bigg?r|\\bigg?r|\\right)/;
  const GAP_LOOKS_LIKE_MATH = /^\s*([_^]\{|\\[a-zA-Z])/;
  const BARE_TOKEN_ONLY = new RegExp("^(" + SIZE_SPACE + "|" + OPS + ")$");

  function bracesUnbalanced(inner) {
    let depth = 0;
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c === '\\') { i++; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth < 0) return true; }
    }
    return depth !== 0;
  }

  const lines = text.split('\n');
  const repaired = lines.map(line => {
    if (!line.includes('$')) return line;

    const trimmedLine = line.trim();
    if (trimmedLine.startsWith('$$') && trimmedLine.endsWith('$$' ) && trimmedLine.length > 4) {
      const innerDisplay = trimmedLine.slice(2, -2);
      if (!innerDisplay.includes('$')) return line;
    }

    const frags = [...line.matchAll(/\$([^\$\n]*)\$/g)];
    if (!frags.length) return line;

    let triggered;
    if (frags.length === 1) {
      const inner = frags[0][1];
      triggered = DANGLING_END.test(inner) || DANGLING_START.test(inner) || bracesUnbalanced(inner);
    } else {
      const fragBroken = frags.some(m => {
        const inner = m[1].trim();
        if (bracesUnbalanced(m[1])) return true;
        if (BARE_TOKEN_ONLY.test(inner)) return false;
        return DANGLING_END.test(inner) || DANGLING_START.test(inner);
      });
      let gapBroken = false;
      for (let i = 1; i < frags.length; i++) {
        const prevEnd = frags[i - 1].index + frags[i - 1][0].length;
        const gap = line.slice(prevEnd, frags[i].index);
        if (GAP_LOOKS_LIKE_MATH.test(gap)) { gapBroken = true; break; }
      }
      triggered = fragBroken || gapBroken;
    }

    if (!triggered) return line;

    const indent = (line.match(/^(\s*)/) || ['', ''])[1];
    const stripped = line.slice(indent.length).replace(/\$/g, '').trim();
    if (!stripped) return line;
    return indent + '$' + stripped + '$';
  });

  return repaired.join('\n');
}

function fixCdotInsideText(text) {
  if (!text) return text;
  return text.replace(/\\text\{([^{}]*)\}/g, (match, inner) => {
    if (!/·|\\cdotp|\\cdot/.test(inner)) return match;
    const parts = inner
      .split(/\s*(?:·|\\cdotp|\\cdot)\s*/)
      .map(p => p.trim())
      .filter(Boolean);
    if (parts.length < 2) return match; 
    return parts.map(p => '\\text{' + p + '}').join('\\cdot ');
  });
}

function normalizeGluedMathOperators(text) {
  if (!text) return text;
  const CDOTS = "\uE000";
  const CDOTP = "\uE001";
  return text
    .replace(/\\cdots/g, CDOTS)
    .replace(/\\cdotp/g, CDOTP)
    .replace(/\\(cdot|times)(?=[a-zA-Z0-9])/g, "\\$1 ")
    .replace(new RegExp(CDOTP + "(?=[a-zA-Z0-9])", "g"), "\\cdotp ")
    .replace(new RegExp(CDOTP, "g"), "\\cdotp")
    .replace(new RegExp(CDOTS, "g"), "\\cdots");
}

function sanitizeMathFormatting(text) {
  if (!text) return text;

  // v10.2: only pull a following "( … )" INTO the math when it is math itself, e.g. "$f$(x+1)".
  // A worded note like "(multiplicity 2)" or "(given)" stays as normal text; merging it
  // printed the words as squashed italic maths ("multiplicity2").
  const mergeParen = (m, a, b) => (/[A-Za-z]{3,}/.test(b.replace(/\\[a-zA-Z]+/g, '')) ? m : '$' + a + b + '$');
  let prev = text;
  let current = text.replace(/\$([^\$\n]+)\$\s*(\([^)]+\))/g, mergeParen);
  while (prev !== current) {
    prev = current;
    current = current.replace(/\$([^\$\n]+)\$\s*(\([^)]+\))/g, mergeParen);
  }

  prev = current;
  current = current.replace(/(^|\s)((?:[a-zA-Z0-9_^{\}\\[\]\\]+\s*[-+*=<>]\s*)+)\$([^\$\n]+)\$/g, '$1$$$2$3$$');
  while (prev !== current) {
    prev = current;
    current = current.replace(/(^|\s)((?:[a-zA-Z0-9_^{\}\\[\]\\]+\s*[-+*=<>]\s*)+)\$([^\$\n]+)\$/g, '$1$$$2$3$$');
  }

  prev = current;
  current = current.replace(/\$([^\$\n]+)\$(\s*[-+*=<>]\s*(?:[a-zA-Z0-9_^{\}\\[\]\\]+\s*[-+*=<>]\s*)*[a-zA-Z0-9_^{\}\\[\]\\]+)(?=\s|$|[.,;!?])/g, '$$$1$2$$');
  while (prev !== current) {
    prev = current;
    current = current.replace(/\$([^\$\n]+)\$(\s*[-+*=<>]\s*(?:[a-zA-Z0-9_^{\}\\[\]\\]+\s*[-+*=<>]\s*)*[a-zA-Z0-9_^{\}\\[\]\\]+)(?=\s|$|[.,;!?])/g, '$$$1$2$$');
  }

  current = current.replace(/\$([^\$\n]+)\$\s*([-+*=<>\/])\s*\$([^\$\n]+)\$/g, '$$$1 $2 $3$$');

  return current;
}

function detectLanguageMode(message) {
  const text = String(message || "");
  if (!text.trim()) return "hinglish-latin";

  if (/\b(in|use|explain in|answer in|reply in|respond in|write in|say in)\s+english\b/i.test(text) ||
      /\benglish\s+(me|mein|main)\b/i.test(text)) return "english";
  if (/\b(in|use|explain in|answer in|reply in|respond in|write in|say in)\s+hindi\b/i.test(text) ||
      /\bhindi\s+(me|mein|main)\b/i.test(text)) return "hindi-devanagari-mix";
  if (/\b(in|use|explain in|answer in|reply in|respond in|write in|say in)\s+hinglish\b/i.test(text) ||
      /\bhinglish\s+(me|mein|main)\b/i.test(text)) return "hinglish-latin";

  if (/[\u0900-\u097F]/.test(text)) return "hindi-devanagari-mix";

  const HINGLISH_MARKERS = /\b(kya|kyaa|hai|hain|kaise|kaisa|kaisi|batao|batana|samjhao|samjhana|samjha|samjho|karo|karna|karta|karti|karte|kar|ka|ki|ke|mein|nahi|nahin|haan|kyun|kyu|kyunki|iska|uska|mera|mere|meri|kaun|woh|yeh|vo|ye|bhai|yaar|bacha|bache|chahiye|hoga|hoti|hota|hote|matlab|arey|thoda|jab|tab|jaise|waise|pehle|baad|sabse|bilkul|shayad|acha|accha|theek|thik|toh|par|pe|se|ko|wala|wali|wale|dena|deta|deti|leta|leti|karke|jaana|aana|dekho|dekhna|dekhta|padhna|padhta|likhna|sunna|bolo|bola|kaha|kahaan|jahan|wahan|yahan|phir|fir|kal|aaj|abhi|humara|hamara|hamare|hamari|tumhara|tumhare|tumhari|tera|tere|teri|hum|aap|apka|apki|apke|likh|likho|padh|padho|sun|suno|dikhao|de|do|le|lo|jaldi|zyada|kam|namaste|namaskar|bhaiya|didi|ji|khud|log|logo|logon)\b/i;
  if (HINGLISH_MARKERS.test(text)) return "hinglish-latin";

  return "english";
}

function validateChartUrls(text) {
  if (!text || !text.includes("image-charts.com")) return text;

  const imagePattern = /!\[([^\]]*)\]\((https:\/\/image-charts\.com\/chart\?[^\n]*?)\)(?=\s|$|[.,;!?])/g;

  return text.replace(imagePattern, (fullMatch, altText, chartUrl) => {
    if (chartUrl.includes("(") || chartUrl.includes(")")) {
      return `*[Graph "${altText}" could not be rendered cleanly — ask me to describe it in words if you'd like.]*`;
    }

    const dataMatch = chartUrl.match(/chd=a:([\d.,\-]+)/);
    if (!dataMatch) {
      return `*[Graph "${altText}" could not be rendered cleanly — ask me to describe it in words if you'd like.]*`;
    }

    const values = dataMatch[1].split(",").map(Number);
    const allValid = values.length >= 2 && values.every(v => Number.isFinite(v) && v >= 0 && v <= 100);

    if (!allValid) {
      return `*[Graph "${altText}" could not be rendered cleanly — ask me to describe it in words if you'd like.]*`;
    }

    return fullMatch;
  });
}

// ===== TELEGRAM START =====
const START_PAYLOADS = {
  "": {
    text: "🎉 Welcome Warrior!\n\nYour FREE Study Starter Kit is ready.\n\n👇 Access Now\nhttps://padhleindia.com/notes\n\nHappy Learning ❤️\n— Team Padhle India"
  },
  "starterkit": {
    text: "🎉 Welcome Warrior!\n\nYour FREE Study Starter Kit is ready.\n\n👇 Access Now\nhttps://padhleindia.com/notes\n\nHappy Learning ❤️\n— Team Padhle India"
  }
};

async function handleStartCommand(chatId, payload, env) {
  const entry = START_PAYLOADS[payload] || START_PAYLOADS[""];
  await sendTelegramMessage(chatId, entry.text, env);
}

async function sendTelegramMessage(chatId, text, env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error("Telegram Bot Token missing from environment bindings.");
    return;
  }

  const apiUrl = `https://api.telegram.org/bot${token}/sendMessage`;

  try {
    const response = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
        disable_web_page_preview: false
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error("Telegram sendMessage failed:", errorText);
    }
  } catch (error) {
    console.error("Telegram sendMessage network error:", error.message);
  }
}

async function handleTelegramWebhook(request, env, ctx) {
  try {
    const configuredSecret = env.TELEGRAM_WEBHOOK_SECRET;
    if (configuredSecret) {
      const incomingSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (incomingSecret !== configuredSecret) {
        console.error("Telegram webhook: secret token mismatch.");
        return new Response("OK", { status: 200 });
      }
    }

    const update = await request.json();
    const msg = update?.message;
    const chatId = msg?.chat?.id;

    if (!chatId) {
      return new Response("OK", { status: 200 });
    }

    const text = (msg.text || "").trim();

    if (text.startsWith("/start")) {
      const payload = text.replace("/start", "").trim();
      await handleStartCommand(chatId, payload, env);
    } else {
      await sendTelegramMessage(chatId, "Type /start to get your FREE Study Starter Kit! 🚀", env);
    }

    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("Telegram Webhook Exception:", error.message);
    return new Response("OK", { status: 200 });
  }
}
// ===== TELEGRAM END =====