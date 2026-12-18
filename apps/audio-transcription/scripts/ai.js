// AI providers for the studio: Google Gemini (listening, speakers, review, translation)
// and Groq Whisper large-v3 (independent speech recognition used as a cross-check).
// Uses the user's own keys from Settings if given, otherwise the server-side keys
// through /api/gemini and /api/groq (signed-in, approved users only).
(function () {
  'use strict';

  const OWN_GEMINI = 'studio_gemini_key';
  const OWN_GROQ = 'studio_groq_key';

  // Best first. Models that are missing or have no quota on this key are skipped for the session.
  // Pro models have no free quota (skipped after one call) but are used if billing is enabled.
  const AUDIO_MODELS = ['gemini-3.1-pro-preview', 'gemini-pro-latest', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-flash-latest'];
  const TEXT_MODELS = ['gemini-3.7-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest'];
  // Google's dedicated speech-to-text model: plain text only, fast, covers Odia (Whisper does not).
  const DRAFT_MODELS = ['gemini-3.5-transcribe'];
  const GROQ_TEXT_MODELS = ['openai/gpt-oss-120b'];
  const unavailableModels = new Set();

  const ownKey = (name) => {
    try { return (localStorage.getItem(name) || '').trim(); } catch (e) { return ''; }
  };

  function status() {
    const s = (window.ManoAuth && ManoAuth.getServerSession && ManoAuth.getServerSession()) || null;
    const p = (s && s.providers) || {};
    return {
      gemini: !!ownKey(OWN_GEMINI) || !!p.gemini || !!(s && s.ai),
      groq: !!ownKey(OWN_GROQ) || !!p.groq,
      ownGemini: !!ownKey(OWN_GEMINI),
      ownGroq: !!ownKey(OWN_GROQ),
      signedIn: !!(s && s.signedIn),
    };
  }

  // ---------- small concurrency limiter ----------
  function limiter(max) {
    let active = 0;
    const queue = [];
    const next = () => {
      if (active >= max || !queue.length) return;
      active++;
      const { fn, resolve, reject } = queue.shift();
      fn().then(resolve, reject).finally(() => { active--; next(); });
    };
    return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
  }
  const geminiSlot = limiter(4);
  const groqSlot = limiter(3);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  class AIError extends Error {
    constructor(message, status, retryAfterMs) {
      super(message);
      this.status = status;
      this.retryAfterMs = retryAfterMs || 0;
    }
  }

  async function readError(res) {
    let msg = `HTTP ${res.status}`;
    let retryMs = 0;
    try {
      const j = await res.json();
      const e = j.error || j;
      msg = e.message || msg;
      const details = Array.isArray(e.details) ? e.details : [];
      const retry = details.find((d) => d.retryDelay);
      if (retry) retryMs = parseFloat(retry.retryDelay) * 1000 || 0;
    } catch (e) {}
    const ra = Number(res.headers.get('retry-after'));
    if (ra) retryMs = Math.max(retryMs, ra * 1000);
    return new AIError(msg, res.status, retryMs);
  }

  // ---------- Gemini ----------
  async function geminiRequest(model, body, signal, timeoutMs) {
    const key = ownKey(OWN_GEMINI);
    const path = `v1beta/models/${model}:generateContent`;
    const url = key
      ? `https://generativelanguage.googleapis.com/${path}?key=${encodeURIComponent(key)}`
      : `/api/gemini/${path}`;
    // Free-tier calls sometimes hang for many minutes: give up after timeoutMs and try another model.
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    const onAbort = () => ctrl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let res, data;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: key ? 'omit' : 'same-origin',
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) throw await readError(res);
      data = await res.json();
    } catch (e) {
      if (timedOut) throw new AIError(`${model} took too long`, 504);
      throw e;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    const cand = data.candidates && data.candidates[0];
    const text = ((cand && cand.content && cand.content.parts) || []).map((p) => p.text || '').join('');
    if (!text.trim()) {
      const reason = (cand && cand.finishReason) || (data.promptFeedback && data.promptFeedback.blockReason) || 'empty response';
      throw new AIError(`Gemini returned no text (${reason})`, 502);
    }
    return { text, model, finishReason: cand && cand.finishReason };
  }

  function generationConfig(model, opts) {
    const cfg = { maxOutputTokens: opts.maxOutputTokens || 32768 };
    if (opts.json) cfg.responseMimeType = 'application/json';
    if (opts.schema) cfg.responseSchema = opts.schema;
    // Gemini 3 is tuned for its default temperature; lowering it can cause repetition loops.
    if (!/^gemini-3/.test(model)) cfg.temperature = opts.temperature != null ? opts.temperature : 0.2;
    // Less "thinking" keeps free-tier calls fast; listening and checking don't need long reasoning.
    if (/^gemini-3(\.\d+)?-flash/.test(model) && opts.thinking !== false) cfg.thinkingConfig = { thinkingLevel: 'low' };
    return cfg;
  }

  // Models that were busy or slow recently are tried last for a few minutes.
  const busyUntil = new Map();
  const markBusy = (model) => busyUntil.set(model, Date.now() + 5 * 60000);
  function orderModels(list) {
    const now = Date.now();
    const usable = list.filter((m) => !unavailableModels.has(m));
    return usable.filter((m) => !(busyUntil.get(m) > now)).concat(usable.filter((m) => busyUntil.get(m) > now));
  }

  // One model: retries short rate limits, gives up quickly when it is overloaded or slow.
  async function tryModel(model, body, signal, timeoutMs, onStatus) {
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await geminiSlot(() => geminiRequest(model, body, signal, timeoutMs));
      } catch (e) {
        lastErr = e;
        if (signal.aborted) throw e;
        const msg = String(e.message || '').toLowerCase();
        if (e.status === 401 || (e.status === 403 && /sign in|not allowed/.test(msg))) { e.fatal = true; throw e; }
        if (e.status === 504) { markBusy(model); throw e; }
        if (e.status === 404 || /not found|not supported|is not available|no longer available/.test(msg) || /limit: 0\b/.test(msg)) {
          unavailableModels.add(model);
          throw e;
        }
        if (e.status === 429 || e.status === 503 || e.status === 500 || e.status === 502 || e.name === 'TypeError') {
          if (/per day|perday|daily/.test(msg)) { unavailableModels.add(model); throw e; }
          if (e.status === 503 && attempt >= 1) { markBusy(model); throw e; }
          const wait = Math.min(60000, e.retryAfterMs || 2000 * Math.pow(2, attempt));
          onStatus && onStatus(`Waiting ${Math.round(wait / 1000)}s for ${model}`);
          await sleep(wait);
          if (signal.aborted) throw e;
          continue;
        }
        throw e; // other errors: next model
      }
    }
    throw lastErr;
  }

  // Asks the best available model; if it has not answered within a minute, also asks the next
  // one and keeps whichever answers first (free-tier response times swing from seconds to minutes).
  function gemini({ prompt, audio, models, json, schema, maxOutputTokens, onStatus, signal }) {
    const list = orderModels(models || TEXT_MODELS);
    if (!list.length) return Promise.reject(new AIError('No Gemini model is available for this key right now.', 503));
    const parts = [{ text: prompt }];
    if (audio) parts.push({ inline_data: { mime_type: audio.mimeType, data: audio.base64 } });
    const bodyFor = (model) => ({
      contents: [{ role: 'user', parts }],
      generationConfig: generationConfig(model, { json, schema, maxOutputTokens }),
      safetySettings: ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT'].map((c) => ({
        category: 'HARM_CATEGORY_' + c, threshold: 'BLOCK_NONE',
      })),
    });
    const timeoutMs = audio ? 240000 : 120000;
    const hedgeMs = audio ? 60000 : 40000;
    const MAX_LANES = 3;

    return new Promise((resolve, reject) => {
      const lanes = new Set();
      let next = 0, done = false, lastErr = null;
      const stopAll = () => { lanes.forEach((c) => c.abort()); lanes.clear(); if (signal) signal.removeEventListener('abort', onCancel); };
      const finish = (fn, v) => { if (done) return; done = true; stopAll(); fn(v); };
      const onCancel = () => finish(reject, new DOMException('Cancelled', 'AbortError'));
      if (signal) { if (signal.aborted) return onCancel(); signal.addEventListener('abort', onCancel); }

      function launch() {
        if (done) return;
        if (next >= list.length) {
          if (!lanes.size) finish(reject, lastErr || new AIError('Gemini request failed', 500));
          return;
        }
        if (lanes.size >= MAX_LANES) return;
        const model = list[next++];
        const ctrl = new AbortController();
        lanes.add(ctrl);
        const hedge = setTimeout(() => {
          if (!done && next < list.length) { onStatus && onStatus(`${model} is slow, also asking ${list[next]}`); launch(); }
        }, hedgeMs);
        tryModel(model, bodyFor(model), ctrl.signal, timeoutMs, onStatus).then(
          (r) => { clearTimeout(hedge); finish(resolve, r); },
          (e) => {
            clearTimeout(hedge);
            lanes.delete(ctrl);
            if (done) return;
            lastErr = e;
            if (e.fatal) return finish(reject, e);
            launch();
          }
        );
      }
      launch();
    });
  }

  // Independent plain-text draft from Google's transcription model (second engine next to Whisper).
  async function googleDraft({ audio, languageName, hints, onStatus, signal }) {
    const prompt = `Transcribe this audio verbatim in the original language and script${languageName ? ` (${languageName})` : ''}. Do not translate.${hints ? ` Context: ${hints.slice(0, 500)}` : ''}`;
    const r = await gemini({ prompt, audio, models: DRAFT_MODELS, onStatus, signal });
    return { text: r.text, engine: 'Google transcribe', reliability: 0.75 };
  }

  // ---------- Groq ----------
  async function groqFetch(path, init) {
    const key = ownKey(OWN_GROQ);
    const url = key ? `https://api.groq.com/${path}` : `/api/groq/${path}`;
    const headers = Object.assign({}, init.headers || {});
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetch(url, Object.assign({}, init, { headers, credentials: key ? 'omit' : 'same-origin' }));
    if (!res.ok) throw await readError(res);
    return res;
  }

  async function withRetry(fn, onStatus, tries = 4) {
    let lastErr;
    for (let attempt = 0; attempt < tries; attempt++) {
      try { return await fn(); } catch (e) {
        lastErr = e;
        if (!(e.status === 429 || e.status >= 500 || e.name === 'TypeError')) throw e;
        const wait = Math.min(60000, e.retryAfterMs || 2000 * Math.pow(2, attempt));
        onStatus && onStatus(`Whisper busy, waiting ${Math.round(wait / 1000)}s`);
        await sleep(wait);
      }
    }
    throw lastErr;
  }

  // Whisper large-v3: returns { text, language, segments:[{start,end,text,avg_logprob,no_speech_prob}] }
  async function whisper({ blob, filename, language, prompt, onStatus }) {
    return withRetry(() => groqSlot(async () => {
      const form = new FormData();
      form.append('file', blob, filename || 'audio.mp3');
      form.append('model', 'whisper-large-v3');
      form.append('response_format', 'verbose_json');
      form.append('temperature', '0');
      if (language) form.append('language', language);
      if (prompt) form.append('prompt', prompt.slice(0, 600));
      const res = await groqFetch('openai/v1/audio/transcriptions', { method: 'POST', body: form });
      return res.json();
    }), onStatus);
  }

  async function groqChat({ prompt, json, onStatus }) {
    let lastErr;
    for (const model of GROQ_TEXT_MODELS) {
      try {
        return await withRetry(() => groqSlot(async () => {
          const res = await groqFetch('openai/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model,
              temperature: 0.2,
              messages: [{ role: 'user', content: prompt }],
              ...(json ? { response_format: { type: 'json_object' } } : {}),
            }),
          });
          const data = await res.json();
          return { text: (data.choices && data.choices[0] && data.choices[0].message.content) || '', model };
        }), onStatus, 3);
      } catch (e) { lastErr = e; }
    }
    throw lastErr;
  }

  // ---------- JSON helpers ----------
  function parseJson(text) {
    if (!text) return null;
    let t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try { return JSON.parse(t); } catch (e) {}
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {}
    }
    return null;
  }

  // Text task with Gemini, falling back to Groq's LLM if Gemini is unavailable.
  async function textTask({ prompt, json, schema, onStatus }) {
    const st = status();
    if (st.gemini) {
      try {
        const r = await gemini({ prompt, json, schema, models: TEXT_MODELS, onStatus });
        return json ? Object.assign(r, { data: parseJson(r.text) }) : r;
      } catch (e) {
        if (!st.groq || e.status === 401) throw e;
      }
    }
    if (st.groq) {
      const r = await groqChat({ prompt, json, onStatus });
      return json ? Object.assign(r, { data: parseJson(r.text) }) : r;
    }
    throw new AIError('No AI service is available. Sign in, or add your own key in Settings.', 401);
  }

  window.StudioAI = {
    AUDIO_MODELS, TEXT_MODELS, OWN_GEMINI, OWN_GROQ,
    status, gemini, whisper, googleDraft, groqChat, textTask, parseJson, AIError,
    resetModelAvailability: () => unavailableModels.clear(),
  };
})();
