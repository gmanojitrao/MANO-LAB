// Exports: Word (.docx), PDF (print view, keeps Indian scripts sharp and searchable),
// Markdown, plain text, subtitles (.srt), and a ZIP of everything. Speaker names are used everywhere.
(function () {
  'use strict';

  const fmt = (sec) => window.StudioPipeline.fmt(sec);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeName = (s) => String(s || 'transcript').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'transcript';

  function speakerName(session, id) {
    const s = session.speakers.find((x) => x.id === id);
    return s ? s.name : id;
  }

  function meta(session) {
    return [
      ['File', session.fileName],
      ['Recorded file length', fmt(session.duration)],
      ['Language', session.language || 'Unknown'],
      ['Speakers', session.speakers.map((s) => (s.name === s.role ? s.name : `${s.name} (${s.role})`)).join(', ')],
      ['Transcribed', new Date(session.createdAt).toLocaleString()],
      ['Quality check', `${session.quality}/100${(session.parts || []).some((p) => p.issues && p.issues.length) ? ' (some parts flagged for review)' : ''}`],
    ];
  }

  // ---------- plain text / markdown / srt ----------
  function toText(session) {
    const lines = [session.title, '='.repeat(Math.min(60, session.title.length)), ''];
    for (const [k, v] of meta(session)) lines.push(`${k}: ${v}`);
    if (session.summary) lines.push('', 'Summary', session.summary);
    lines.push('', 'TRANSCRIPT', '');
    for (const t of session.turns) {
      lines.push(`[${fmt(t.start)}] ${speakerName(session, t.speaker)}: ${t.text}`);
      if (!session.english && t.english) lines.push(`    English: ${t.english}`);
      lines.push('');
    }
    return lines.join('\n');
  }

  function toEnglishText(session) {
    return session.turns.map((t) => `[${fmt(t.start)}] ${speakerName(session, t.speaker)}: ${t.english || t.text}`).join('\n\n');
  }

  function toMarkdown(session) {
    const out = [`# ${session.title}`, ''];
    for (const [k, v] of meta(session)) out.push(`- **${k}:** ${v}`);
    if (session.summary) out.push('', '## Summary', '', session.summary);
    out.push('', '## Transcript', '');
    for (const t of session.turns) {
      out.push(`**${speakerName(session, t.speaker)}** \`${fmt(t.start)}\`  `);
      out.push(t.text + '  ');
      if (!session.english && t.english) out.push(`*${t.english}*`);
      out.push('');
    }
    return out.join('\n');
  }

  function toSrt(session, field = 'english') {
    const ts = (sec) => {
      const ms = Math.max(0, Math.round(sec * 1000));
      const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
      const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
      const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
      return `${h}:${m}:${s},${String(ms % 1000).padStart(3, '0')}`;
    };
    return session.turns.map((t, i) => {
      const end = Math.min(t.end || t.start + 5, t.start + 15);
      return `${i + 1}\n${ts(t.start)} --> ${ts(Math.max(end, t.start + 1))}\n${speakerName(session, t.speaker)}: ${field === 'english' ? (t.english || t.text) : t.text}\n`;
    }).join('\n');
  }

  // ---------- HTML used for PDF / print ----------
  function toHtml(sessions, docTitle) {
    const body = sessions.map((session) => {
      const rows = session.turns.map((t) => `
        <tr>
          <td class="who"><b>${esc(speakerName(session, t.speaker))}</b><br><span>${fmt(t.start)}</span></td>
          <td class="orig">${esc(t.text)}</td>
          ${session.english ? '' : `<td class="en">${esc(t.english)}</td>`}
        </tr>`).join('');
      return `
      <section>
        <h1>${esc(session.title)}</h1>
        <table class="meta">${meta(session).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>
        ${session.summary ? `<h2>Summary</h2><p>${esc(session.summary)}</p>` : ''}
        <h2>Transcript</h2>
        <table class="tx">
          <thead><tr><th>Speaker</th><th>${session.english ? 'What was said' : esc(session.language || 'Original')}</th>${session.english ? '' : '<th>English</th>'}</tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </section>`;
    }).join('<div class="break"></div>');

    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(docTitle)}</title>
<style>
  @page { size: A4; margin: 16mm 14mm; }
  body { font-family: "Segoe UI", "Nirmala UI", "Noto Sans", "Noto Sans Devanagari", "Noto Sans Bengali", "Noto Sans Oriya", "Noto Sans Telugu", "Noto Sans Tamil", Arial, sans-serif; color: #1f2328; font-size: 10.5pt; line-height: 1.5; }
  h1 { font-size: 18pt; margin: 0 0 8px; }
  h2 { font-size: 12pt; margin: 18px 0 6px; color: #444; }
  table { border-collapse: collapse; width: 100%; }
  .meta th { text-align: left; width: 150px; color: #666; font-weight: 600; padding: 2px 8px 2px 0; vertical-align: top; }
  .meta td { padding: 2px 0; }
  .tx th { text-align: left; background: #f3f1ec; padding: 6px 8px; font-size: 9.5pt; }
  .tx td { border-top: 1px solid #e5e2db; padding: 6px 8px; vertical-align: top; }
  .tx tr { page-break-inside: avoid; }
  .who { width: 18%; } .who span { color: #888; font-size: 8.5pt; }
  .en { color: #333; }
  .break { page-break-after: always; }
</style></head><body>${body}</body></html>`;
  }

  function printPdf(sessions, title) {
    const w = window.open('', '_blank');
    if (!w) { alert('Please allow pop-ups for this site to create the PDF.'); return; }
    w.document.open();
    w.document.write(toHtml(sessions, title));
    w.document.close();
    w.onload = () => setTimeout(() => { w.focus(); w.print(); }, 300);
  }

  // ---------- Word (.docx) ----------
  let docxLib = null;
  async function loadDocx() {
    if (!docxLib) docxLib = await import('https://cdn.jsdelivr.net/npm/docx@9.5.1/+esm');
    return docxLib;
  }

  async function toDocx(sessions) {
    const d = await loadDocx();
    const font = { ascii: 'Calibri', hAnsi: 'Calibri', cs: 'Nirmala UI', eastAsia: 'Nirmala UI' };
    const run = (text, o = {}) => new d.TextRun(Object.assign({ text: String(text || ''), font, size: 21 }, o));
    const para = (children, o = {}) => new d.Paragraph(Object.assign({ children: Array.isArray(children) ? children : [children] }, o));
    const cell = (children, width, shade) => new d.TableCell({
      children: Array.isArray(children) ? children : [children],
      width: { size: width, type: d.WidthType.PERCENTAGE },
      shading: shade ? { fill: shade, type: d.ShadingType.CLEAR, color: 'auto' } : undefined,
      margins: { top: 60, bottom: 60, left: 100, right: 100 },
    });

    const children = [];
    sessions.forEach((session, idx) => {
      children.push(para(run(session.title, { bold: true, size: 32 }), { heading: d.HeadingLevel.HEADING_1, pageBreakBefore: idx > 0 }));
      for (const [k, v] of meta(session)) children.push(para([run(k + ': ', { bold: true }), run(v)]));
      if (session.summary) {
        children.push(para(run('Summary', { bold: true, size: 26 }), { heading: d.HeadingLevel.HEADING_2, spacing: { before: 240 } }));
        children.push(para(run(session.summary)));
      }
      children.push(para(run('Transcript', { bold: true, size: 26 }), { heading: d.HeadingLevel.HEADING_2, spacing: { before: 240, after: 120 } }));

      const header = new d.TableRow({
        tableHeader: true,
        children: [
          cell(para(run('Speaker', { bold: true })), 18, 'F3F1EC'),
          cell(para(run(session.english ? 'What was said' : (session.language || 'Original'), { bold: true })), session.english ? 82 : 41, 'F3F1EC'),
          ...(session.english ? [] : [cell(para(run('English', { bold: true })), 41, 'F3F1EC')]),
        ],
      });
      const rows = session.turns.map((t) => new d.TableRow({
        cantSplit: true,
        children: [
          cell([para(run(speakerName(session, t.speaker), { bold: true })), para(run(fmt(t.start), { color: '888888', size: 17 }))], 18),
          cell(para(run(t.text)), session.english ? 82 : 41),
          ...(session.english ? [] : [cell(para(run(t.english)), 41)]),
        ],
      }));
      children.push(new d.Table({ rows: [header].concat(rows), width: { size: 100, type: d.WidthType.PERCENTAGE } }));
    });

    const doc = new d.Document({
      creator: 'MANO-LAB Transcription Studio',
      title: sessions.length === 1 ? sessions[0].title : 'Transcripts',
      sections: [{ properties: { page: { margin: { top: 900, bottom: 900, left: 900, right: 900 } } }, children }],
    });
    return d.Packer.toBlob(doc);
  }

  function save(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }

  const textBlob = (s) => new Blob(['﻿' + s], { type: 'text/plain;charset=utf-8' });

  async function download(session, kind) {
    const base = safeName(session.title);
    switch (kind) {
      case 'docx': return save(await toDocx([session]), base + '.docx');
      case 'pdf': return printPdf([session], session.title);
      case 'txt': return save(textBlob(toText(session)), base + '.txt');
      case 'en': return save(textBlob(toEnglishText(session)), base + ' - English.txt');
      case 'md': return save(textBlob(toMarkdown(session)), base + '.md');
      case 'srt': return save(textBlob(toSrt(session)), base + '.srt');
      case 'json': return save(new Blob([JSON.stringify(session, null, 2)], { type: 'application/json' }), base + '.json');
      case 'zip': return downloadZip([session], base);
    }
  }

  async function downloadZip(sessions, zipName) {
    if (!window.JSZip) { alert('ZIP library failed to load. Check your connection.'); return; }
    const zip = new window.JSZip();
    for (const s of sessions) {
      const folder = sessions.length > 1 ? zip.folder(safeName((s.group ? s.group + ' - ' : '') + s.title)) : zip;
      const base = safeName(s.title);
      folder.file(base + '.docx', await toDocx([s]));
      folder.file(base + '.txt', '﻿' + toText(s));
      if (!s.english) folder.file(base + ' - English.txt', '﻿' + toEnglishText(s));
      folder.file(base + '.md', toMarkdown(s));
      folder.file(base + '.srt', toSrt(s));
    }
    if (sessions.length > 1) zip.file('All transcripts.docx', await toDocx(sessions));
    save(await zip.generateAsync({ type: 'blob' }), safeName(zipName) + '.zip');
  }

  async function downloadAll(sessions, kind) {
    if (!sessions.length) return;
    if (kind === 'docx') return save(await toDocx(sessions), 'All transcripts.docx');
    if (kind === 'pdf') return printPdf(sessions, 'All transcripts');
    return downloadZip(sessions, 'Transcripts ' + new Date().toISOString().slice(0, 10));
  }

  window.StudioExport = { download, downloadAll, toText, toHtml, speakerName };
})();
