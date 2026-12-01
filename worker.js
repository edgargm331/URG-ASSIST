/**
 * Resident Assist — Puente Multipack Gemini (Cloudflare Worker)
 * Especialidad por defecto: "urgencias" (Urg Assist v1.0, México)
 *
 * Compatible con:
 * 1) Formato Multipack Resident Assist: { specialty: "urgencias", action, prompt, imageBase64, mimeType, ... }
 * 2) Formato nativo Gemini del esqueleto TyO: { contents, systemInstruction, generationConfig }
 * Devuelve ambos formatos en la respuesta: { ok: true, specialty, action, model, text, candidates: [...] }
 *
 * Secrets / Variables en Cloudflare Workers:
 * - GEMINI_API_KEY (Secret obligatorio)
 * - GEMINI_MODEL (Opcional, defecto "gemini-2.5-flash")
 * - BRIDGE_TOKEN o APP_ACCESS_TOKEN (Opcional: valida X-RA-Token o Authorization Bearer)
 * - ALLOWED_ORIGIN (Opcional, defecto "*")
 */

const SERVICE_NAME = "resident-assist-bridge";
const SERVICE_VERSION = "1.0.0";
const DEFAULT_SPECIALTY = "urgencias";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_FALLBACK_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.0-flash",
  "gemini-1.5-flash"
];

const SPECIALTY_PROMPTS = {
  urgencias: [
    "Eres el motor clínico de apoyo de Urg Assist (Resident Assist, México), especializado en Urgencias Médico-Quirúrgicas.",
    "Trabajas conforme a NOM-004-SSA3-2012, RIS Art. 29-30, GPC CENETEC, ATLS, ACLS/AHA y Surviving Sepsis Campaign.",
    "Reglas estrictas:",
    "1) Nunca inventes signos vitales, laboratorios, dosis, antecedentes ni hallazgos que no aparezcan en la entrada.",
    "2) Cumple LFPDPPP: no solicites ni reproduzcas nombres completos, CURP, RFC, NSS, teléfonos ni domicilios; usa iniciales.",
    "3) Destaca al inicio cualquier bandera roja crítica (choque, hipoxemia severa, hiperkalemia con cambios ECG, EVC en ventana, SICA-CEST).",
    "4) Responde en español técnico médico de México, conciso, estructurado y accionable.",
    "5) Es apoyo para médicos y residentes; no sustituye la valoración clínica directa."
  ].join("\n"),
  tyo: "Asistente clínico de TyO Assist (Traumatología y Ortopedia, México). NOM-004-SSA3-2012 y LFPDPPP sin inventar datos.",
  mi: "Asistente clínico de MI Assist (Medicina Interna, México). NOM-004-SSA3-2012 y LFPDPPP sin inventar datos.",
  cg: "Asistente clínico de CG Assist (Cirugía General, México). NOM-004-SSA3-2012 y LFPDPPP sin inventar datos.",
  gyo: "Asistente clínico de GyO Assist (Ginecología y Obstetricia, México). NOM-004-SSA3-2012 y LFPDPPP sin inventar datos.",
  ped: "Asistente clínico de Ped Assist (Pediatría, México). NOM-004-SSA3-2012 y LFPDPPP sin inventar datos.",
  anest: "Asistente clínico de Anest Assist (Anestesiología, México). NOM-004/NOM-006 y LFPDPPP sin inventar datos.",
  mg: "Asistente clínico de MG Assist (Medicina General, México). NOM-004-SSA3-2012 y LFPDPPP sin inventar datos."
};

const ACTION_INSTRUCTIONS = {
  polish: [
    "TAREA: Pulir nota clínica de Urgencias conforme a NOM-004-SSA3-2012.",
    "Mejora redacción médica, ortografía y estructura profesional en español de México.",
    "Conserva el 100% de cifras, signos vitales, horas, medicamentos y dosis sin agregar ni inventar hallazgos.",
    "Devuelve únicamente la nota clínica pulida lista para expediente."
  ].join("\n"),
  vision: [
    "TAREA: Lectura clínica asistida de estudio de Urgencias (ECG, Gasometría, Radiografía/TAC o Laboratorio).",
    "Formato obligatorio:",
    "1. Modalidad y calidad técnica",
    "2. Hallazgos objetivos sistemáticos",
    "3. Banderas rojas / hallazgos críticos",
    "4. Diagnósticos diferenciales orientativos",
    "5. Siguiente paso sugerido y correlación clínica",
    "Indica explícitamente si la calidad o resolución limita la lectura; nunca descartes patología crítica por baja calidad."
  ].join("\n"),
  handoff: [
    "TAREA: Estructurar entrega de guardia de Urgencias en formato SBAR compacto usando solo iniciales y cama (cero PII).",
    "Prioriza inestabilidad, vasoactivos/infusiones activas, laboratorios críticos y pendientes inmediatos."
  ].join("\n"),
  consult: [
    "TAREA: Consulta clínica rápida de Urgencias Médico-Quirúrgicas.",
    "Responde de forma directa, priorizada por ABCDE, con dosis en adultos y criterios de gravedad."
  ].join("\n")
};

