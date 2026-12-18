// The transcription pipeline. For every ~5-minute part of a recording:
//   1. Whisper large-v3 (Groq) makes an independent draft.
//   2. Gemini listens to the audio, with the draft and the speakers found so far, and writes a
//      speaker-labelled transcript in the original language and script.
//   3. Automatic checks + an AI reviewer score the part. Weak parts are redone (stricter
//      instructions, another model, then shorter pieces); the best attempt is kept.
//   4. The reviewer also translates every line into plain English (skipped for English audio).
// Finally the speakers are resolved across the whole recording (names, roles) and a title and
// summary are written.
(function () {
  'use strict';

  const A = window.StudioAudio;
  const AI = window.StudioAI;
  const Q = window.StudioQuality;

  // 3-minute parts: quick enough for free-tier response times, long enough to keep context.
  const PART_SECONDS = 180;
  const PASS_SCORE = 75;

  // Whisper's language codes for the languages offered in the studio (Odia is not supported by Whisper).
  const LANGUAGES = [
    { code: 'auto', name: 'Detect automatically' },
    { code: 'hi', name: 'Hindi', whisper: 'hi' },
    { code: 'bn', name: 'Bengali', whisper: 'bn' },
    { code: 'or', name: 'Odia', whisper: null },
    { code: 'te', name: 'Telugu', whisper: 'te' },
    { code: 'ta', name: 'Tamil', whisper: 'ta' },
    { code: 'mr', name: 'Marathi', whisper: 'mr' },
    { code: 'gu', name: 'Gujarati', whisper: 'gu' },
    { code: 'pa', name: 'Punjabi', whisper: 'pa' },
    { code: 'kn', name: 'Kannada', whisper: 'kn' },
    { code: 'ml', name: 'Malayalam', whisper: 'ml' },
    { code: 'as', name: 'Assamese', whisper: 'as' },
    { code: 'ur', name: 'Urdu', whisper: 'ur' },
    { code: 'bho', name: 'Bhojpuri / Maithili / Bihari', whisper: 'hi' },
    { code: 'ne', name: 'Nepali', whisper: 'ne' },
    { code: 'en', name: 'English', whisper: 'en' },
  ];
  const WHISPER_CODES = new Set(LANGUAGES.map((l) => l.whisper).filter(Boolean));

  const TRANSCRIPT_SCHEMA = {
    type: 'OBJECT',
    properties: {
      language: { type: 'STRING' },
      language_code: { type: 'STRING' },
      speakers: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING' },
            name: { type: 'STRING' },
            role: { type: 'STRING', enum: ['Interviewer', 'Interviewee', 'Other'] },
            voice: { type: 'STRING' },
            name_evidence: { type: 'STRING' },
          },
          required: ['id', 'name', 'role'],
        },
      },
      turns: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            start: { type: 'NUMBER' },
            speaker: { type: 'STRING' },
            text: { type: 'STRING' },
          },
          required: ['start', 'speaker', 'text'],
        },
      },
      audio_notes: { type: 'STRING' },
    },
    required: ['language', 'language_code', 'speakers', 'turns'],
  };

  const REVIEW_SCHEMA = {
    type: 'OBJECT',
    properties: {
      quality_score: { type: 'NUMBER' },
      problems: { type: 'ARRAY', items: { type: 'STRING' } },
      translations: { type: 'ARRAY', items: { type: 'STRING' } },
    },
    required: ['quality_score', 'problems'],
  };

  const FINAL_SCHEMA = {
    type: 'OBJECT',
    properties: {
      speakers: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING' },
            name: { type: 'STRING' },
            role: { type: 'STRING', enum: ['Interviewer', 'Interviewee', 'Other'] },
            same_as: { type: 'STRING' },
          },
          required: ['id', 'name', 'role'],
        },
      },
      title: { type: 'STRING' },
      summary: { type: 'STRING' },
      topics: { type: 'ARRAY', items: { type: 'STRING' } },
    },
    required: ['speakers', 'title', 'summary'],
  };

  const fmt = (sec) => {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  };

  function speakerList(speakers) {
    if (!speakers.length) return 'None yet. This is the start of the recording.';
    return speakers.map((s) => `- ${s.id}: ${s.name || '(name not known yet)'}, ${s.role}${s.voice ? ', voice: ' + s.voice : ''}`).join('\n');
  }

  function transcriptionPrompt(ctx, part, totalParts, whisperText, attempt, problems) {
    const lang = ctx.language && ctx.language.code !== 'auto'
      ? `The main spoken language is ${ctx.language.name}.`
      : 'Detect the spoken language yourself.';
    const strict = attempt > 1
      ? `\nThis is a careful second pass. A previous attempt had these problems: ${problems.join('; ') || 'low accuracy'}.
Listen slowly to every second. Make sure nothing is skipped, nothing is repeated, and every word is in the correct script.\n`
      : '';
    return `You are an expert transcriptionist for field interviews recorded in India (artisans, craftspeople, communities).
Transcribe part ${part.index + 1} of ${totalParts} of a recording (${fmt(part.start)} to ${fmt(part.end)} of the full recording).
${lang}
${strict}
WHAT TO WRITE
- Transcribe exactly what is said, in the ORIGINAL language. Do NOT translate in this step.
- Use the correct native script: Hindi/Marathi/Bhojpuri/Maithili/Nepali in Devanagari, Bengali/Assamese in Bengali script, Odia in Odia script, Telugu, Tamil, Kannada, Malayalam, Gujarati, Punjabi (Gurmukhi) and Urdu in their own scripts, English in English.
- Code-mixing is normal: write English words that were actually spoken in English letters, and the rest in the native script. Never rewrite native speech in English.
- Clean verbatim: keep every meaningful word, including repetitions that matter. Leave out only filler sounds (um, uh, hmm) and stutters.
- Never invent, guess, or complete sentences. If a word cannot be understood, write [unclear]. If a stretch cannot be heard, write [inaudible].
- Mark only important non-speech sounds in square brackets, e.g. [laughter], [machine noise]. Ignore silence.
- Do not repeat lines. If the audio ends mid-sentence, stop there.

SPEAKERS
- Separate the conversation into turns, one per change of speaker. Give each turn a start time in seconds from the start of THIS part.
- Speakers already identified earlier in this recording:
${speakerList(ctx.speakers)}
- Reuse these ids for the same people. Use a new id (S1, S2, S3, ...) only for a genuinely new voice.
- role: "Interviewer" for the person asking questions or guiding, "Interviewee" for the person being interviewed (for example the artisan), "Other" for anyone else.
- name: the person's real name ONLY if it is said in the audio (self-introduction, being addressed by name) or given below. Otherwise keep the known name, or "" if unknown. Put the words that reveal the name in name_evidence.
- voice: a few words to recognise the voice later (e.g. "older man, soft voice").
${ctx.hints ? `\nBACKGROUND FROM THE USER (names, place, craft, terms):\n${ctx.hints}\n` : ''}${ctx.group ? `\nThe recording is filed under: "${ctx.group}" (often the interviewee's name).\n` : ''}${ctx.previousTurns ? `\nLAST LINES OF THE PREVIOUS PART (for continuity, do not repeat them):\n${ctx.previousTurns}\n` : ''}${whisperText ? `\nAUTOMATIC DRAFT FROM ANOTHER SPEECH ENGINE (may contain mistakes, wrong script or missing parts; trust the audio, but use it to catch words you might miss):\n"""\n${whisperText.slice(0, 8000)}\n"""\n` : ''}
Return JSON only.`;
  }

  function reviewPrompt(result, speakers, whisperText, part, needTranslation) {
    const names = Object.fromEntries(speakers.map((s) => [s.id, s.name || s.role]));
    const lines = result.turns.map((t, i) => `${i + 1}. [${names[t.speaker] || t.speaker}] ${t.text}`).join('\n');
    return `You are reviewing a machine transcript of a ${fmt(part.end - part.start)} audio clip (about ${Math.round(part.speechSeconds)} seconds of speech). Language: ${result.language}.

TASK 1 - QUALITY. Give quality_score from 0 to 10 for how complete and accurate the transcript looks:
10 = complete, natural, correct script, sensible conversation. Lower the score for: missing speech (too few words for the speech time), sentences that make no sense in context, repeated or looping lines, words in the wrong script, text in an unexpected language, obviously wrong speaker changes.
List concrete problems (short phrases). Use [] if there are none.
${whisperText ? `An independent speech engine heard this (it can be wrong too):\n"""\n${whisperText.slice(0, 6000)}\n"""\n` : ''}
${needTranslation ? `TASK 2 - TRANSLATION. Translate every numbered line into English. Return exactly ${result.turns.length} items in "translations", in the same order, one per line.
- Faithful and complete: do not summarise, shorten or add anything.
- Plain, natural, everyday English that anyone can understand. No jargon, no flowery or academic words.
- Keep people's and places' names. For a craft, tool or cultural word with no simple English equivalent, keep the original word in English letters and add a short plain explanation in brackets the first time it appears.
- Keep [unclear], [inaudible] and sound tags as they are. Lines already in English stay as they are (fix only obvious spelling).` : 'The transcript is in English: do not translate; return "translations": [].'}

TRANSCRIPT:
${lines}

Return JSON only.`;
  }

  function finalPrompt(session) {
    const bySpeaker = {};
    for (const t of session.turns) {
      (bySpeaker[t.speaker] = bySpeaker[t.speaker] || []).push(t.english || t.text);
    }
    const speakerInfo = session.speakers.map((s) => {
      const sample = (bySpeaker[s.id] || []).slice(0, 6).map((x) => '   "' + x.slice(0, 160) + '"').join('\n');
      return `- ${s.id}: name "${s.name || ''}", role ${s.role}, ${(bySpeaker[s.id] || []).length} lines${s.evidence ? ', name evidence: ' + s.evidence : ''}\n${sample}`;
    }).join('\n');
    const transcript = session.turns.map((t) => `[${t.speaker}] ${(t.english || t.text).slice(0, 300)}`).join('\n').slice(0, 60000);
    return `This is an interview transcript (English version shown). Finalise who the speakers are.

SPEAKERS DETECTED:
${speakerInfo}
${session.hints ? `\nBACKGROUND FROM THE USER:\n${session.hints}\n` : ''}${session.group ? `Filed under: "${session.group}" (often the interviewee's name).\n` : ''}
For each speaker id return:
- name: their real name if it is said anywhere in the transcript or given in the background; otherwise a clear label such as "Interviewer" or "Interviewee". Never invent names.
- role: Interviewer, Interviewee or Other.
- same_as: if this id is clearly the same person as another id (for example the same interviewer detected twice), the other id; otherwise "".
Also write a short descriptive title (max 10 words), a plain-English summary of 3 to 5 sentences, and up to 6 topics.

TRANSCRIPT:
${transcript}

Return JSON only.`;
  }

  function cleanTurns(raw, part) {
    const out = [];
    for (const t of (raw || [])) {
      const text = String(t.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.text === text) continue; // drop exact duplicate lines
      let start = Number(t.start);
      if (!isFinite(start) || start < 0) start = prev ? prev.relStart : 0;
      if (prev && start < prev.relStart) start = prev.relStart; // keep times in order
      out.push({ relStart: start, start: 0, speaker: String(t.speaker || '').trim() || 'S?', text });
    }
    // The model's clock can drift past the real length of the clip: if so, stretch all times to fit.
    const dur = part.end - part.start;
    const maxRel = out.length ? out[out.length - 1].relStart : 0;
    const scale = maxRel > dur * 0.98 ? (dur * 0.96) / maxRel : 1;
    out.forEach((t) => { t.relStart = Math.min(t.relStart * scale, dur); t.start = part.start + t.relStart; });
    return out;
  }

  async function transcribePart(ctx, part, totalParts, audioData, whisperText, attempt, problems, models) {
    const prompt = transcriptionPrompt(ctx, part, totalParts, whisperText, attempt, problems);
    const r = await AI.gemini({
      prompt,
      audio: audioData,
      models,
      json: true,
      schema: TRANSCRIPT_SCHEMA,
      onStatus: ctx.onStatus,
      signal: ctx.signal,
    });
    const data = AI.parseJson(r.text);
    if (!data || !Array.isArray(data.turns)) throw new Error('The AI returned an unreadable transcript');
    return {
      model: r.model,
      language: data.language || (ctx.language && ctx.language.name) || '',
      languageCode: (data.language_code || '').toLowerCase(),
      speakers: Array.isArray(data.speakers) ? data.speakers : [],
      turns: cleanTurns(data.turns, part),
      notes: data.audio_notes || '',
    };
  }

  function isEnglish(result) {
    return /^en/.test(result.languageCode) || /english/i.test(result.language || '');
  }

  async function review(ctx, part, result, whisperText) {
    const needTranslation = !isEnglish(result);
    try {
      const r = await AI.textTask({
        prompt: reviewPrompt(result, ctx.speakers.concat(result.speakers || []), whisperText, part, needTranslation),
        json: true,
        schema: REVIEW_SCHEMA,
        onStatus: ctx.onStatus,
      });
      const d = r.data || {};
      let translations = Array.isArray(d.translations) ? d.translations : [];
      if (needTranslation && translations.length !== result.turns.length) translations = null; // misaligned
      return { score: Number(d.quality_score), problems: Array.isArray(d.problems) ? d.problems : [], translations, needTranslation };
    } catch (e) {
      ctx.log && ctx.log(`Review failed for part ${part.index + 1}: ${e.message}`);
      return { score: NaN, problems: [], translations: null, needTranslation };
    }
  }

  // Translate only (used when the review's translation was missing or misaligned).
  async function translateTurns(ctx, turns, language) {
    const out = new Array(turns.length).fill('');
    const BATCH = 40;
    for (let i = 0; i < turns.length; i += BATCH) {
      const slice = turns.slice(i, i + BATCH);
      const prompt = `Translate each numbered line from ${language || 'the original language'} into plain, natural, everyday English.
Faithful and complete, no summarising, no jargon. Keep names. Keep [unclear], [inaudible] and sound tags.
For a craft or cultural word with no simple English equivalent keep the original word in English letters with a short explanation in brackets.
Return JSON: {"translations": [exactly ${slice.length} strings, same order]}.

${slice.map((t, k) => `${k + 1}. ${t.text}`).join('\n')}`;
      try {
        const r = await AI.textTask({ prompt, json: true, onStatus: ctx.onStatus });
        const tr = (r.data && r.data.translations) || [];
        slice.forEach((_, k) => { out[i + k] = String(tr[k] || ''); });
      } catch (e) {
        ctx.log && ctx.log('Translation failed for some lines: ' + e.message);
      }
    }
    return out;
  }

  function combine(heuristic, reviewScore) {
    if (!isFinite(reviewScore)) return heuristic.score;
    return Math.round(heuristic.score * 0.5 + Math.max(0, Math.min(10, reviewScore)) * 10 * 0.5);
  }

  // Merge speakers reported by a part into the running list.
  function mergeSpeakers(ctx, reported) {
    for (const s of reported || []) {
      const id = String(s.id || '').trim();
      if (!id) continue;
      const known = ctx.speakers.find((k) => k.id === id);
      const name = String(s.name || '').trim();
      if (known) {
        if (name && !known.name) { known.name = name; known.evidence = s.name_evidence || known.evidence; }
        if (s.voice && !known.voice) known.voice = s.voice;
        if (s.role && known.role === 'Other' && s.role !== 'Other') known.role = s.role;
      } else {
        ctx.speakers.push({ id, name, role: s.role || 'Other', voice: s.voice || '', evidence: s.name_evidence || '' });
      }
    }
  }

  async function processPart(ctx, part, totalParts, whisperResult) {
    const whisperText = whisperResult && whisperResult.text ? whisperResult.text.trim() : '';
    const mp3 = await (part.mp3 || A.encodeMp3(part.samples));
    const audioData = { mimeType: 'audio/mp3', base64: await A.blobToBase64(mp3) };

    const attempts = [];
    let problems = [];
    const plans = [
      { models: AI.AUDIO_MODELS },
      { models: AI.AUDIO_MODELS.slice().reverse().filter((m) => !/lite/.test(m)).reverse() },
      { split: true },
    ];

    for (let a = 0; a < plans.length; a++) {
      const plan = plans[a];
      ctx.onPart && ctx.onPart(part.index, a === 0 ? 'Listening' : `Re-checking (attempt ${a + 1})`);
      let result;
      try {
        if (plan.split && part.end - part.start > 90) {
          result = await transcribeInHalves(ctx, part, totalParts, whisperText, problems);
        } else if (plan.split) {
          break;
        } else {
          // second attempt prefers a different model than the first one used
          let models = plan.models;
          if (a === 1 && attempts[0]) models = models.filter((m) => m !== attempts[0].result.model).concat(attempts[0].result.model);
          result = await transcribePart(ctx, part, totalParts, audioData, whisperText, a + 1, problems, models);
        }
      } catch (e) {
        if (e.status === 401 || e.status === 403) throw e;
        ctx.log && ctx.log(`Part ${part.index + 1}, attempt ${a + 1} failed: ${e.message}`);
        problems = [e.message];
        continue;
      }

      const heuristic = Q.assess(part, result, whisperResult);
      ctx.onPart && ctx.onPart(part.index, 'Reviewing');
      const rev = await review(ctx, part, result, whisperText);
      const score = combine(heuristic, rev.score);
      attempts.push({ result, heuristic, review: rev, score });
      ctx.log && ctx.log(`Part ${part.index + 1} attempt ${a + 1} (${result.model || 'split'}): score ${score}${heuristic.issues.length ? ' - ' + heuristic.issues.join(', ') : ''}`);
      if (score >= PASS_SCORE && heuristic.score >= 60) break;
      problems = heuristic.issues.concat(rev.problems || []).slice(0, 8);
    }

    if (!attempts.length) throw new Error(`Part ${part.index + 1} could not be transcribed: ${problems.join('; ')}`);
    attempts.sort((x, y) => y.score - x.score);
    const best = attempts[0];
    mergeSpeakers(ctx, best.result.speakers);

    let translations = best.review.translations;
    if (best.review.needTranslation && !translations) {
      ctx.onPart && ctx.onPart(part.index, 'Translating');
      translations = await translateTurns(ctx, best.result.turns, best.result.language);
    }
    const turns = best.result.turns.map((t, i) => ({
      start: t.start,
      speaker: t.speaker,
      text: t.text,
      english: best.review.needTranslation ? String((translations && translations[i]) || '') : t.text,
    }));

    return {
      language: best.result.language,
      languageCode: best.result.languageCode,
      english: !best.review.needTranslation,
      turns,
      report: {
        index: part.index,
        start: part.start,
        end: part.end,
        score: best.score,
        attempts: attempts.length,
        model: best.result.model,
        issues: best.score < PASS_SCORE ? Array.from(new Set(best.heuristic.issues.concat(best.review.problems || []))).slice(0, 6) : [],
        metrics: best.heuristic.metrics,
      },
    };
  }

  // Last resort for a weak part: transcribe two shorter halves (the AI is more accurate on short audio).
  async function transcribeInHalves(ctx, part, totalParts, whisperText, problems) {
    const mid = Math.floor(part.samples.length / 2);
    const halves = [
      Object.assign({}, part, { samples: part.samples.subarray(0, mid), end: part.start + mid / A.SAMPLE_RATE, speechSeconds: part.speechSeconds / 2 }),
      Object.assign({}, part, { samples: part.samples.subarray(mid), start: part.start + mid / A.SAMPLE_RATE, speechSeconds: part.speechSeconds / 2 }),
    ];
    const merged = { model: 'split', language: '', languageCode: '', speakers: [], turns: [] };
    for (const h of halves) {
      const mp3 = await A.encodeMp3(h.samples);
      const audioData = { mimeType: 'audio/mp3', base64: await A.blobToBase64(mp3) };
      const r = await transcribePart(ctx, h, totalParts, audioData, '', 2, problems, AI.AUDIO_MODELS);
      merged.language = merged.language || r.language;
      merged.languageCode = merged.languageCode || r.languageCode;
      merged.speakers = merged.speakers.concat(r.speakers);
      merged.turns = merged.turns.concat(r.turns);
      merged.model = r.model + ' (split)';
    }
    return merged;
  }

  async function finalize(ctx, session) {
    try {
      const r = await AI.textTask({ prompt: finalPrompt(session), json: true, schema: FINAL_SCHEMA, onStatus: ctx.onStatus });
      const d = r.data || {};
      const byId = Object.fromEntries(session.speakers.map((s) => [s.id, s]));
      const merges = {};
      for (const s of d.speakers || []) {
        const known = byId[s.id];
        if (!known) continue;
        if (s.same_as && byId[s.same_as] && s.same_as !== s.id) merges[s.id] = s.same_as;
        if (s.name) known.name = s.name;
        if (s.role) known.role = s.role;
      }
      if (Object.keys(merges).length) {
        for (const t of session.turns) if (merges[t.speaker]) t.speaker = merges[t.speaker];
        session.speakers = session.speakers.filter((s) => !merges[s.id]);
      }
      session.title = d.title || session.title;
      session.summary = d.summary || '';
      session.topics = Array.isArray(d.topics) ? d.topics : [];
    } catch (e) {
      ctx.log && ctx.log('Speaker naming / summary step failed: ' + e.message);
    }
    // Labels for anyone still unnamed: "Interviewer", "Interviewee 2", ...
    const counts = {};
    for (const s of session.speakers) {
      if (!s.name) {
        counts[s.role] = (counts[s.role] || 0) + 1;
        s.name = counts[s.role] > 1 ? `${s.role} ${counts[s.role]}` : s.role;
      }
    }
    // Speakers that ended up with no lines are dropped
    const used = new Set(session.turns.map((t) => t.speaker));
    session.speakers = session.speakers.filter((s) => used.has(s.id));
    for (const t of session.turns) {
      if (!session.speakers.find((s) => s.id === t.speaker)) {
        session.speakers.push({ id: t.speaker, name: 'Speaker ' + t.speaker, role: 'Other' });
      }
    }
  }

  /**
   * Transcribe one file.
   * opts: { file, group, languageCode, hints, signal, onStage(text, fraction), onPart(i, text), onParts(parts), log(text) }
   */
  async function run(opts) {
    const st = AI.status();
    if (!st.gemini) throw new AI.AIError('Gemini is not available. Sign in with an approved account, or add your own Gemini key in Settings.', 401);
    AI.resetModelAvailability();

    const language = LANGUAGES.find((l) => l.code === opts.languageCode) || LANGUAGES[0];
    const ctx = {
      language,
      hints: (opts.hints || '').trim(),
      group: opts.group || '',
      speakers: [],
      previousTurns: '',
      signal: opts.signal,
      log: opts.log,
      onPart: opts.onPart,
      onStatus: (t) => opts.onStage && opts.onStage(t),
    };

    opts.onStage && opts.onStage('Preparing audio', 0.02);
    const audio = await A.decodeToMono16k(opts.file, (t) => opts.onStage && opts.onStage(t, 0.04));
    if (audio.duration < 1) throw new Error('The recording is empty.');
    const parts = A.splitAtPauses(audio, opts.partSeconds || PART_SECONDS);
    opts.onParts && opts.onParts(parts.map((p) => ({ index: p.index, start: p.start, end: p.end })));

    // Whisper drafts run ahead in parallel while Gemini works part by part.
    const whisperLang = language.whisper || null;
    const useWhisper = st.groq && (language.code === 'auto' || WHISPER_CODES.has(language.whisper));
    parts.forEach((p) => { p.mp3 = A.encodeMp3(p.samples); });
    // Where Whisper can't help (Odia, no Groq key, Whisper failed), Google's transcription model makes the draft.
    const googleDraft = (p) => p.mp3
      .then(async (blob) => AI.googleDraft({
        audio: { mimeType: 'audio/mp3', base64: await A.blobToBase64(blob) },
        languageName: language.code === 'auto' ? '' : language.name,
        hints: ctx.hints, onStatus: ctx.onStatus, signal: opts.signal,
      }))
      .catch((e) => { ctx.log && ctx.log(`Second-engine draft unavailable for part ${p.index + 1}: ${e.message}`); return null; });
    const whisperJobs = parts.map((p) => {
      if (!useWhisper) return googleDraft(p);
      return p.mp3.then((blob) =>
        AI.whisper({ blob, filename: `part${p.index + 1}.mp3`, language: whisperLang, prompt: ctx.hints, onStatus: ctx.onStatus })
      ).catch((e) => { ctx.log && ctx.log(`Whisper unavailable for part ${p.index + 1} (${e.message}), using Google's transcription model`); return googleDraft(p); });
    });

    const session = {
      id: 'tx_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      title: opts.file.name.replace(/\.[^.]+$/, ''),
      fileName: opts.file.name,
      group: opts.group || '',
      hints: ctx.hints,
      createdAt: new Date().toISOString(),
      duration: audio.duration,
      language: '',
      english: true,
      speakers: ctx.speakers,
      turns: [],
      parts: [],
      summary: '',
      topics: [],
    };

    for (const part of parts) {
      if (opts.signal && opts.signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      opts.onStage && opts.onStage(`Transcribing part ${part.index + 1} of ${parts.length}`, 0.08 + 0.82 * (part.index / parts.length));
      const whisperResult = await whisperJobs[part.index];
      const out = await processPart(ctx, part, parts.length, whisperResult);
      session.language = session.language || out.language;
      session.english = session.english && out.english;
      session.turns.push(...out.turns);
      session.parts.push(out.report);
      opts.onPart && opts.onPart(part.index, 'Done', out.report);
      // detected language helps the following parts
      if (ctx.language.code === 'auto' && out.languageCode) {
        const detected = LANGUAGES.find((l) => l.code === out.languageCode);
        if (detected) ctx.language = Object.assign({}, detected, { name: out.language || detected.name });
      }
      const names = Object.fromEntries(ctx.speakers.map((s) => [s.id, s.name || s.role]));
      ctx.previousTurns = out.turns.slice(-4).map((t) => `${t.speaker} (${names[t.speaker] || ''}): ${t.text}`).join('\n');
      part.samples = null; // free memory
      part.mp3 = null;
    }

    opts.onStage && opts.onStage('Identifying speakers and writing summary', 0.93);
    session.turns.sort((a, b) => a.start - b.start);
    session.turns.forEach((t, i) => { t.end = i + 1 < session.turns.length ? session.turns[i + 1].start : session.duration; });
    await finalize(ctx, session);

    const weights = session.parts.map((p) => p.end - p.start);
    const totalW = weights.reduce((a, b) => a + b, 0) || 1;
    session.quality = Math.round(session.parts.reduce((a, p, i) => a + p.score * weights[i], 0) / totalW);
    opts.onStage && opts.onStage('Finished', 1);
    return session;
  }

  window.StudioPipeline = { run, LANGUAGES, fmt, PASS_SCORE };
})();
