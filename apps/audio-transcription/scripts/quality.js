// Automatic quality checks for a transcribed part. These run on every part, cost nothing,
// and decide (together with the AI reviewer's score) whether a part must be redone.
(function () {
  'use strict';

  const SCRIPTS = {
    Devanagari: /[ऀ-ॿ]/g,
    Bengali: /[ঀ-৿]/g,
    Gurmukhi: /[਀-੿]/g,
    Gujarati: /[઀-૿]/g,
    Odia: /[଀-୿]/g,
    Tamil: /[஀-௿]/g,
    Telugu: /[ఀ-౿]/g,
    Kannada: /[ಀ-೿]/g,
    Malayalam: /[ഀ-ൿ]/g,
    Arabic: /[؀-ۿݐ-ݿ]/g,
    Latin: /[A-Za-z]/g,
    CJK: /[぀-ヿ㐀-鿿가-힯]/g,
    Cyrillic: /[Ѐ-ӿ]/g,
  };

  // Language -> script it should be written in.
  const LANGUAGE_SCRIPT = {
    hindi: 'Devanagari', marathi: 'Devanagari', nepali: 'Devanagari', bhojpuri: 'Devanagari', maithili: 'Devanagari',
    magahi: 'Devanagari', awadhi: 'Devanagari', rajasthani: 'Devanagari', bihari: 'Devanagari', sanskrit: 'Devanagari',
    bengali: 'Bengali', bangla: 'Bengali', assamese: 'Bengali', punjabi: 'Gurmukhi', gujarati: 'Gujarati',
    odia: 'Odia', oriya: 'Odia', tamil: 'Tamil', telugu: 'Telugu', kannada: 'Kannada', malayalam: 'Malayalam',
    urdu: 'Arabic', english: 'Latin',
  };

  function scriptCounts(text) {
    const counts = {};
    for (const [name, re] of Object.entries(SCRIPTS)) counts[name] = (String(text).match(re) || []).length;
    return counts;
  }

  function dominantScript(text) {
    const counts = scriptCounts(text);
    let best = null;
    let n = 0;
    for (const [k, v] of Object.entries(counts)) if (v > n) { n = v; best = k; }
    return best;
  }

  function expectedScript(language) {
    const l = String(language || '').toLowerCase();
    for (const [name, script] of Object.entries(LANGUAGE_SCRIPT)) if (l.includes(name)) return script;
    return null;
  }

  function words(text) {
    return String(text || '').toLowerCase().replace(/[\p{P}\p{S}]+/gu, ' ').split(/\s+/).filter(Boolean);
  }

  // Share of the text taken up by its most repeated 4-word phrase (loops / hallucinations).
  function repetition(text) {
    const w = words(text);
    if (w.length < 24) return 0;
    const counts = new Map();
    for (let i = 0; i + 4 <= w.length; i++) {
      const g = w.slice(i, i + 4).join(' ');
      counts.set(g, (counts.get(g) || 0) + 1);
    }
    let max = 0;
    for (const v of counts.values()) if (v > max) max = v;
    return (max * 4) / w.length;
  }

  // Similarity of two transcripts of the same audio (0..1), on character bigrams.
  function similarity(a, b) {
    const norm = (s) => String(s || '').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '');
    const A = norm(a);
    const B = norm(b);
    if (A.length < 20 || B.length < 20) return null;
    const grams = (s) => {
      const m = new Map();
      for (let i = 0; i < s.length - 1; i++) {
        const g = s.slice(i, i + 2);
        m.set(g, (m.get(g) || 0) + 1);
      }
      return m;
    };
    const ga = grams(A);
    const gb = grams(B);
    let inter = 0;
    for (const [g, c] of ga) inter += Math.min(c, gb.get(g) || 0);
    return (2 * inter) / (A.length - 1 + B.length - 1);
  }

  function whisperReliability(w) {
    if (w && typeof w.reliability === 'number') return w.reliability;
    const segs = (w && w.segments) || [];
    if (!segs.length) return null;
    const speech = segs.filter((s) => (s.no_speech_prob || 0) < 0.6);
    if (!speech.length) return 0;
    const avg = speech.reduce((a, s) => a + (s.avg_logprob || 0), 0) / speech.length;
    // avg_logprob around -0.2 is excellent, below -1 is poor
    return Math.max(0, Math.min(1, 1 + avg / 1.2));
  }

  /**
   * part: { speechSeconds, duration }
   * result: { language, turns:[{text}] }
   * whisper: Groq verbose_json or null
   * Returns { score: 0..100, issues: [string], metrics }
   */
  function assess(part, result, whisper) {
    const issues = [];
    const text = (result.turns || []).map((t) => t.text).join(' ');
    const wordCount = words(text).length;
    let score = 100;

    // 1. Missing speech: audio has talking but few words came back
    const speech = part.speechSeconds || 0;
    const rate = speech > 0 ? wordCount / speech : 0;
    if (speech > 20 && rate < 0.35) { score -= 45; issues.push('Much of the speech seems missing'); }
    else if (speech > 20 && rate < 0.7) { score -= 20; issues.push('Some speech may be missing'); }

    // 2. Repetition loops
    const rep = repetition(text);
    if (rep > 0.25) { score -= 45; issues.push('Repeating text (AI loop)'); }
    else if (rep > 0.12) { score -= 15; issues.push('Some repeated phrases'); }

    // 3. Wrong script / foreign script
    const counts = scriptCounts(text);
    const expected = expectedScript(result.language);
    const total = Object.values(counts).reduce((a, b) => a + b, 0) || 1;
    if (expected && expected !== 'Latin') {
      const share = (counts[expected] || 0) / total;
      if (share < 0.35 && counts.Latin / total > 0.6) { score -= 35; issues.push(`Written in English letters instead of ${expected} script`); }
      else if (share < 0.5) { score -= 15; issues.push(`Mixed scripts (expected ${expected})`); }
    }
    const foreign = (counts.CJK || 0) + (counts.Cyrillic || 0) + (expected !== 'Arabic' ? counts.Arabic || 0 : 0);
    if (foreign / total > 0.05) { score -= 30; issues.push('Unexpected foreign characters (hallucination)'); }

    // 4. Agreement with the independent Whisper transcript
    const wRel = whisperReliability(whisper);
    let agree = null;
    if (whisper && whisper.text && wRel != null && wRel > 0.45) {
      agree = similarity(text, whisper.text);
      if (agree != null && dominantScript(whisper.text) === dominantScript(text)) {
        if (agree < 0.3) { score -= 25; issues.push('Large disagreement with the second speech engine'); }
        else if (agree < 0.45) { score -= 10; issues.push('Some disagreement with the second speech engine'); }
      }
    }

    // 5. Speaker labels missing
    const unlabeled = (result.turns || []).filter((t) => !t.speaker).length;
    if (unlabeled) { score -= 10; issues.push('Some lines have no speaker'); }

    return {
      score: Math.max(0, Math.min(100, score)),
      issues,
      metrics: { wordCount, wordsPerSecond: Number(rate.toFixed(2)), repetition: Number(rep.toFixed(2)), whisperAgreement: agree, whisperReliability: wRel },
    };
  }

  window.StudioQuality = { assess, dominantScript, expectedScript, similarity, repetition, words };
})();