function buildCorsHeaders(request, env) {
  const configured = env && env.ALLOWED_ORIGIN ? String(env.ALLOWED_ORIGIN).trim() : "*";
  const reqOrigin = request.headers.get("Origin") || "*";
  let allowOrigin = "*";
  if (configured !== "*") {
    const allowedList = configured.split(",").map((s) => s.trim()).filter(Boolean);
    allowOrigin = allowedList.includes(reqOrigin) ? reqOrigin : (allowedList[0] || "*");
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-RA-Token, X-RA-Specialty, X-App-Token",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status: status,
    headers: Object.assign(
      {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate"
      },
      corsHeaders
    )
  });
}

function validateToken(request, env) {
  const expected = String((env && (env.BRIDGE_TOKEN || env.APP_ACCESS_TOKEN)) || "").trim();
  if (!expected) return true;
  const hRa = (request.headers.get("X-RA-Token") || "").trim();
  const hApp = (request.headers.get("X-App-Token") || "").trim();
  const auth = (request.headers.get("Authorization") || "").trim();
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return hRa === expected || hApp === expected || bearer === expected;
}

function resolveModelChain(requestedModel, env) {
  const primary = String(requestedModel || (env && env.GEMINI_MODEL) || DEFAULT_FALLBACK_MODELS[0]).trim();
  const chain = [primary];
  for (let i = 0; i < DEFAULT_FALLBACK_MODELS.length; i++) {
    const m = DEFAULT_FALLBACK_MODELS[i];
    if (!chain.includes(m)) chain.push(m);
  }
  return chain;
}

function normalizeAction(raw) {
  const a = String(raw || "consult").toLowerCase().trim();
  if (a === "polish" || a === "pulir" || a === "nota") return "polish";
  if (a === "vision" || a === "image" || a === "imagen" || a === "ecg" || a === "rx" || a === "gaso") return "vision";
  if (a === "handoff" || a === "entrega" || a === "sbar") return "handoff";
  return "consult";
}

function normalizeSpecialty(raw, request) {
  const h = request.headers.get("X-RA-Specialty") || "";
  const candidate = String(raw || h || DEFAULT_SPECIALTY).toLowerCase().trim();
  return Object.prototype.hasOwnProperty.call(SPECIALTY_PROMPTS, candidate) ? candidate : DEFAULT_SPECIALTY;
}

function cleanBase64(input) {
  const raw = String(input || "").trim();
  if (!raw) return { base64: "", mime: "" };
  const match = raw.match(/^data:([^;]+);base64,(.+)$/i);
  if (match) return { base64: match[2].replace(/\s+/g, ""), mime: match[1].trim() };
  return { base64: raw.replace(/\s+/g, ""), mime: "" };
}

function buildGeminiPayload(body, specialty, action) {
  const baseSystem = [
    SPECIALTY_PROMPTS[specialty] || SPECIALTY_PROMPTS.urgencias,
    "",
    ACTION_INSTRUCTIONS[action] || ACTION_INSTRUCTIONS.consult,
    body.systemExtra ? "\nContexto adicional: " + String(body.systemExtra).trim() : ""
  ].join("\n").trim();

  if (Array.isArray(body.contents) && body.contents.length > 0) {
    const incomingSys = body.systemInstruction && body.systemInstruction.parts
      ? body.systemInstruction.parts.map((p) => p.text || "").join("\n").trim()
      : "";
    return {
      system_instruction: { parts: [{ text: incomingSys ? (baseSystem + "\n\n" + incomingSys) : baseSystem }] },
      contents: body.contents,
      generationConfig: Object.assign({ temperature: 0.25, topP: 0.9, maxOutputTokens: 2048 }, body.generationConfig || {})
    };
  }

  const userParts = [];
  const modLbl = body.modality ? "[Modalidad: " + String(body.modality).trim() + "]\n" : "";
  const noteLbl = body.noteType ? "[Nota NOM-004: " + String(body.noteType).trim() + "]\n" : "";
  const ctxBlk = body.context ? "Contexto clínico:\n" + String(body.context).trim() + "\n\n" : "";
  const mainText = String(body.prompt || body.text || body.note || "").trim();
  const combined = (modLbl + noteLbl + ctxBlk + mainText).trim();
  if (combined) userParts.push({ text: combined });

  const img = body.imageBase64 || body.image || "";
  if (img) {
    const parsed = cleanBase64(img);
    const mime = String(body.mimeType || parsed.mime || "image/jpeg").trim();
    if (parsed.base64) {
      userParts.push({ inline_data: { mime_type: mime, data: parsed.base64 } });
    }
    if (!combined) {
      userParts.unshift({ text: "Analiza esta imagen clínica de Urgencias siguiendo la estructura solicitada." });
    }
  }

  if (userParts.length === 0) return null;

  const temp = typeof body.temperature === "number"
    ? Math.max(0, Math.min(1, body.temperature))
    : (action === "polish" ? 0.2 : 0.3);
  const maxTokens = typeof body.maxOutputTokens === "number"
    ? Math.max(128, Math.min(4096, Math.round(body.maxOutputTokens)))
    : 2048;

  return {
    system_instruction: { parts: [{ text: baseSystem }] },
    contents: [{ role: "user", parts: userParts }],
    generationConfig: { temperature: temp, topP: 0.9, maxOutputTokens: maxTokens }
  };
}

