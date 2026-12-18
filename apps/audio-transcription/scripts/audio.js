// Audio preparation: decode any audio/video file in the browser, clean it up for speech
// recognition, split it into ~5-minute parts at natural pauses, and encode parts to MP3.
(function () {
  'use strict';

  const SAMPLE_RATE = 16000;

  async function decodeToMono16k(file, onProgress) {
    onProgress && onProgress('Reading file');
    const data = await file.arrayBuffer();
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('This browser cannot decode audio (Web Audio API missing).');
    const ctx = new Ctx();
    let decoded;
    try {
      onProgress && onProgress('Decoding audio');
      decoded = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Decoding took too long. Try converting the file to MP3 first.')), 180000);
        ctx.decodeAudioData(
          data,
          (buf) => { clearTimeout(timer); resolve(buf); },
          (err) => { clearTimeout(timer); reject(new Error('Could not read the audio in this file' + (err && err.message ? ': ' + err.message : '.'))); }
        );
      });
    } finally {
      ctx.close().catch(() => {});
    }

    onProgress && onProgress('Cleaning audio for speech');
    const length = Math.max(1, Math.round(decoded.duration * SAMPLE_RATE));
    const off = new OfflineAudioContext(1, length, SAMPLE_RATE);
    const src = off.createBufferSource();
    src.buffer = decoded;
    // Remove rumble/hum below the voice range and gently even out loud and quiet speakers.
    const highpass = off.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 85;
    const compressor = off.createDynamicsCompressor();
    compressor.threshold.value = -28;
    compressor.knee.value = 12;
    compressor.ratio.value = 3;
    compressor.attack.value = 0.01;
    compressor.release.value = 0.25;
    src.connect(highpass).connect(compressor).connect(off.destination);
    src.start(0);
    const rendered = await off.startRendering();
    const samples = new Float32Array(rendered.getChannelData(0));
    normalize(samples);
    return { samples, sampleRate: SAMPLE_RATE, duration: samples.length / SAMPLE_RATE };
  }

  // Bring speech to a consistent level without clipping.
  function normalize(samples) {
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = Math.abs(samples[i]);
      if (v > peak) peak = v;
      sum += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sum / Math.max(1, samples.length));
    if (!peak || !rms) return;
    const gain = Math.min(0.95 / peak, 0.12 / rms, 12);
    if (Math.abs(gain - 1) < 0.05) return;
    for (let i = 0; i < samples.length; i++) samples[i] *= gain;
  }

  // RMS energy per 100 ms frame.
  function frameEnergies(samples, sampleRate) {
    const frame = Math.round(sampleRate * 0.1);
    const out = new Float32Array(Math.ceil(samples.length / frame));
    for (let f = 0; f < out.length; f++) {
      let s = 0;
      const start = f * frame;
      const end = Math.min(samples.length, start + frame);
      for (let i = start; i < end; i++) s += samples[i] * samples[i];
      out[f] = Math.sqrt(s / Math.max(1, end - start));
    }
    return out;
  }

  function noiseFloor(energies) {
    const sorted = Array.from(energies).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.1)] || 0;
  }

  // Split into parts of about targetSec, cutting at the quietest moment near each boundary.
  function splitAtPauses(audio, targetSec = 300, searchSec = 25) {
    const { samples, sampleRate } = audio;
    const energies = frameEnergies(samples, sampleRate);
    const floor = noiseFloor(energies);
    const totalFrames = energies.length;
    const target = targetSec * 10;
    const search = searchSec * 10;
    const cuts = [0];
    let pos = 0;
    while (totalFrames - pos > target + search) {
      const ideal = pos + target;
      let best = ideal;
      let bestScore = Infinity;
      for (let f = ideal - search; f <= ideal + search; f++) {
        // average energy over a 0.5 s window: prefer the middle of a pause
        let s = 0;
        for (let k = -2; k <= 2; k++) s += energies[Math.min(totalFrames - 1, Math.max(0, f + k))];
        const score = s + Math.abs(f - ideal) * floor * 0.002;
        if (score < bestScore) { bestScore = score; best = f; }
      }
      cuts.push(best);
      pos = best;
    }
    cuts.push(totalFrames);

    const parts = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      const startSample = Math.round((cuts[i] / 10) * sampleRate);
      const endSample = Math.min(samples.length, Math.round((cuts[i + 1] / 10) * sampleRate));
      let speechFrames = 0;
      for (let f = cuts[i]; f < cuts[i + 1]; f++) if (energies[f] > floor * 3 + 0.004) speechFrames++;
      parts.push({
        index: i,
        start: startSample / sampleRate,
        end: endSample / sampleRate,
        samples: samples.subarray(startSample, endSample),
        speechSeconds: speechFrames / 10,
      });
    }
    return parts;
  }

  async function encodeMp3(samples, sampleRate = SAMPLE_RATE, kbps = 48) {
    if (!window.lamejs || !window.lamejs.Mp3Encoder) return encodeWav(samples, sampleRate);
    const encoder = new window.lamejs.Mp3Encoder(1, sampleRate, kbps);
    const block = 1152;
    const pcm = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const chunks = [];
    for (let i = 0; i < pcm.length; i += block) {
      const buf = encoder.encodeBuffer(pcm.subarray(i, i + block));
      if (buf.length) chunks.push(buf);
      if (i % (block * 200) === 0) await new Promise((r) => setTimeout(r, 0));
    }
    const end = encoder.flush();
    if (end.length) chunks.push(end);
    return new Blob(chunks, { type: 'audio/mpeg' });
  }

  function encodeWav(samples, sampleRate = SAMPLE_RATE) {
    const bytes = samples.length * 2;
    const buffer = new ArrayBuffer(44 + bytes);
    const v = new DataView(buffer);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, bytes, true);
    const pcm = new Int16Array(buffer, 44, samples.length);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return new Blob([buffer], { type: 'audio/wav' });
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onloadend = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  window.StudioAudio = { decodeToMono16k, splitAtPauses, encodeMp3, encodeWav, blobToBase64, SAMPLE_RATE };
})();
