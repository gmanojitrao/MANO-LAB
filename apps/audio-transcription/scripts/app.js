// Transcription Studio user interface.
(function () {
  'use strict';

  const P = window.StudioPipeline;
  const AI = window.StudioAI;
  const X = window.StudioExport;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const MEDIA_EXT = /\.(mp3|m4a|m4b|wav|wave|aac|ogg|oga|opus|flac|wma|amr|3gp|aiff?|caf|webm|weba|mp4|mov|mkv|avi|wmv|flv|mpeg|mpg|ts)$/i;

  const state = {
    queue: [],          // { file, group, status, session? }
    running: false,
    abort: null,
    current: null,      // session shown
    audioUrl: null,
    audioFor: null,     // session id that the loaded audio belongs to
    filesById: {},      // session id -> File (this visit only)
    batch: [],          // sessions from the last run
  };

  // ---------------- storage (IndexedDB) ----------------
  const DB = {
    db: null,
    open() {
      if (this.db) return Promise.resolve(this.db);
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('transcription-studio', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('sessions', { keyPath: 'id' });
        req.onsuccess = () => { this.db = req.result; resolve(this.db); };
        req.onerror = () => reject(req.error);
      });
    },
    async tx(mode, fn) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const t = db.transaction('sessions', mode);
        const r = fn(t.objectStore('sessions'));
        t.oncomplete = () => resolve(r && r.result);
        t.onerror = () => reject(t.error);
      });
    },
    put(s) { return this.tx('readwrite', (st) => st.put(JSON.parse(JSON.stringify(s)))); },
    del(id) { return this.tx('readwrite', (st) => st.delete(id)); },
    all() { return this.tx('readonly', (st) => st.getAll()); },
  };

  // ---------------- AI status ----------------
  function refreshStatus() {
    const st = AI.status();
    const pill = $('aiStatus');
    if (st.gemini) {
      pill.className = 'pill ok';
      pill.textContent = st.groq ? 'AI ready · Gemini + Whisper' : 'AI ready · Gemini';
      pill.title = st.groq ? '' : 'Add a Groq key for an extra Whisper cross-check';
    } else {
      pill.className = 'pill warn';
      pill.textContent = 'Sign in to use AI';
    }
    $('signinBanner').classList.toggle('hidden', st.gemini);
    $('settingsStatus').textContent = st.gemini
      ? `Using ${st.ownGemini ? 'your own' : 'the built-in'} Gemini key${st.groq ? ` and ${st.ownGroq ? 'your own' : 'the built-in'} Groq Whisper key` : ' (no Whisper cross-check: add a Groq key)'}.`
      : 'No AI key available yet.';
    updateStartButton();
  }

  // ---------------- queue ----------------
  function groupFromPath(file) {
    const rel = file.webkitRelativePath || file._relPath || '';
    const parts = rel.split('/').filter(Boolean);
    if (parts.length >= 3) return parts[parts.length - 2]; // sub-folder (e.g. interviewee name)
    if (parts.length === 2) return parts[0];
    return '';
  }

  function addFiles(files) {
    let added = 0;
    for (const f of files) {
      if (!MEDIA_EXT.test(f.name) && !/^(audio|video)\//.test(f.type)) continue;
      if (state.queue.some((q) => q.file.name === f.name && q.file.size === f.size)) continue;
      state.queue.push({ file: f, group: groupFromPath(f), status: 'Waiting' });
      added++;
    }
    if (!added && files.length) alert('No audio or video files found.');
    renderQueue();
  }

  function renderQueue() {
    $('queue').classList.toggle('hidden', !state.queue.length);
    $('queueList').innerHTML = state.queue.map((q, i) => `
      <li class="${q.status === 'Done' ? 'done' : q.status === 'Failed' ? 'failed' : ''}">
        <div class="q-name"><b>${esc(q.file.name)}</b>${q.group ? ` <span class="tag">${esc(q.group)}</span>` : ''}</div>
        <div class="q-meta">${(q.file.size / 1048576).toFixed(1)} MB · <span>${esc(q.status)}</span></div>
        ${q.session ? `<button class="link" data-open="${q.session.id}">Open</button>` : ''}
        ${!state.running && !q.session ? `<button class="link danger" data-remove="${i}">Remove</button>` : ''}
      </li>`).join('');
    updateStartButton();
  }

  function updateStartButton() {
    const pending = state.queue.filter((q) => q.status !== 'Done').length;
    $('btnStart').disabled = state.running || !pending || !AI.status().gemini;
    $('btnStart').textContent = pending > 1 ? `Start transcription (${pending} files)` : 'Start transcription';
  }

  // ---------------- progress ----------------
  function log(text) {
    const box = $('logBox');
    box.textContent += `[${new Date().toLocaleTimeString()}] ${text}\n`;
    box.scrollTop = box.scrollHeight;
  }

  function setProgress(title, frac) {
    if (title) $('progressTitle').textContent = title;
    if (frac != null) {
      const pct = Math.round(frac * 100);
      $('progressBar').style.width = pct + '%';
      $('progressPct').textContent = pct + '%';
    }
  }

  function renderPartChips(parts) {
    $('partChips').innerHTML = parts.map((p) => `<span class="chip" id="chip${p.index}" title="${P.fmt(p.start)}–${P.fmt(p.end)}">${P.fmt(p.start)}</span>`).join('');
  }

  function updateChip(i, text, report) {
    const c = $('chip' + i);
    if (!c) return;
    c.className = 'chip ' + (report ? (report.score >= P.PASS_SCORE ? 'good' : 'warn') : 'busy');
    c.title = report ? `Quality ${report.score}/100${report.attempts > 1 ? `, checked ${report.attempts} times` : ''}${report.issues.length ? ': ' + report.issues.join(', ') : ''}` : text;
  }

  // ---------------- run ----------------
  async function start() {
    if (state.running) return;
    state.running = true;
    state.abort = new AbortController();
    state.batch = [];
    $('btnCancel').classList.remove('hidden');
    $('progress').classList.remove('hidden');
    $('logBox').textContent = '';
    renderQueue();

    const items = state.queue.filter((q) => q.status !== 'Done');
    for (let n = 0; n < items.length; n++) {
      const q = items[n];
      if (state.abort.signal.aborted) break;
      q.status = 'Working';
      renderQueue();
      const prefix = items.length > 1 ? `File ${n + 1} of ${items.length}: ` : '';
      log(`Starting ${q.file.name}`);
      try {
        const session = await P.run({
          file: q.file,
          group: q.group,
          languageCode: $('language').value,
          hints: $('hints').value,
          signal: state.abort.signal,
          onStage: (t, f) => setProgress(prefix + t, f),
          onParts: renderPartChips,
          onPart: updateChip,
          log,
        });
        q.status = 'Done';
        q.session = session;
        state.filesById[session.id] = q.file;
        state.batch.push(session);
        await DB.put(session);
        log(`Finished ${q.file.name}: quality ${session.quality}/100`);
        if (items.length === 1) showSession(session);
      } catch (e) {
        if (e.name === 'AbortError') { q.status = 'Cancelled'; break; }
        q.status = 'Failed';
        log(`Failed: ${e.message}`);
        if (e.status === 401 || e.status === 403) { alert(e.message); refreshStatus(); break; }
        alert(`Could not transcribe ${q.file.name}:\n${e.message}`);
      }
      renderQueue();
    }

    state.running = false;
    $('btnCancel').classList.add('hidden');
    renderQueue();
    updateLibraryCount();
    if (state.batch.length > 1) renderBatch();
  }

  function renderBatch() {
    $('batchView').classList.remove('hidden');
    $('batchList').innerHTML = state.batch.map(sessionItem).join('');
  }

  function sessionItem(s) {
    return `<li>
      <div class="grow"><b>${esc(s.title)}</b>
        <div class="muted small">${s.group ? esc(s.group) + ' · ' : ''}${esc(s.fileName)} · ${P.fmt(s.duration)} · ${esc(s.language || '')} · ${new Date(s.createdAt).toLocaleDateString()}</div>
      </div>
      <span class="score ${s.quality >= P.PASS_SCORE ? 'good' : 'warn'}">${s.quality}</span>
      <button class="btn small" data-open="${s.id}">Open</button>
    </li>`;
  }

  // ---------------- result view ----------------
  async function openSession(id) {
    let s = state.batch.find((x) => x.id === id) || state.queue.map((q) => q.session).find((x) => x && x.id === id);
    if (!s) s = (await DB.all()).find((x) => x.id === id);
    if (s) showSession(s);
  }

  function showSession(s) {
    state.current = s;
    $('resultView').classList.remove('hidden');
    $('resultTitle').value = s.title;
    $('resultMeta').textContent = [s.group, s.fileName, P.fmt(s.duration), s.language, new Date(s.createdAt).toLocaleString()].filter(Boolean).join(' · ');
    $('resultSummary').textContent = s.summary || '';
    const q = $('qualityBadge');
    q.className = 'quality ' + (s.quality >= P.PASS_SCORE ? 'good' : 'warn');
    q.innerHTML = `<b>${s.quality}</b><span>quality</span>`;
    q.title = 'Automatic quality check of the transcript (completeness, script, agreement between two AI engines)';

    const flagged = (s.parts || []).filter((p) => p.issues && p.issues.length);
    $('flagged').classList.toggle('hidden', !flagged.length);
    $('flagged').innerHTML = flagged.length
      ? `<b>Please double-check ${flagged.length === 1 ? 'this part' : 'these parts'}:</b><ul>${flagged.map((p) => `<li><button class="link" data-seek="${p.start}">${P.fmt(p.start)}–${P.fmt(p.end)}</button> ${esc(p.issues.join(', '))}</li>`).join('')}</ul>`
      : '';

    renderSpeakers();
    renderTranscript();
    setupAudio(s);
    $('resultView').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const COLORS = ['#c25e38', '#2e6fd8', '#2e7d5b', '#8a4fd1', '#b8860b', '#cf3f72'];
  const colorOf = (s, id) => COLORS[Math.max(0, s.speakers.findIndex((x) => x.id === id)) % COLORS.length];

  function renderSpeakers() {
    const s = state.current;
    $('speakerList').innerHTML = s.speakers.map((sp) => {
      const lines = s.turns.filter((t) => t.speaker === sp.id).length;
      return `<div class="speaker" style="--c:${colorOf(s, sp.id)}">
        <span class="dot"></span>
        <input value="${esc(sp.name)}" data-speaker-name="${esc(sp.id)}" aria-label="Speaker name">
        <select data-speaker-role="${esc(sp.id)}">
          ${['Interviewer', 'Interviewee', 'Other'].map((r) => `<option ${r === sp.role ? 'selected' : ''}>${r}</option>`).join('')}
        </select>
        <span class="muted small">${lines} lines</span>
      </div>`;
    }).join('');
  }

  function renderTranscript() {
    const s = state.current;
    const flaggedRanges = (s.parts || []).filter((p) => p.issues && p.issues.length);
    const query = $('search').value.trim().toLowerCase();
    const showEnglishCol = !s.english;
    $('viewMode').classList.toggle('hidden', !showEnglishCol);
    $('transcript').classList.toggle('single', !showEnglishCol);
    $('transcript').innerHTML = s.turns.map((t, i) => {
      if (query && !(t.text + ' ' + (t.english || '')).toLowerCase().includes(query)) return '';
      const sp = s.speakers.find((x) => x.id === t.speaker);
      const flagged = flaggedRanges.some((p) => t.start >= p.start && t.start < p.end);
      return `<div class="turn${flagged ? ' flag' : ''}" style="--c:${colorOf(s, t.speaker)}">
        <div class="who"><b>${esc(sp ? sp.name : t.speaker)}</b><button class="time" data-seek="${t.start}">${P.fmt(t.start)}</button></div>
        <div class="orig" contenteditable="true" spellcheck="false" data-edit="${i}" data-field="text">${esc(t.text)}</div>
        ${showEnglishCol ? `<div class="en" contenteditable="true" spellcheck="false" data-edit="${i}" data-field="english">${esc(t.english)}</div>` : ''}
      </div>`;
    }).join('') || '<p class="muted">No lines match your search.</p>';
  }

  function setupAudio(s) {
    const file = state.filesById[s.id];
    if (state.audioFor === s.id) return;
    if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
    state.audioUrl = null;
    state.audioFor = null;
    if (file) {
      state.audioUrl = URL.createObjectURL(file);
      state.audioFor = s.id;
      $('audio').src = state.audioUrl;
    }
    $('player').classList.toggle('hidden', !file);
  }

  function seek(sec) {
    const a = $('audio');
    if (!state.audioFor) { alert('The audio is only available right after transcribing (it is not stored with saved transcripts).'); return; }
    a.currentTime = Math.max(0, Number(sec) - 0.3);
    a.play().catch(() => {});
  }

  let saveTimer = null;
  function saveCurrentSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => state.current && DB.put(state.current), 600);
  }

  // ---------------- library ----------------
  async function updateLibraryCount() {
    try { $('libraryCount').textContent = (await DB.all()).length; } catch (e) {}
  }

  async function openLibrary() {
    const all = (await DB.all()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    $('libraryList').innerHTML = all.length
      ? all.map((s) => sessionItem(s).replace('</li>', `<button class="link danger" data-delete="${s.id}">Delete</button></li>`)).join('')
      : '<p class="muted">Nothing saved yet.</p>';
    openModal('libraryModal');
  }

  // ---------------- settings ----------------
  function openSettings() {
    $('ownGemini').value = localStorage.getItem(AI.OWN_GEMINI) || '';
    $('ownGroq').value = localStorage.getItem(AI.OWN_GROQ) || '';
    refreshStatus();
    openModal('settingsModal');
  }

  function saveKeys() {
    const g = $('ownGemini').value.trim();
    const q = $('ownGroq').value.trim();
    g ? localStorage.setItem(AI.OWN_GEMINI, g) : localStorage.removeItem(AI.OWN_GEMINI);
    q ? localStorage.setItem(AI.OWN_GROQ, q) : localStorage.removeItem(AI.OWN_GROQ);
    refreshStatus();
    closeModals();
  }

  // ---------------- record ----------------
  let rec = null;
  async function startRecording() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
      const chunks = [];
      const mr = new MediaRecorder(stream);
      const started = Date.now();
      mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      mr.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        clearInterval(rec.timer);
        const type = mr.mimeType || 'audio/webm';
        const ext = /mp4/.test(type) ? 'm4a' : /ogg/.test(type) ? 'ogg' : 'webm';
        const file = new File(chunks, `Recording ${new Date().toLocaleString().replace(/[/:]/g, '-')}.${ext}`, { type });
        addFiles([file]);
        closeModals();
      };
      mr.start(1000);
      rec = { mr, timer: setInterval(() => { $('recTime').textContent = P.fmt((Date.now() - started) / 1000); }, 500) };
      $('btnRecStart').classList.add('hidden');
      $('btnRecStop').classList.remove('hidden');
    } catch (e) {
      alert('Microphone not available: ' + e.message);
    }
  }

  // ---------------- modals ----------------
  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModals() {
    document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
    if (rec && rec.mr.state !== 'inactive') rec.mr.stop();
    rec = null;
    $('btnRecStart').classList.remove('hidden');
    $('btnRecStop').classList.add('hidden');
    $('recTime').textContent = '0:00';
  }

  // ---------------- folder drag & drop ----------------
  async function filesFromDrop(dt) {
    const out = [];
    const walk = async (entry, path) => {
      if (entry.isFile) {
        const f = await new Promise((res, rej) => entry.file(res, rej));
        f._relPath = path + f.name;
        out.push(f);
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch;
        do {
          batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          for (const e of batch) await walk(e, path + entry.name + '/');
        } while (batch.length);
      }
    };
    const entries = Array.from(dt.items || []).map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (!entries.length) return Array.from(dt.files || []);
    for (const e of entries) await walk(e, '');
    return out;
  }

  // ---------------- wiring ----------------
  function init() {
    $('language').innerHTML = P.LANGUAGES.map((l) => `<option value="${l.code}">${esc(l.name)}</option>`).join('');
    try { $('language').value = localStorage.getItem('studio_language') || 'auto'; } catch (e) {}
    $('language').onchange = () => localStorage.setItem('studio_language', $('language').value);

    $('fileInput').onchange = (e) => { addFiles(Array.from(e.target.files)); e.target.value = ''; };
    $('folderInput').onchange = (e) => { addFiles(Array.from(e.target.files)); e.target.value = ''; };
    const dz = $('dropZone');
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('over'); };
    dz.ondragleave = () => dz.classList.remove('over');
    dz.ondrop = async (e) => { e.preventDefault(); dz.classList.remove('over'); addFiles(await filesFromDrop(e.dataTransfer)); };

    $('btnStart').onclick = start;
    $('btnCancel').onclick = () => { if (state.abort) state.abort.abort(); log('Cancelling…'); };
    $('btnClearQueue').onclick = () => { if (!state.running) { state.queue = []; renderQueue(); } };
    $('btnLibrary').onclick = openLibrary;
    $('btnSettings').onclick = openSettings;
    $('btnSaveKeys').onclick = saveKeys;
    $('btnClearKeys').onclick = () => { $('ownGemini').value = ''; $('ownGroq').value = ''; saveKeys(); };
    $('btnRecord').onclick = () => openModal('recordModal');
    $('btnRecStart').onclick = startRecording;
    $('btnRecStop').onclick = () => rec && rec.mr.stop();
    $('btnMore').onclick = (e) => { e.stopPropagation(); $('moreMenu').classList.toggle('hidden'); };
    $('search').oninput = renderTranscript;
    $('resultTitle').oninput = () => { if (state.current) { state.current.title = $('resultTitle').value; saveCurrentSoon(); } };

    $('viewMode').onclick = (e) => {
      const m = e.target.dataset.mode;
      if (!m) return;
      $('viewMode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.target));
      $('transcript').className = 'transcript mode-' + m;
    };

    document.addEventListener('click', async (e) => {
      const t = e.target;
      if (!t.closest('.more')) $('moreMenu').classList.add('hidden');
      if (t.dataset.close !== undefined || t.classList.contains('modal')) closeModals();
      if (t.dataset.remove !== undefined) { state.queue.splice(Number(t.dataset.remove), 1); renderQueue(); }
      if (t.dataset.open) { closeModals(); openSession(t.dataset.open); }
      if (t.dataset.seek !== undefined) seek(t.dataset.seek);
      if (t.dataset.delete) {
        if (confirm('Delete this saved transcript from this browser? This cannot be undone.')) { await DB.del(t.dataset.delete); openLibrary(); updateLibraryCount(); }
      }
      if (t.dataset.export && state.current) {
        $('moreMenu').classList.add('hidden');
        try { await X.download(state.current, t.dataset.export); } catch (err) { alert('Export failed: ' + err.message); }
      }
      if (t.dataset.all) {
        try { await X.downloadAll(state.batch, t.dataset.all); } catch (err) { alert('Export failed: ' + err.message); }
      }
    });

    document.addEventListener('input', (e) => {
      const t = e.target;
      const s = state.current;
      if (!s) return;
      if (t.dataset.speakerName) {
        const sp = s.speakers.find((x) => x.id === t.dataset.speakerName);
        if (sp) { sp.name = t.value; saveCurrentSoon(); renderTranscript(); t.focus(); }
      }
      if (t.dataset.edit !== undefined) {
        s.turns[Number(t.dataset.edit)][t.dataset.field] = t.innerText.trim();
        saveCurrentSoon();
      }
    });
    document.addEventListener('change', (e) => {
      const t = e.target;
      if (t.dataset.speakerRole && state.current) {
        const sp = state.current.speakers.find((x) => x.id === t.dataset.speakerRole);
        if (sp) { sp.role = t.value; saveCurrentSoon(); }
      }
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModals(); });
    window.addEventListener('beforeunload', (e) => { if (state.running) { e.preventDefault(); e.returnValue = ''; } });

    window.addEventListener('mano-ai-keys-changed', refreshStatus);
    const prevAuth = window.onManoAuthChanged;
    window.onManoAuthChanged = (u) => { if (prevAuth) prevAuth(u); setTimeout(refreshStatus, 800); };
    refreshStatus();
    // auth.js checks the server session on load; refresh once it has answered
    if (window.ManoAuth && ManoAuth.refreshServerSession) ManoAuth.refreshServerSession().then(refreshStatus);
    updateLibraryCount();
  }

  window.Studio = { openSettings, state };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