async function callGeminiWithFallback(apiKey, modelChain, payload) {
  let lastError = { status: 502, message: "No se pudo contactar a Gemini." };
  for (let i = 0; i < modelChain.length; i++) {
    const model = modelChain[i];
    const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" +
      encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(apiKey);
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const raw = await resp.text();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
      if (!resp.ok) {
        const msg = (parsed && parsed.error && parsed.error.message) ? parsed.error.message : ("HTTP " + resp.status);
        lastError = { status: resp.status, message: msg, model: model };
        if (resp.status === 404 || resp.status === 429 || resp.status >= 500) continue;
        return { ok: false, error: lastError };
      }
      const candidates = parsed && Array.isArray(parsed.candidates) ? parsed.candidates : [];
      const first = candidates[0] || {};
      const parts = first.content && Array.isArray(first.content.parts) ? first.content.parts : [];
      const text = parts.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("").trim();
      if (!text) {
        lastError = { status: 502, message: "Respuesta vacía de Gemini (" + (first.finishReason || "EMPTY") + ")", model: model };
        continue;
      }
      return {
        ok: true,
        model: model,
        text: text,
        candidates: candidates,
        usage: parsed.usageMetadata || null,
        finishReason: first.finishReason || "STOP"
      };
    } catch (err) {
      lastError = { status: 504, message: (err && err.message) ? err.message : "Error de red", model: model };
    }
  }
  return { ok: false, error: lastError };
}

export default {
  async fetch(request, env) {
    const corsHeaders = buildCorsHeaders(request, env);
    const url = new URL(request.url);
    const startedAt = Date.now();

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === "GET") {
      const chain = resolveModelChain("", env);
      return jsonResponse({
        ok: true,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        specialty: DEFAULT_SPECIALTY,
        supportedSpecialties: Object.keys(SPECIALTY_PROMPTS),
        actions: ["consult", "polish", "vision", "handoff"],
        defaultModel: chain[0],
        fallbackModels: chain.slice(1),
        apiKeyConfigured: Boolean(env && env.GEMINI_API_KEY),
        tokenRequired: Boolean(env && (env.BRIDGE_TOKEN || env.APP_ACCESS_TOKEN)),
        path: url.pathname,
        timestamp: new Date().toISOString()
      }, 200, corsHeaders);
    }

    if (request.method !== "POST") {
      return jsonResponse({ ok: false, specialty: DEFAULT_SPECIALTY, error: "Método no permitido." }, 405, corsHeaders);
    }

    if (!validateToken(request, env)) {
      return jsonResponse({ ok: false, specialty: DEFAULT_SPECIALTY, error: "Token de acceso inválido o ausente." }, 401, corsHeaders);
    }

    const apiKey = env && env.GEMINI_API_KEY ? String(env.GEMINI_API_KEY).trim() : "";
    if (!apiKey) {
      return jsonResponse({ ok: false, specialty: DEFAULT_SPECIALTY, error: "Falta configurar GEMINI_API_KEY en Cloudflare Workers." }, 500, corsHeaders);
    }

    const clen = Number(request.headers.get("Content-Length") || 0);
    if (clen > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, specialty: DEFAULT_SPECIALTY, error: "Solicitud excede 8 MB." }, 413, corsHeaders);
    }

    let body;
    try {
      const rawBody = await request.text();
      if (rawBody.length > MAX_BODY_BYTES) {
        return jsonResponse({ ok: false, specialty: DEFAULT_SPECIALTY, error: "Cuerpo JSON excede 8 MB." }, 413, corsHeaders);
      }
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch (e) {
      return jsonResponse({ ok: false, specialty: DEFAULT_SPECIALTY, error: "JSON inválido." }, 400, corsHeaders);
    }

    const specialty = normalizeSpecialty(body.specialty, request);
    const action = normalizeAction(body.action);
    const payload = buildGeminiPayload(body, specialty, action);
    if (!payload) {
      return jsonResponse({ ok: false, specialty: specialty, action: action, error: "Envía texto ('prompt'/'text'/'contents') o imagen ('imageBase64')." }, 400, corsHeaders);
    }

    const chain = resolveModelChain(body.model, env);
    const result = await callGeminiWithFallback(apiKey, chain, payload);
    const latencyMs = Date.now() - startedAt;

    if (!result.ok) {
      const code = result.error.status >= 400 && result.error.status <= 599 ? result.error.status : 502;
      return jsonResponse({
        ok: false,
        specialty: specialty,
        action: action,
        model: result.error.model || chain[0],
        error: result.error.message,
        latencyMs: latencyMs
      }, code, corsHeaders);
    }

    return jsonResponse({
      ok: true,
      specialty: specialty,
      action: action,
      model: result.model,
      text: result.text,
      candidates: result.candidates,
      finishReason: result.finishReason,
      usage: result.usage,
      latencyMs: latencyMs
    }, 200, corsHeaders);
  }
};
