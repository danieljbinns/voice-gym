/* Voice Gym: practise speaking and singing with feedback, built on Pollinations.
   Speak: whisper word timestamps + in-browser alignment + text-model coach + TTS coach voice.
   Sing:  in-browser YIN pitch tracking scored in cents per note + coach advice.
   Talk:  realtime voice agent (OpenAI Realtime protocol over gen.pollinations.ai) + session review.
   Users pay from their own Pollen via Pollinations Pay (BYOP). No secrets in this file. */
(function (root) {
  'use strict';

  /* ===== Pure core (no DOM). Exported for tests. ===== */
  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  function freqToMidi(f) { return 69 + 12 * Math.log2(f / 440); }
  function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }
  function noteName(m) { var r = Math.round(m); return NOTE_NAMES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1); }
  function parseNote(s) {
    var m = /^\s*([A-Ga-g])([#b]?)(-?\d)\s*$/.exec(String(s || ''));
    if (!m) return null;
    var base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1].toUpperCase()];
    var acc = m[2] === '#' ? 1 : (m[2] === 'b' ? -1 : 0);
    return (parseInt(m[3], 10) + 1) * 12 + base + acc;
  }
  function median(arr) {
    if (!arr.length) return NaN;
    var a = arr.slice().sort(function (x, y) { return x - y; }); var h = a.length >> 1;
    return a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2;
  }
  function mean(a) { if (!a.length) return NaN; var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s / a.length; }
  function std(a) { if (a.length < 2) return 0; var m = mean(a), s = 0; for (var i = 0; i < a.length; i++) s += (a[i] - m) * (a[i] - m); return Math.sqrt(s / (a.length - 1)); }
  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }

  /* YIN pitch detector. Returns {freq, clarity, rms} or null when unvoiced. */
  function detectPitch(buf, sr, opts) {
    opts = opts || {};
    var minF = opts.minF || 65, maxF = opts.maxF || 1100, gate = opts.gate == null ? 0.008 : opts.gate;
    var n = buf.length, i, rms = 0;
    for (i = 0; i < n; i++) rms += buf[i] * buf[i];
    rms = Math.sqrt(rms / n);
    if (rms < gate) return null;
    var minLag = Math.max(2, Math.floor(sr / maxF)), maxLag = Math.min(Math.floor(sr / minF), Math.floor(n / 2));
    var W = n - maxLag; if (W < 64) return null;
    var d = new Float32Array(maxLag + 1), tau, run = 0;
    for (tau = 1; tau <= maxLag; tau++) {
      var s = 0;
      for (i = 0; i < W; i++) { var df = buf[i] - buf[i + tau]; s += df * df; }
      run += s;
      d[tau] = run > 0 ? s * tau / run : 1;
    }
    var th = opts.threshold || 0.15, best = -1;
    for (tau = minLag; tau <= maxLag; tau++) {
      if (d[tau] < th) { while (tau + 1 <= maxLag && d[tau + 1] < d[tau]) tau++; best = tau; break; }
    }
    if (best < 0) {
      var mv = 1; for (tau = minLag; tau <= maxLag; tau++) if (d[tau] < mv) { mv = d[tau]; best = tau; }
      if (mv > 0.3) return null;
    }
    var x0 = best > 1 ? d[best - 1] : d[best], x2 = best < maxLag ? d[best + 1] : d[best], x1 = d[best];
    var den = x0 + x2 - 2 * x1, shift = den ? (x0 - x2) / (2 * den) : 0;
    var period = best + (Math.abs(shift) < 1 ? shift : 0);
    var freq = sr / period;
    if (freq < minF || freq > maxF) return null;
    return { freq: freq, clarity: 1 - x1, rms: rms };
  }

  /* Error to the target in cents, folded to the nearest octave (an octave-down singer still scores). */
  function centsErr(sungMidi, targetMidi) { var d = sungMidi - targetMidi; d = d - 12 * Math.round(d / 12); return d * 100; }

  /* Score a sung take against a timed melody. frames: [{t, midi}] (t from song start; midi null when unvoiced). */
  function scoreMelody(notes, frames) {
    var out = [], sung = 0, inTune = 0, near = 0, signed = [], lags = [], scoreSum = 0;
    notes.forEach(function (nt, idx) {
      var skip = Math.min(0.12, nt.dur * 0.2), a = nt.start + skip, b = nt.start + nt.dur;
      var win = frames.filter(function (f) { return f.t >= a && f.t < b; });
      var voiced = win.filter(function (f) { return f.midi != null; });
      var res = { i: idx, midi: nt.midi, name: noteName(nt.midi), lyric: nt.lyric || '', start: nt.start, dur: nt.dur };
      if (!win.length || voiced.length < Math.max(2, win.length * 0.3)) { res.cls = 'none'; res.score = 0; out.push(res); return; }
      var errs = voiced.map(function (f) { return centsErr(f.midi, nt.midi); });
      var med = median(errs), dev = errs.filter(function (e) { return Math.abs(e - med) < 150; });
      res.cents = Math.round(med); res.wobble = Math.round(std(dev)); res.sungName = noteName(nt.midi + med / 100);
      var ae = Math.abs(med);
      res.cls = ae <= 25 ? 'good' : (ae <= 50 ? 'near' : 'off');
      res.score = clamp(Math.round(100 - Math.max(0, ae - 10) * 1.3 - Math.max(0, res.wobble - 30) * 0.3), 0, 100);
      var on = frames.filter(function (f) { return f.t >= nt.start - 0.15 && f.t < b && f.midi != null && Math.abs(centsErr(f.midi, nt.midi)) < 100; })[0];
      if (on && idx > 0 && notes[idx - 1].midi !== nt.midi) { res.lag = +(on.t - nt.start).toFixed(2); lags.push(res.lag); }
      sung++; if (res.cls === 'good') inTune++; else if (res.cls === 'near') near++;
      signed.push(med); scoreSum += res.score; out.push(res);
    });
    var total = notes.length || 1, bias = signed.length ? Math.round(mean(signed)) : 0;
    var wob = out.filter(function (n) { return n.wobble != null; }).map(function (n) { return n.wobble; });
    return { notes: out, score: Math.round(scoreSum / total), sungPct: Math.round(100 * sung / total),
      inTunePct: sung ? Math.round(100 * inTune / sung) : 0, nearPct: sung ? Math.round(100 * near / sung) : 0,
      bias: bias, tendency: Math.abs(bias) < 12 ? 'centred' : (bias < 0 ? 'flat' : 'sharp'),
      avgLag: lags.length ? +mean(lags).toFixed(2) : null, wobble: wob.length ? Math.round(mean(wob)) : 0 };
  }

  /* Split a free take into sustained notes. */
  function segmentNotes(frames, opts) {
    opts = opts || {};
    var minDur = opts.minDur || 0.15, tol = opts.tol || 0.7, segs = [], cur = null;
    function close() {
      if (cur && cur.t1 - cur.t0 >= minDur) {
        var m = median(cur.m), nr = Math.round(m);
        segs.push({ start: cur.t0, dur: cur.t1 - cur.t0, midi: m, nearest: nr, name: noteName(nr), cents: Math.round((m - nr) * 100) });
      }
      cur = null;
    }
    frames.forEach(function (f) {
      if (f.midi == null) { if (cur && f.t - cur.t1 > 0.08) close(); return; }
      if (cur && Math.abs(f.midi - median(cur.m.slice(-8))) <= tol) { cur.m.push(f.midi); cur.t1 = f.t; }
      else { close(); cur = { t0: f.t, t1: f.t, m: [f.midi] }; }
    });
    close();
    return segs;
  }

  /* Krumhansl-Schmuckler key estimate from note segments. */
  var KS_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  var KS_MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  var SCALE_MAJ = [0, 2, 4, 5, 7, 9, 11], SCALE_MIN = [0, 2, 3, 5, 7, 8, 10];
  function corr(a, b) {
    var ma = mean(a), mb = mean(b), n = 0, da = 0, db = 0;
    for (var i = 0; i < 12; i++) { n += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) * (a[i] - ma); db += (b[i] - mb) * (b[i] - mb); }
    return da && db ? n / Math.sqrt(da * db) : 0;
  }
  function estimateKey(segs) {
    var h = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    segs.forEach(function (s) { h[((s.nearest % 12) + 12) % 12] += s.dur; });
    if (!h.some(Boolean)) return null;
    var best = null;
    for (var t = 0; t < 12; t++) {
      [['major', KS_MAJ, SCALE_MAJ], ['minor', KS_MIN, SCALE_MIN]].forEach(function (k) {
        var rot = []; for (var i = 0; i < 12; i++) rot.push(k[1][(i - t + 12) % 12]);
        var r = corr(h, rot);
        if (!best || r > best.r) best = { tonic: t, mode: k[0], r: r, scale: k[2].map(function (x) { return (x + t) % 12; }) };
      });
    }
    best.name = NOTE_NAMES[best.tonic] + ' ' + best.mode;
    return best;
  }
  function reviewFreeSing(segs) {
    var key = estimateKey(segs);
    var notes = segs.map(function (s) {
      var pc = ((s.nearest % 12) + 12) % 12, inKey = key ? key.scale.indexOf(pc) >= 0 : true, ae = Math.abs(s.cents);
      var cls = !inKey ? 'off' : (ae <= 25 ? 'good' : (ae <= 50 ? 'near' : 'off'));
      return { name: s.name, cents: s.cents, inKey: inKey, cls: cls, start: s.start, dur: s.dur, midi: s.nearest };
    });
    var good = notes.filter(function (n) { return n.cls === 'good'; }).length;
    var outKey = notes.filter(function (n) { return !n.inKey; }).length;
    var signed = notes.filter(function (n) { return n.inKey; }).map(function (n) { return n.cents; });
    var bias = signed.length ? Math.round(mean(signed)) : 0;
    var sc = notes.length ? Math.round(mean(notes.map(function (n) { return n.inKey ? clamp(100 - Math.max(0, Math.abs(n.cents) - 10) * 1.3, 0, 100) : 20; }))) : 0;
    return { key: key, notes: notes, score: sc, inTunePct: notes.length ? Math.round(100 * good / notes.length) : 0, outOfKey: outKey, bias: bias,
      tendency: Math.abs(bias) < 12 ? 'centred' : (bias < 0 ? 'flat' : 'sharp') };
  }

  /* ---------- speech: tokens, alignment, metrics ---------- */
  var FILLERS = {
    common: ['um', 'umm', 'uh', 'uhh', 'erm', 'er', 'ah', 'hmm', 'mm', 'mhm', 'eh'],
    en: ['like', 'basically', 'actually', 'literally'],
    es: ['este', 'em', 'pues'], fr: ['euh', 'ben', 'bah', 'genre'], de: ['äh', 'ähm', 'öh', 'halt'],
    it: ['ehm', 'cioè', 'tipo', 'boh'], pt: ['tipo', 'hum', 'né'], nl: ['ehm', 'nou']
  };
  var NUMS = { '0': 'zero', '1': 'one', '2': 'two', '3': 'three', '4': 'four', '5': 'five', '6': 'six', '7': 'seven', '8': 'eight', '9': 'nine', '10': 'ten', '11': 'eleven', '12': 'twelve', '20': 'twenty', '30': 'thirty', '100': 'hundred' };
  function normWord(w, lang) {
    var s = String(w || '').toLowerCase().normalize('NFC').replace(/[\u2019`]/g, "'").replace(/[^\p{L}\p{N}']+/gu, '').replace(/^'+|'+$/g, '');
    if (lang === 'en' && NUMS[s]) s = NUMS[s];
    return s;
  }
  function tokenize(text) { return String(text || '').split(/\s+/).filter(Boolean); }
  function lev(a, b) {
    if (a === b) return 0; var m = a.length, n = b.length; if (!m) return n; if (!n) return m;
    var prev = [], cur, i, j; for (j = 0; j <= n; j++) prev[j] = j;
    for (i = 1; i <= m; i++) { cur = [i]; for (j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = cur; }
    return prev[n];
  }
  function wordSim(a, b) { if (a === b) return 1; var L = Math.max(a.length, b.length); return L ? 1 - lev(a, b) / L : 0; }
  function isFiller(n, lang) { return FILLERS.common.indexOf(n) >= 0 || (FILLERS[lang] || []).indexOf(n) >= 0; }
  function isNear(a, b) { return wordSim(a, b) >= 0.66 && Math.max(a.length, b.length) >= 3; }

  /* Align heard words to the target text.
     ops: {op:'ok'|'near'|'sub'|'miss'|'extra'|'filler', target, heard, hi (index into heard)} */
  function alignWords(targetText, heard, lang) {
    var T = tokenize(targetText).map(function (w) { return { raw: w, n: normWord(w, lang) }; }).filter(function (x) { return x.n; });
    var targetSet = {}; T.forEach(function (t) { targetSet[t.n] = 1; });
    var Hall = heard.map(function (h, i) { return { raw: h.word, n: normWord(h.word, lang), i: i }; }).filter(function (x) { return x.n; });
    var fillers = [], H = [];
    Hall.forEach(function (h) { if (isFiller(h.n, lang) && !targetSet[h.n]) fillers.push(h); else H.push(h); });
    var m = T.length, n = H.length, i, j, D = [], B = [];
    for (i = 0; i <= m; i++) { D.push(new Float32Array(n + 1)); B.push(new Uint8Array(n + 1)); }
    for (i = 1; i <= m; i++) { D[i][0] = i; B[i][0] = 1; }
    for (j = 1; j <= n; j++) { D[0][j] = j; B[0][j] = 2; }
    for (i = 1; i <= m; i++) for (j = 1; j <= n; j++) {
      var a = T[i - 1].n, b = H[j - 1].n;
      var c = a === b ? 0 : (isNear(a, b) ? 0.45 : 1);
      var diag = D[i - 1][j - 1] + c, del = D[i - 1][j] + 1, ins = D[i][j - 1] + 1;
      if (diag <= del && diag <= ins) { D[i][j] = diag; B[i][j] = 0; } else if (del <= ins) { D[i][j] = del; B[i][j] = 1; } else { D[i][j] = ins; B[i][j] = 2; }
    }
    var ops = []; i = m; j = n;
    while (i > 0 || j > 0) {
      var bk = i > 0 && j > 0 ? B[i][j] : (i > 0 ? 1 : 2);
      if (bk === 0) {
        var ta = T[i - 1].n, hb = H[j - 1].n;
        ops.push({ op: ta === hb ? 'ok' : (isNear(ta, hb) ? 'near' : 'sub'), target: T[i - 1].raw, heard: H[j - 1].raw, hi: H[j - 1].i });
        i--; j--;
      } else if (bk === 1) { ops.push({ op: 'miss', target: T[i - 1].raw }); i--; }
      else { ops.push({ op: 'extra', heard: H[j - 1].raw, hi: H[j - 1].i }); j--; }
    }
    ops.reverse();
    fillers.forEach(function (f) {
      var at = ops.length;
      for (var k = 0; k < ops.length; k++) if (ops[k].hi != null && ops[k].hi > f.i) { at = k; break; }
      ops.splice(at, 0, { op: 'filler', heard: f.raw, hi: f.i });
    });
    return ops;
  }

  function speechMetrics(words, ops, targetCount, lang, pitchFrames) {
    var timed = words.filter(function (w) { return typeof w.start === 'number' && typeof w.end === 'number' && !isNaN(w.start); });
    var content = timed.filter(function (w) { return !isFiller(normWord(w.word, lang), lang); });
    var span = timed.length ? timed[timed.length - 1].end - timed[0].start : 0;
    var pauses = [];
    for (var i = 1; i < timed.length; i++) { var g = timed[i].start - timed[i - 1].end; if (g >= 0.6) pauses.push({ after: timed[i - 1].word, gap: +g.toFixed(2), hi: words.indexOf(timed[i - 1]) }); }
    var fillers = ops ? ops.filter(function (o) { return o.op === 'filler'; }).length
      : words.filter(function (w) { return isFiller(normWord(w.word, lang), lang); }).length;
    var r = { words: content.length || words.length, wpm: span > 1.5 ? Math.round(content.length / (span / 60)) : null, span: +span.toFixed(1),
      pauses: pauses.length, longestPause: pauses.length ? Math.max.apply(null, pauses.map(function (p) { return p.gap; })) : 0, pauseList: pauses, fillers: fillers };
    if (ops && targetCount) {
      var c = { ok: 0, near: 0, sub: 0, miss: 0, extra: 0, filler: 0 };
      ops.forEach(function (o) { c[o.op]++; });
      r.ok = c.ok; r.near = c.near; r.sub = c.sub; r.miss = c.miss; r.extra = c.extra;
      r.accuracy = Math.round(100 * (c.ok + 0.6 * c.near) / targetCount);
    }
    if (pitchFrames && pitchFrames.length > 10) {
      var ms = pitchFrames.map(function (f) { return f.midi; }), md = median(ms);
      ms = ms.filter(function (x) { return Math.abs(x - md) < 12; });
      r.pitchRange = +std(ms).toFixed(1);
      r.intonation = r.pitchRange < 1.4 ? 'flat (monotone)' : (r.pitchRange > 3.2 ? 'very lively' : 'natural');
    }
    return r;
  }
  function speakScore(m) {
    var s = m.accuracy != null ? m.accuracy : 80;
    if (m.wpm != null) { if (m.wpm > 185) s -= Math.min(10, (m.wpm - 185) / 4); if (m.wpm < 95) s -= Math.min(10, (95 - m.wpm) / 4); }
    s -= Math.min(10, m.fillers * 2);
    s -= Math.min(6, Math.max(0, m.pauses - 2) * 1.5);
    return clamp(Math.round(s), 0, 100);
  }

  /* ---------- LLM JSON helpers ---------- */
  function stripNoise(t) { return String(t || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '').trim(); }
  function extractJson(text) {
    var t = stripNoise(text), start = t.indexOf('{');
    while (start >= 0) {
      var depth = 0, inStr = false, escp = false;
      for (var i = start; i < t.length; i++) {
        var ch = t[i];
        if (inStr) { if (escp) escp = false; else if (ch === '\\') escp = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (!depth) {
            var s = t.slice(start, i + 1);
            try { return JSON.parse(s); } catch (e) { try { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1')); } catch (e2) { break; } }
          }
        }
      }
      start = t.indexOf('{', start + 1);
    }
    return null;
  }
  function extractContent(json) {
    var m = json && json.choices && json.choices[0] && json.choices[0].message; if (!m) return '';
    var c = m.content;
    if (Array.isArray(c)) c = c.map(function (p) { return typeof p === 'string' ? p : (p && (p.text || p.content)) || ''; }).join('');
    return (c && String(c).trim()) ? String(c) : String(m.reasoning_content || m.reasoning || '');
  }
  function parseMelody(obj) {
    if (!obj || !Array.isArray(obj.notes)) return null;
    var notes = [];
    obj.notes.slice(0, 40).forEach(function (n) {
      if (!n) return;
      var midi = typeof n.midi === 'number' ? Math.round(n.midi) : parseNote(n.n || n.note || n.pitch);
      var beats = clamp(parseFloat(n.beats || n.b || n.dur || 1) || 1, 0.25, 4);
      if (midi != null && midi >= 43 && midi <= 84) notes.push([midi, beats, String(n.lyric || n.l || n.syllable || '').slice(0, 8)]);
    });
    return notes.length >= 3 ? { title: String(obj.title || 'Coach warm-up').slice(0, 60), notes: notes } : null;
  }

  var core = { freqToMidi: freqToMidi, midiToFreq: midiToFreq, noteName: noteName, parseNote: parseNote, median: median, detectPitch: detectPitch,
    centsErr: centsErr, scoreMelody: scoreMelody, segmentNotes: segmentNotes, estimateKey: estimateKey, reviewFreeSing: reviewFreeSing,
    normWord: normWord, alignWords: alignWords, speechMetrics: speechMetrics, speakScore: speakScore, extractJson: extractJson,
    extractContent: extractContent, parseMelody: parseMelody, isFiller: isFiller, wordSim: wordSim };
  root.VG = { core: core };
  if (typeof module !== 'undefined' && module.exports) module.exports = core;
  if (typeof document === 'undefined') return;

  /* ===== App ===== */
  var GEN = 'https://gen.pollinations.ai', ENTER = 'https://enter.pollinations.ai';
  var KEY_STORE = 'vg_pollen_key', STATE_STORE = 'vg_oauth_state', PREF_STORE = 'vg_prefs';
  var TEXT_MODELS = ['openai/gpt-5.4-nano', 'openai/gpt-5-nano', 'deepseek/deepseek-v4.1-flash'];
  var STT_MODEL = 'openai/whisper-large-v3', TTS_MODEL = 'openai/tts-1';
  var $ = function (id) { return document.getElementById(id); };
  var auth = { key: null, el: null };

  var LANGS = [['en', 'English'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['it', 'Italiano'], ['pt', 'Português'], ['nl', 'Nederlands']];
  var DRILLS = {
    en: [
      ['Tongue twister: sea shells', 'She sells sea shells by the sea shore, and the shells she sells are sea shells for sure.', 'S and SH contrast'],
      ['Tongue twister: thin things', 'Three thin thinkers thought through thirty thorny theories on Thursday.', 'TH sounds'],
      ['Presentation opener', 'Good morning, everyone. In the next ten minutes I will show you why our numbers grew, what almost went wrong, and what we should do next.', 'Pace and pauses'],
      ['News reader', 'Heavy rain is expected across the region tonight, with strong winds along the coast and possible delays for early morning travellers.', 'Clear, steady delivery'],
      ['Job interview answer', 'My biggest strength is that I stay calm under pressure. Last year, when our launch slipped, I rebuilt the plan in a weekend and we shipped on time.', 'Confidence, no fillers'],
      ['Free answer (no script)', '', 'Talk for 30 to 60 seconds: describe the best meal you have ever had, and why.']
    ],
    es: [['Trabalenguas', 'Tres tristes tigres tragaban trigo en un trigal en tres tristes trastos.', 'La R y la TR'],
      ['En el café', 'Buenos días. Quería un café con leche y una tostada con tomate, por favor. ¿Cuánto es?', 'Ritmo natural'],
      ['Respuesta libre', '', 'Habla 30 a 60 segundos: ¿qué hiciste el fin de semana pasado?']],
    fr: [['Virelangue', 'Un chasseur sachant chasser doit savoir chasser sans son chien.', 'S et CH'],
      ['À la boulangerie', 'Bonjour madame, je voudrais une baguette bien cuite et deux croissants, s\'il vous plaît.', 'Liaisons et nasales'],
      ['Réponse libre', '', 'Parlez 30 à 60 secondes : décrivez votre ville préférée.']],
    de: [['Zungenbrecher', 'Fischers Fritz fischt frische Fische, frische Fische fischt Fischers Fritz.', 'F und SCH'],
      ['Am Bahnhof', 'Entschuldigung, wann fährt der nächste Zug nach München, und von welchem Gleis?', 'Satzmelodie'],
      ['Freie Antwort', '', 'Sprechen Sie 30 bis 60 Sekunden: Was ist Ihr Lieblingsessen und warum?']],
    it: [['Scioglilingua', 'Trentatré trentini entrarono a Trento, tutti e trentatré trotterellando.', 'TR e doppie'],
      ['Al ristorante', 'Buonasera, avete un tavolo per due? Vorremmo sederci vicino alla finestra.', 'Intonazione'],
      ['Risposta libera', '', 'Parla per 30-60 secondi: racconta il tuo viaggio più bello.']],
    pt: [['Trava-língua', 'O rato roeu a roupa do rei de Roma, e a rainha com raiva resolveu remendar.', 'O R forte'],
      ['Na padaria', 'Bom dia! Eu queria dois pães de queijo e um café pequeno, por favor.', 'Vogais nasais'],
      ['Resposta livre', '', 'Fale de 30 a 60 segundos: qual é o seu lugar favorito e por quê?']],
    nl: [['Tongbreker', 'De kat krabt de krullen van de trap, en de kater krabt mee.', 'K en R'],
      ['Bij de bakker', 'Goedemorgen, mag ik een volkorenbrood en twee krentenbollen, alstublieft?', 'G en UI klanken'],
      ['Vrij antwoord', '', 'Spreek 30 tot 60 seconden: wat doe je graag in het weekend?']]
  };
  // Melodies written for an alto voice with tonic C4. [midi, beats, lyric]
  var SONGS = [
    ['Major scale: do re mi', [[60, 1, 'do'], [62, 1, 're'], [64, 1, 'mi'], [65, 1, 'fa'], [67, 1, 'sol'], [69, 1, 'la'], [71, 1, 'ti'], [72, 2, 'do'], [71, 1, 'ti'], [69, 1, 'la'], [67, 1, 'sol'], [65, 1, 'fa'], [64, 1, 'mi'], [62, 1, 're'], [60, 2, 'do']]],
    ['Five-note warm-up (ma)', [[60, 1, 'ma'], [62, 1, 'ma'], [64, 1, 'ma'], [65, 1, 'ma'], [67, 2, 'ma'], [65, 1, 'ma'], [64, 1, 'ma'], [62, 1, 'ma'], [60, 2, 'ma'], [62, 1, 'ma'], [64, 1, 'ma'], [65, 1, 'ma'], [67, 1, 'ma'], [69, 2, 'ma'], [67, 1, 'ma'], [65, 1, 'ma'], [64, 1, 'ma'], [62, 2, 'ma']]],
    ['Arpeggio 1-3-5-8', [[60, 1, 'ah'], [64, 1, 'ah'], [67, 1, 'ah'], [72, 2, 'ah'], [67, 1, 'ah'], [64, 1, 'ah'], [60, 2, 'ah'], [62, 1, 'ah'], [65, 1, 'ah'], [69, 1, 'ah'], [74, 2, 'ah'], [69, 1, 'ah'], [65, 1, 'ah'], [62, 2, 'ah']]],
    ['Twinkle Twinkle Little Star', [[60, 1, 'Twin'], [60, 1, 'kle'], [67, 1, 'twin'], [67, 1, 'kle'], [69, 1, 'lit'], [69, 1, 'tle'], [67, 2, 'star'], [65, 1, 'how'], [65, 1, 'I'], [64, 1, 'won'], [64, 1, 'der'], [62, 1, 'what'], [62, 1, 'you'], [60, 2, 'are']]],
    ['Ode to Joy', [[64, 1, 'Joy'], [64, 1, 'ful'], [65, 1, 'joy'], [67, 1, 'ful'], [67, 1, 'we'], [65, 1, 'a'], [64, 1, 'dore'], [62, 1, 'thee'], [60, 1, 'God'], [60, 1, 'of'], [62, 1, 'glo'], [64, 1, 'ry'], [64, 1.5, 'Lord'], [62, 0.5, 'of'], [62, 2, 'love']]],
    ['Happy Birthday', [[55, 0.75, 'Hap'], [55, 0.25, 'py'], [57, 1, 'birth'], [55, 1, 'day'], [60, 1, 'to'], [59, 2, 'you'], [55, 0.75, 'hap'], [55, 0.25, 'py'], [57, 1, 'birth'], [55, 1, 'day'], [62, 1, 'to'], [60, 2, 'you']]],
    ['Amazing Grace', [[55, 1, 'A'], [60, 2, 'ma'], [64, 0.5, 'zing'], [60, 0.5, ''], [64, 2, 'grace'], [62, 1, 'how'], [60, 2, 'sweet'], [57, 1, 'the'], [55, 2, 'sound']]]
  ];
  var SCENES = [
    ['Café order', 'You are a friendly barista at a busy café. Greet the customer, take their order, ask one follow-up (size, milk, to stay or go) and tell them the price.', null],
    ['Job interview', 'You are a warm but probing interviewer for a job the learner wants. Ask one question at a time, follow up on vague answers, and keep it realistic.', 'en'],
    ['Small talk at a party', 'You are a curious guest at a house party who has just met the learner. Make small talk, share a little about yourself and ask questions back.', null],
    ['Doctor\'s appointment', 'You are a family doctor. The learner is your patient describing a problem. Ask about symptoms and how long, then give simple advice.', null],
    ['Pitch practice', 'You are a skeptical but fair investor. The learner pitches an idea. Ask sharp questions about customers, money and competition.', 'en'],
    ['Custom…', '', null]
  ];

  var prefs = {}; try { prefs = JSON.parse(localStorage.getItem(PREF_STORE) || '{}') || {}; } catch (e) { prefs = {}; }
  function savePref(k, v) { prefs[k] = v; try { localStorage.setItem(PREF_STORE, JSON.stringify(prefs)); } catch (e) {} }

  /* ---------- auth (Pollinations Pay / BYOP) ---------- */
  function appKey() { var m = document.querySelector('meta[name="pollinations-app-key"]'); var v = m && m.content ? m.content.trim() : ''; return /^pk_[A-Za-z0-9_\-]+$/.test(v) ? v : ''; }
  function redirectUri() { return location.origin + location.pathname; }
  function randomToken() { var b = crypto.getRandomValues(new Uint8Array(24)), s = ''; for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function currentKey() { return (auth.el && auth.el.apiKey) || auth.key; }
  function setFallbackKey(k) {
    auth.key = k || null;
    if (k) sessionStorage.setItem(KEY_STORE, k); else sessionStorage.removeItem(KEY_STORE);
    $('fallback-connect').hidden = !!k; $('fallback-disconnect').hidden = !k;
    var st = $('auth-status'); st.hidden = !k; st.textContent = k ? 'Pollen connected' : '';
  }
  function startFragmentConnect() {
    var st = randomToken(); sessionStorage.setItem(STATE_STORE, st);
    var p = new URLSearchParams({ redirect_uri: redirectUri(), state: st, models: 'text,audio,realtime', budget: '5', expiry: '7' });
    if (appKey()) p.set('client_id', appKey());
    location.href = ENTER + '/authorize?' + p;
  }
  function handleFragmentReturn() {
    var h = new URLSearchParams(location.hash.slice(1));
    if (!h.has('api_key') && !h.has('error')) return;
    var expected = sessionStorage.getItem(STATE_STORE); sessionStorage.removeItem(STATE_STORE);
    history.replaceState(null, '', location.pathname + location.search);
    if (h.get('error')) { setMsg('Sign-in was cancelled.', 'err'); return; }
    if (expected && h.get('state') !== expected) return;
    if (/^sk_/.test(h.get('api_key') || '')) setFallbackKey(h.get('api_key'));
  }
  function initAuth() {
    var key = appKey();
    $('fallback-connect').addEventListener('click', startFragmentConnect);
    $('fallback-disconnect').addEventListener('click', function () { setFallbackKey(null); });
    if (key) {
      var el = document.createElement('polli-connect');
      el.setAttribute('app-key', key); el.setAttribute('budget', '5'); el.setAttribute('expiry', '7');
      el.setAttribute('models', 'text,audio,realtime');
      el.addEventListener('change', function () { auth.key = el.apiKey || null; if (auth.key) setMsg(''); });
      $('connect-slot').appendChild(el); auth.el = el;
      Promise.race([customElements.whenDefined('polli-connect'), new Promise(function (_, rej) { setTimeout(rej, 10000); })])
        .then(function () { auth.key = el.apiKey || null; })
        .catch(function () { el.remove(); auth.el = null; setFallbackKey(sessionStorage.getItem(KEY_STORE)); });
    } else setFallbackKey(sessionStorage.getItem(KEY_STORE));
    handleFragmentReturn();
  }
  function needKey() {
    var k = currentKey();
    if (k) return k;
    setMsg('Connect your Pollen first (top right). It opens Pollinations, you approve a small budget, and you come straight back.', 'warn');
    showAuthPrompt('Connect your Pollen to do this. It opens Pollinations, you approve a small budget, and you come straight back.');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return null;
  }

  var WELCOME_STORE = 'vg_seen_welcome';
  function openConnect() {
    document.body.classList.add('auth-nudge');
    clearTimeout(openConnect._t); openConnect._t = setTimeout(function () { document.body.classList.remove('auth-nudge'); }, 4000);
    var el = auth.el;
    if (el) {
      var root = el.shadowRoot;
      var btn = root && (root.querySelector('button') || root.querySelector('[role="button"]') || root.querySelector('a'));
      try { (btn || el).click(); } catch (e) {}
      return;
    }
    $('fallback-connect').hidden = false;
    startFragmentConnect();
  }
  function showAuthPrompt(text) {
    var box = $('auth-prompt'); if (!box) return;
    if (text) $('auth-prompt-text').textContent = text;
    box.hidden = false;
    document.body.classList.add('auth-nudge');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function hideAuthPrompt() { var box = $('auth-prompt'); if (box) box.hidden = true; document.body.classList.remove('auth-nudge'); }
  function showDemoBanner(html) { var b = $('demo-banner'); if (!b) return; b.innerHTML = html || ''; b.hidden = !html; }
  function hideWelcome(remember) { var w = $('welcome'); if (w) w.hidden = true; if (remember) try { localStorage.setItem(WELCOME_STORE, '1'); } catch (e) {} }
  function shouldShowWelcome() {
    var q = new URLSearchParams(location.search);
    if (q.get('welcome') === '0' || q.get('demo')) return false;
    if (location.hash.indexOf('api_key') >= 0) return false;
    if (currentKey() || sessionStorage.getItem(KEY_STORE)) return false;
    try { if (localStorage.getItem(WELCOME_STORE)) return false; } catch (e) {}
    return true;
  }
  function wireWelcome(onDemo) {
    if ($('welcome-demo')) $('welcome-demo').addEventListener('click', function () { hideWelcome(true); onDemo(); });
    if ($('welcome-connect')) $('welcome-connect').addEventListener('click', function () { hideWelcome(true); openConnect(); });
    if ($('welcome-skip')) $('welcome-skip').addEventListener('click', function () { hideWelcome(true); });
    if ($('auth-prompt-go')) $('auth-prompt-go').addEventListener('click', openConnect);
    if ($('auth-prompt-dismiss')) $('auth-prompt-dismiss').addEventListener('click', hideAuthPrompt);
    if (shouldShowWelcome()) $('welcome').hidden = false;
    var demo = new URLSearchParams(location.search).get('demo');
    if (demo) onDemo(demo);
  }


  /* ---------- UI + API helpers ---------- */
  function setMsg(text, kind) { var m = $('msg'); m.textContent = text || ''; m.hidden = !text; m.className = 'msg' + (kind ? ' ' + kind : ''); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function busy(btn, on) { btn.classList.toggle('busy', !!on); btn.disabled = !!on; }
  function fmtTime(s) { s = Math.max(0, Math.floor(s)); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); }
  function describeError(status, body) {
    var code = body && body.error && (body.error.code || body.error.type), msg = body && body.error && body.error.message;
    if (status === 401) return 'Your Pollen connection expired. Connect again.';
    if (status === 402) return 'Out of Pollen or the key budget is used up. Top up or reconnect with a bigger budget.';
    if (status === 403) return 'This key is not allowed to use that model. Reconnect and keep text, audio and realtime ticked.';
    if (status === 429) return 'Rate limited. Wait a few seconds and try again.';
    if (code === 'content_blocked' || status === 422) return 'Blocked by the safety filter.';
    if (status >= 500) return 'The model provider is busy (' + status + '). Try again.';
    return (msg ? String(msg).slice(0, 160) : 'Request failed') + ' (' + status + ')';
  }
  function apiFetch(path, init, ms) {
    var ctrl = new AbortController(), t = setTimeout(function () { ctrl.abort(); }, ms || 60000);
    init = init || {}; init.signal = ctrl.signal;
    return fetch(GEN + path, init).catch(function (e) { throw new Error(e && e.name === 'AbortError' ? 'The request timed out. Try again.' : 'Network error. Check your connection.'); })
      .finally(function () { clearTimeout(t); });
  }
  function readJsonOrThrow(r) {
    return r.text().then(function (t) {
      var j = null; try { j = JSON.parse(t); } catch (e) {}
      if (!r.ok) { var e2 = new Error(describeError(r.status, j)); e2.status = r.status; throw e2; }
      return j;
    });
  }
  function chatJson(system, user, maxTokens) {
    var key = needKey(); if (!key) return Promise.reject(new Error('Connect your Pollen first.'));
    var idx = 0;
    function attempt(minimal) {
      var body = { model: TEXT_MODELS[idx], messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: maxTokens || 900 };
      if (!minimal) { body.response_format = { type: 'json_object' }; body.reasoning_effort = 'low'; }
      return apiFetch('/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60000)
        .then(readJsonOrThrow)
        .then(function (j) { var o = extractJson(extractContent(j)); if (!o) { var e = new Error('The coach replied in an odd format. Try again.'); e.status = 0; throw e; } return o; })
        .catch(function (e) {
          if (e.status === 401 || e.status === 402) throw e;
          if (!minimal && e.status === 400) return attempt(true);
          if (idx < TEXT_MODELS.length - 1) { idx++; return attempt(false); }
          throw e;
        });
    }
    return attempt(false);
  }
  var ttsCache = {}, ttsAudio = null;
  function tts(text, voice) {
    var key = needKey(); if (!key) return Promise.reject(new Error('Connect your Pollen first.'));
    var ck = voice + '|' + text;
    if (ttsCache[ck]) return Promise.resolve(ttsCache[ck]);
    return apiFetch('/v1/audio/speech', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: TTS_MODEL, input: text.slice(0, 1200), voice: voice || 'nova', response_format: 'mp3' }) }, 60000)
      .then(function (r) {
        if (!r.ok) return readJsonOrThrow(r);
        return r.blob().then(function (b) { if (!b.size) throw new Error('The coach voice came back empty.'); var u = URL.createObjectURL(b); ttsCache[ck] = u; return u; });
      });
  }
  function playUrl(u) { if (ttsAudio) ttsAudio.pause(); ttsAudio = new Audio(u); return ttsAudio.play().catch(function () {}); }
  function say(text, voice) { return tts(text, voice).then(playUrl).catch(function (e) { setMsg(e.message, 'err'); }); }

  function transcribe(blob, lang, prompt) {
    var key = needKey(); if (!key) return Promise.reject(new Error('Connect your Pollen first.'));
    var type = blob.type || '', ext = /mp4|aac|m4a/.test(type) ? 'm4a' : (/ogg/.test(type) ? 'ogg' : (/wav/.test(type) ? 'wav' : 'webm'));
    var fd = new FormData();
    fd.append('file', new File([blob], 'take.' + ext, { type: type || 'audio/webm' }));
    fd.append('model', STT_MODEL);
    fd.append('response_format', 'verbose_json');
    fd.append('timestamp_granularities[]', 'word');
    fd.append('timestamp_granularities[]', 'segment');
    if (lang) fd.append('language', lang);
    if (prompt) fd.append('prompt', prompt);
    return apiFetch('/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: fd }, 90000)
      .then(readJsonOrThrow)
      .then(function (j) {
        j = j || {};
        var words = Array.isArray(j.words) ? j.words.map(function (w) { return { word: String(w.word || w.text || '').trim(), start: +w.start, end: +w.end }; }).filter(function (w) { return w.word; }) : [];
        if (!words.length && Array.isArray(j.segments)) {
          j.segments.forEach(function (s) {
            var ws = tokenize(s.text), d = ((+s.end) - (+s.start)) / Math.max(1, ws.length);
            ws.forEach(function (w, i) { words.push({ word: w, start: +s.start + i * d, end: +s.start + (i + 1) * d, approx: true }); });
          });
        }
        if (!words.length) tokenize(j.text).forEach(function (w) { words.push({ word: w }); });
        return { text: String(j.text || '').trim(), words: words, duration: j.duration };
      });
  }
  var FILLER_PROMPT = { en: 'Umm, so, uh, I was like, hmm, you know... Okay. Erm, right.', es: 'Eh, pues, este... o sea, em, vale.', fr: 'Euh, ben, bah... alors, euh, voilà.', de: 'Äh, ähm, also... halt, öh, ja.', it: 'Ehm, cioè, tipo... allora, boh.', pt: 'Hum, tipo, né... então, é.', nl: 'Eh, ehm, nou... zeg maar, ja.' };

  /* ---------- mic + recorder + live pitch ---------- */
  var ac = null;
  function audioCtx() { if (!ac || ac.state === 'closed') ac = new (window.AudioContext || window.webkitAudioContext)(); if (ac.state === 'suspended') ac.resume(); return ac; }
  function pickMime() {
    var c = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    for (var i = 0; i < c.length; i++) if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(c[i])) return c[i];
    return '';
  }
  function startCapture(opts) {
    opts = opts || {};
    var ctx = audioCtx();
    var constraints = { audio: opts.music ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : { echoCancellation: true, noiseSuppression: true } };
    return navigator.mediaDevices.getUserMedia(constraints).then(function (stream) {
      var src = ctx.createMediaStreamSource(stream), an = ctx.createAnalyser();
      an.fftSize = 2048; src.connect(an);
      var buf = new Float32Array(an.fftSize), chunks = [], rec = null, mime = pickMime();
      if (opts.record !== false && window.MediaRecorder) {
        try { rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined); } catch (e) { rec = new MediaRecorder(stream); }
        rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
        rec.start(250);
      }
      var t0 = ctx.currentTime, alive = true;
      var iv = setInterval(function () {
        if (!alive) return;
        an.getFloatTimeDomainData(buf);
        var p = detectPitch(buf, ctx.sampleRate, { gate: opts.music ? 0.01 : 0.012 });
        var rms = 0; for (var i = 0; i < buf.length; i += 4) rms += buf[i] * buf[i]; rms = Math.sqrt(rms / (buf.length / 4));
        var t = ctx.currentTime - t0 - (an.fftSize / ctx.sampleRate) / 2;
        if (opts.onFrame) opts.onFrame({ t: t, midi: p && p.clarity > 0.75 ? freqToMidi(p.freq) : null, rms: rms });
      }, 25);
      return {
        ctx: ctx, t0: t0, stream: stream,
        stop: function () {
          alive = false; clearInterval(iv);
          return new Promise(function (res) {
            function done() { stream.getTracks().forEach(function (tr) { tr.stop(); }); try { src.disconnect(); } catch (e) {} res(chunks.length ? new Blob(chunks, { type: (rec && rec.mimeType) || mime || 'audio/webm' }) : null); }
            if (rec && rec.state !== 'inactive') { rec.onstop = done; rec.stop(); } else done();
          });
        }
      };
    }).catch(function (e) {
      throw new Error(e && e.name === 'NotAllowedError' ? 'Microphone access was blocked. Allow the mic for this site and try again.' : 'Could not open the microphone: ' + (e && e.message || e));
    });
  }
  function meter(el, rms) { el.style.width = Math.min(100, Math.round(Math.sqrt(rms) * 260)) + '%'; }

  /* ---------- coach card ---------- */
  function renderCoach(box, fb, voice, extraHtml) {
    if (!fb) { box.innerHTML = ''; return; }
    var h = '<div class="who">🎙️ Coach' + (fb.speakable ? '<button type="button" class="btn small ghost" data-say="1">🔊 Hear it</button>' : '') + '</div>';
    if (fb.headline) h += '<h4>' + esc(fb.headline) + '</h4>';
    if (fb.wins.length) h += '<b>What worked</b><ul>' + fb.wins.slice(0, 3).map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul>';
    if (fb.fixes.length) h += '<b>Fix next</b><ul>' + fb.fixes.slice(0, 4).map(function (f) {
      var label = f.word || f.where || f.you_said || '', tip = f.tip || f.why || '';
      var better = f.better ? ' → <b>' + esc(f.better) + '</b>' : '';
      var hearTxt = f.say || f.better || f.word || '';
      var hear = hearTxt ? ' <button type="button" class="btn small ghost" data-hear="' + esc(hearTxt) + '" aria-label="Hear it">🔊</button>' : '';
      return '<li>' + (label ? '<b>' + esc(label) + '</b>' + better + ': ' : '') + esc(tip) + hear + '</li>';
    }).join('') + '</ul>';
    if (fb.phrases.length) h += '<b>Phrases to steal</b><ul>' + fb.phrases.slice(0, 4).map(function (p) { return '<li>' + esc(p) + ' <button type="button" class="btn small ghost" data-hear="' + esc(p) + '" aria-label="Hear it">🔊</button></li>'; }).join('') + '</ul>';
    if (fb.next) h += '<p class="next">➡️ ' + esc(fb.next) + '</p>';
    if (extraHtml) h += extraHtml;
    box.innerHTML = h;
    box.querySelectorAll('[data-hear]').forEach(function (b) { b.addEventListener('click', function () { say(b.getAttribute('data-hear'), voice()); }); });
    var sb = box.querySelector('[data-say]'); if (sb) sb.addEventListener('click', function () { say(fb.speakable, voice()); });
  }
  function normFb(o) {
    o = o || {};
    function arr(x) { return Array.isArray(x) ? x : (x ? [x] : []); }
    var fb = { headline: String(o.headline || o.summary || '').slice(0, 200), wins: arr(o.wins || o.strengths).map(String),
      fixes: arr(o.fixes || o.corrections || o.improvements).map(function (f) { return typeof f === 'string' ? { tip: f } : (f || {}); }),
      phrases: arr(o.phrases || o.phrases_to_learn).map(String), next: String(o.next || o.next_drill || o.exercise || o.next_time || '') };
    var f0 = fb.fixes[0], first = f0 ? ((f0.word || f0.where || f0.you_said || '') + (f0.better ? ', say: ' + f0.better : '') + '. ' + (f0.tip || f0.why || '')) : '';
    fb.speakable = [fb.headline, first, fb.next].filter(Boolean).join(' ').slice(0, 600);
    return fb;
  }

  /* ===== SPEAK ===== */
  var sp = { drill: null, cap: null, blob: null, url: null, frames: [], timer: null, timeout: null, list: [] };
  function langName(code) { for (var i = 0; i < LANGS.length; i++) if (LANGS[i][0] === code) return LANGS[i][1]; return code; }
  function fillLangs(sel, val) { sel.innerHTML = LANGS.map(function (l) { return '<option value="' + l[0] + '">' + l[1] + '</option>'; }).join(''); sel.value = val || 'en'; }
  function fillDrills() {
    var lang = $('sp-lang').value, list = (DRILLS[lang] || []).slice();
    if (sp.custom && sp.custom.lang === lang) list.unshift(['✨ ' + sp.custom.title, sp.custom.text, sp.custom.focus]);
    $('sp-drill').innerHTML = list.map(function (d, i) { return '<option value="' + i + '">' + esc(d[0]) + '</option>'; }).join('');
    sp.list = list; pickDrill(0);
  }
  function pickDrill(i) {
    var d = sp.list[i] || sp.list[0]; sp.drill = { title: d[0], text: d[1], focus: d[2] };
    var t = $('sp-target');
    if (d[1]) { t.innerHTML = tokenize(d[1]).map(function (w) { return '<span class="tw">' + esc(w) + '</span>'; }).join(' '); $('sp-hint').textContent = 'Focus: ' + d[2] + '. Read it aloud at a natural pace.'; }
    else { t.innerHTML = '<em>' + esc(d[2]) + '</em>'; $('sp-hint').textContent = 'No script: the coach transcribes what you say and checks grammar, word choice, pace and fillers.'; }
    $('sp-hear').disabled = !d[1];
  }
  function genDrill() {
    var btn = $('sp-gen'), lang = $('sp-lang').value, topic = $('sp-topic').value.trim() || 'everyday conversation', level = $('sp-level').value;
    if (!needKey()) return;
    busy(btn, true);
    chatJson('You write short read-aloud speaking drills for language learners and public speakers. Reply with JSON only: {"title": "2-5 words", "text": "the drill, 20-45 words, one paragraph, natural spoken ' + langName(lang) + '", "focus": "the sound or skill it trains, max 6 words"}. Keep it PG and fun.',
      'Language: ' + langName(lang) + ' (' + lang + '). Level: ' + level + '. Topic or skill: ' + topic + '.', 400)
      .then(function (o) {
        var text = String(o.text || '').replace(/\s+/g, ' ').trim();
        if (tokenize(text).length < 5) throw new Error('The coach wrote an empty drill. Try again.');
        sp.custom = { lang: lang, title: String(o.title || 'Coach drill').slice(0, 40), text: text.slice(0, 400), focus: String(o.focus || topic).slice(0, 60) };
        fillDrills(); setMsg('');
      })
      .catch(function (e) { setMsg(e.message, 'err'); })
      .finally(function () { busy(btn, false); });
  }
  function hearDrill() {
    if (!sp.drill || !sp.drill.text) return;
    var b = $('sp-hear'); busy(b, true);
    tts(sp.drill.text, $('sp-voice').value).then(playUrl).catch(function (e) { setMsg(e.message, 'err'); }).finally(function () { busy(b, false); });
  }
  function toggleSpeakRec() {
    var btn = $('sp-rec');
    if (sp.cap) { stopSpeakRec(); return; }
    if (sp.starting || !needKey()) return;
    setMsg(''); sp.frames = []; sp.starting = true;
    startCapture({ onFrame: function (f) { meter($('sp-meter'), f.rms); if (f.midi != null && f.rms > 0.02) sp.frames.push(f); } })
      .then(function (cap) {
        sp.cap = cap; btn.classList.add('on'); btn.querySelector('.lbl').textContent = 'Stop';
        var t0 = performance.now(); sp.t0 = t0;
        sp.timer = setInterval(function () { $('sp-timer').textContent = fmtTime((performance.now() - t0) / 1000); }, 250);
        sp.timeout = setTimeout(stopSpeakRec, 90000);
      })
      .catch(function (e) { setMsg(e.message, 'err'); })
      .finally(function () { sp.starting = false; });
  }
  function stopSpeakRec() {
    var btn = $('sp-rec'), cap = sp.cap; if (!cap) return;
    sp.cap = null; clearInterval(sp.timer); clearTimeout(sp.timeout);
    btn.classList.remove('on'); btn.querySelector('.lbl').textContent = 'Record my take'; meter($('sp-meter'), 0);
    cap.stop().then(function (blob) {
      if (!blob || !blob.size || performance.now() - sp.t0 < 1200) { setMsg('That take was too short. Record a little longer.', 'warn'); return; }
      sp.blob = blob; if (sp.url) URL.revokeObjectURL(sp.url); sp.url = URL.createObjectURL(blob);
      analyzeSpeech();
    });
  }
  function setScore(el, v) { el.style.setProperty('--p', v == null ? 0 : v); el.innerHTML = '<span>' + (v == null ? '…' : v) + '</span>'; }
  function stat(label, value, cls) { return '<div class="stat ' + (cls || '') + '"><b>' + esc(value) + '</b><span>' + esc(label) + '</span></div>'; }
  function analyzeSpeech() {
    var lang = $('sp-lang').value, drill = sp.drill, btn = $('sp-rec');
    busy(btn, true);
    $('sp-result').hidden = false; $('sp-take').src = sp.url;
    $('sp-headline').textContent = 'Listening to your take…'; $('sp-sub').textContent = 'Transcribing with word timestamps';
    $('sp-words').innerHTML = ''; $('sp-stats').innerHTML = ''; $('sp-coach').innerHTML = ''; setScore($('sp-score'), null);
    transcribe(sp.blob, lang, FILLER_PROMPT[lang]).then(function (tr) {
      if (!tr.words.length) throw new Error('I could not hear any words. Check your mic and try again.');
      var ops = drill.text ? alignWords(drill.text, tr.words, lang) : null;
      var n = drill.text ? tokenize(drill.text).filter(function (w) { return normWord(w, lang); }).length : 0;
      var m = speechMetrics(tr.words, ops, n, lang, sp.frames);
      renderSpeech(ops, tr, m, speakScore(m), lang);
      $('sp-headline').textContent = 'Coach is reviewing…';
      return coachSpeech(drill, tr, ops, m, lang).then(function (fb) {
        $('sp-headline').textContent = fb.headline || localSpeechHeadline(m);
        renderCoach($('sp-coach'), fb, function () { return $('sp-voice').value; });
        if ($('sp-speak-fb').checked && fb.speakable) say(fb.speakable, $('sp-voice').value);
      }).catch(function (e) { $('sp-headline').textContent = localSpeechHeadline(m); setMsg('Coach feedback failed: ' + e.message, 'err'); });
    }).catch(function (e) { $('sp-headline').textContent = 'Could not analyse that take'; $('sp-sub').textContent = e.message; setMsg(e.message, 'err'); })
      .finally(function () { busy(btn, false); });
  }
  function localSpeechHeadline(m) {
    if (m.accuracy != null && m.accuracy < 70) return 'Some words got lost. Slow down and land each one.';
    if (m.fillers > 2) return 'Clear take. Now cut the fillers.';
    if (m.wpm && m.wpm > 185) return 'Accurate, but rushed. Breathe between phrases.';
    return 'Solid take. Keep the energy and try a harder drill.';
  }
  function opTitle(o) {
    return { ok: 'Said right. Tap to hear yourself.', near: 'Close: heard "' + o.heard + '". Tap: you, then the coach.', sub: 'Heard "' + o.heard + '" instead. Tap: you, then the coach.',
      miss: 'Missed. Tap to hear the coach say it.', extra: 'Extra word, not in the drill.', filler: 'Filler word.' }[o.op] || '';
  }
  function renderSpeech(ops, tr, m, score, lang) {
    setScore($('sp-score'), score);
    var s = '';
    if (m.accuracy != null) s += stat('words right', m.accuracy + '%', m.accuracy >= 90 ? 'good' : (m.accuracy >= 70 ? 'warn' : 'bad'));
    if (m.wpm != null) s += stat('words / min', m.wpm, m.wpm > 185 || m.wpm < 95 ? 'warn' : 'good');
    s += stat('fillers', m.fillers, m.fillers ? 'warn' : 'good');
    s += stat('pauses over 0.6 s', m.pauses + (m.longestPause ? ' (max ' + m.longestPause + 's)' : ''), m.pauses > 3 ? 'warn' : '');
    if (m.intonation) s += stat('intonation', m.intonation, m.pitchRange < 1.4 ? 'warn' : 'good');
    $('sp-stats').innerHTML = s;
    $('sp-sub').textContent = tr.text ? '“' + tr.text.slice(0, 220) + (tr.text.length > 220 ? '…”' : '”') : '';
    var words = tr.words, html = '', pauseAfter = {};
    m.pauseList.forEach(function (p) { pauseAfter[p.hi] = p.gap; });
    if (ops) {
      ops.forEach(function (o, k) {
        var label = o.op === 'extra' || o.op === 'filler' ? o.heard : o.target;
        var inner = esc(label) + ((o.op === 'sub' || o.op === 'near') ? '<em>' + esc(o.heard) + '</em>' : '');
        html += '<span class="w ' + (o.op === 'near' ? 'sub' : o.op) + '" data-k="' + k + '" title="' + esc(opTitle(o)) + '">' + inner + '</span>';
        if (o.hi != null && pauseAfter[o.hi]) html += '<span class="w filler" title="pause">⏸ ' + pauseAfter[o.hi] + 's</span>';
      });
    } else {
      words.forEach(function (w, i) {
        html += '<span class="w ' + (isFiller(normWord(w.word, lang), lang) ? 'filler' : 'ok') + '" data-i="' + i + '">' + esc(w.word) + '</span>';
        if (pauseAfter[i]) html += '<span class="w filler" title="pause">⏸ ' + pauseAfter[i] + 's</span>';
      });
    }
    var box = $('sp-words'); box.innerHTML = html;
    box.onclick = function (e) {
      var el = e.target.closest('.w'); if (!el) return;
      var w = null, target = null;
      if (el.hasAttribute('data-k')) { var o = ops[+el.getAttribute('data-k')]; if (o.hi != null) w = words[o.hi]; if (o.op !== 'ok') target = o.target; }
      else if (el.hasAttribute('data-i')) w = words[+el.getAttribute('data-i')];
      if (w && typeof w.start === 'number' && !isNaN(w.start)) playSlice($('sp-take'), w.start, w.end, target ? function () { say(target, $('sp-voice').value); } : null);
      else if (target) say(target, $('sp-voice').value);
    };
  }
  function playSlice(audio, a, b, then) {
    if (audio._tick) audio.removeEventListener('timeupdate', audio._tick);
    audio.currentTime = Math.max(0, a - 0.06); audio.play().catch(function () {});
    var stopAt = (b || a + 0.6) + 0.12;
    audio._tick = function tick() { if (audio.currentTime >= stopAt || audio.paused) { audio.pause(); audio.removeEventListener('timeupdate', tick); audio._tick = null; if (then) setTimeout(then, 250); } };
    audio.addEventListener('timeupdate', audio._tick);
  }
  function coachSpeech(drill, tr, ops, m, lang) {
    var issues = ops ? ops.filter(function (o) { return o.op !== 'ok'; }).slice(0, 25).map(function (o) {
      return o.op === 'miss' ? 'MISSED "' + o.target + '"' : (o.op === 'extra' ? 'EXTRA "' + o.heard + '"' : (o.op === 'filler' ? 'FILLER "' + o.heard + '"' : 'SAID "' + o.heard + '" FOR "' + o.target + '"'));
    }) : [];
    var sys = 'You are Voice Gym\'s speaking coach: warm, specific, never generic. The learner practises ' + langName(lang) + '. ' +
      'Speech-to-text can mishear accents, so treat SAID X FOR Y as a pronunciation clue when X sounds like Y. ' +
      'Write the feedback in English' + (lang === 'en' ? '' : ', quoting ' + langName(lang) + ' words') + '. ' +
      'Reply with JSON only: {"headline": "one encouraging sentence naming the main takeaway", "wins": ["1-2 concrete things done well"], ' +
      '"fixes": [{"word": "the word or phrase", "tip": "how to say it better: mouth position, stress, rhythm, or a grammar fix", "say": "the correct word or phrase to hear"}], ' +
      '"next": "one short drill to do right now"}. At most 3 fixes, ordered by impact.';
    var u = (drill.text ? 'Drill (' + drill.focus + '): ' + drill.text : 'Free answer to: ' + drill.focus + '. Put grammar or unnatural phrasing in fixes (word = what they said, say = the better version).') +
      '\nHeard: ' + tr.text + '\nIssues: ' + (issues.join('; ') || 'none') +
      '\nMetrics: ' + JSON.stringify({ accuracy_pct: m.accuracy, wpm: m.wpm, fillers: m.fillers, pauses_over_0_6s: m.pauses, longest_pause_s: m.longestPause, intonation: m.intonation, pitch_std_semitones: m.pitchRange });
    return chatJson(sys, u, 700).then(normFb);
  }

  /* ===== SING ===== */
  var sg = { cap: null, frames: [], notes: [], mode: 'song', raf: 0, playing: [], view: null, result: null, humAnchor: null, liveT: null };
  function songList() { var l = SONGS.slice(); if (sg.custom) l.unshift(['✨ ' + sg.custom.title, sg.custom.notes]); return l; }
  function fillSongs() { var l = songList(); $('sg-song').innerHTML = l.map(function (s, i) { return '<option value="' + i + '">' + esc(s[0]) + '</option>'; }).join(''); }
  function transposeFor(raw) {
    var r = $('sg-range').value;
    if (r === 'hum' && sg.humAnchor != null) return Math.round(sg.humAnchor - median(raw.map(function (n) { return n[0]; })));
    return parseInt(r, 10) || 0;
  }
  function buildNotes() {
    var l = songList(), s = l[+$('sg-song').value] || l[0], beat = 60 / +$('sg-bpm').value, tr = transposeFor(s[1]), t = 0;
    sg.title = s[0];
    sg.notes = s[1].map(function (n) { var o = { midi: n[0] + tr, start: t, dur: n[1] * beat * 0.94, lyric: n[2] }; t += n[1] * beat; return o; });
    sg.beat = beat; sg.songLen = t; sg.mode = 'song'; sg.frames = []; sg.result = null;
    sg.view = fullView(sg.notes); drawRoll(null);
  }
  function fullView(notes) {
    var ms = notes.map(function (n) { return n.midi; });
    var lo = Math.min.apply(null, ms) - 4, hi = Math.max.apply(null, ms) + 4, last = notes[notes.length - 1];
    return { t0: -0.3, t1: Math.max(4, last.start + last.dur + 0.4), lo: lo, hi: Math.max(hi, lo + 12) };
  }
  function resizeRoll() {
    var c = $('sg-roll'), dpr = Math.min(2, window.devicePixelRatio || 1), w = c.clientWidth || 1000;
    c.width = Math.round(w * dpr); c.height = Math.round(w * 0.3 * dpr); drawRoll(sg.liveT);
  }
  function roundRect(g, x, y, w, h, r) { r = Math.min(r, w / 2, h / 2); g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
  function targetAt(t) { if (sg.mode !== 'song') return null; for (var i = 0; i < sg.notes.length; i++) { var n = sg.notes[i]; if (t >= n.start && t < n.start + n.dur + 0.05) return n.midi; } return null; }
  function drawRoll(now) {
    var c = $('sg-roll'), g = c.getContext('2d'), W = c.width, H = c.height, v = sg.view; if (!v) return;
    var dpr = W / (c.clientWidth || W), padL = 40 * dpr;
    function X(t) { return padL + (t - v.t0) / (v.t1 - v.t0) * (W - padL); }
    function Y(m) { return H - (m - v.lo) / (v.hi - v.lo) * H; }
    var rowH = H / (v.hi - v.lo);
    g.clearRect(0, 0, W, H); g.fillStyle = '#0b0c1d'; g.fillRect(0, 0, W, H);
    for (var m = Math.floor(v.lo); m <= Math.ceil(v.hi); m++) {
      var pc = ((m % 12) + 12) % 12, black = [1, 3, 6, 8, 10].indexOf(pc) >= 0;
      g.fillStyle = black ? '#0e1026' : '#14173c'; g.fillRect(0, Y(m + 0.5), W, rowH);
      if (pc === 0 || rowH > 13 * dpr) { g.fillStyle = pc === 0 ? '#c8c9ff' : '#6f74b5'; g.font = (10 * dpr) + 'px system-ui'; g.fillText(noteName(m), 4 * dpr, Y(m) + 3.5 * dpr); }
    }
    var res = sg.result && sg.result.notes;
    var COL = { good: '#3ee08f', near: '#ffb547', off: '#ff5d7a', none: '#555b99' };
    sg.notes.forEach(function (n, i) {
      var x0 = X(n.start), x1 = X(n.start + n.dur); if (x1 < 0 || x0 > W) return;
      var y = Y(n.midi), h = Math.max(6 * dpr, rowH * 0.8), r = res && res[i], col = r ? COL[r.cls] : '#7c5cff';
      g.fillStyle = col + '55'; g.strokeStyle = col; g.lineWidth = 1.5 * dpr;
      roundRect(g, x0, y - h / 2, Math.max(3, x1 - x0), h, 5 * dpr); g.fill(); g.stroke();
      if (n.lyric && x1 - x0 > 16 * dpr) { g.fillStyle = '#e8e6ff'; g.font = 'bold ' + (11 * dpr) + 'px system-ui'; g.fillText(n.lyric, x0 + 3 * dpr, y - h / 2 - 4 * dpr); }
    });
    if (sg.freeNotes) sg.freeNotes.forEach(function (n) {
      var x0 = X(n.start), x1 = X(n.start + n.dur), y = Y(n.midi), h = Math.max(6 * dpr, rowH * 0.8);
      g.fillStyle = COL[n.cls] + '33'; g.strokeStyle = COL[n.cls]; g.lineWidth = 1.2 * dpr; roundRect(g, x0, y - h / 2, Math.max(3, x1 - x0), h, 4 * dpr); g.fill(); g.stroke();
    });
    var frames = sg.frames, last = null;
    for (var k = 0; k < frames.length; k++) {
      var f = frames[k]; if (f.midi == null || f.t < v.t0 || f.t > v.t1) { last = null; continue; }
      var tgt = targetAt(f.t), shown = f.midi;
      if (tgt != null) shown = f.midi - 12 * Math.round((f.midi - tgt) / 12);
      var err = tgt != null ? Math.abs(centsErr(f.midi, tgt)) : Math.abs((f.midi - Math.round(f.midi)) * 100);
      var col2 = tgt == null && sg.mode === 'song' ? '#9aa0ff' : (err <= 25 ? '#3ee08f' : (err <= 50 ? '#ffb547' : '#ff5d7a'));
      var x = X(f.t), y2 = Y(shown);
      if (last && f.t - last.t < 0.08) { g.strokeStyle = col2; g.lineWidth = 3 * dpr; g.lineCap = 'round'; g.beginPath(); g.moveTo(last.x, last.y); g.lineTo(x, y2); g.stroke(); }
      else { g.fillStyle = col2; g.beginPath(); g.arc(x, y2, 2 * dpr, 0, 7); g.fill(); }
      last = { x: x, y: y2, t: f.t };
    }
    if (now != null) { g.strokeStyle = '#ffffffaa'; g.lineWidth = 1.5 * dpr; g.beginPath(); g.moveTo(X(now), 0); g.lineTo(X(now), H); g.stroke(); }
    if (!sg.notes.length && !frames.length) { g.fillStyle = '#8d92c9'; g.font = (14 * dpr) + 'px system-ui'; g.fillText('Free sing: your notes appear here', padL + 12 * dpr, H / 2); }
  }
  function tone(ctx, midi, at, dur, vol, type) {
    var o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type || 'triangle'; o.frequency.value = midiToFreq(midi);
    g.gain.setValueAtTime(0, at); g.gain.linearRampToValueAtTime(vol, at + 0.03); g.gain.setValueAtTime(vol, at + Math.max(0.04, dur - 0.06)); g.gain.linearRampToValueAtTime(0, at + dur);
    o.connect(g); g.connect(ctx.destination); o.start(at); o.stop(at + dur + 0.02); sg.playing.push(o); return o;
  }
  function click(ctx, at, accent) { tone(ctx, accent ? 96 : 89, at, 0.05, 0.22, 'square'); }
  function stopTones() { sg.playing.forEach(function (o) { try { o.stop(); } catch (e) {} }); sg.playing = []; }
  function playGuide() {
    if (sg.cap) return;
    stopTones(); buildNotes(); sg.freeNotes = null; $('sg-result').hidden = true;
    var ctx = audioCtx(), t0 = ctx.currentTime + 0.15;
    sg.notes.forEach(function (n) { tone(ctx, n.midi, t0 + n.start, n.dur, 0.22); });
    var startP = performance.now() + 150;
    cancelAnimationFrame(sg.raf);
    (function loop() { var t = (performance.now() - startP) / 1000; sg.liveT = t; drawRoll(t); if (t < sg.songLen + 0.3) sg.raf = requestAnimationFrame(loop); else { sg.liveT = null; drawRoll(null); } })();
  }
  function centsLabel(c) { return (c > 0 ? '+' : '') + Math.round(c) + '¢'; }
  function startSing(mode) {
    if (sg.cap) { finishSing(); return; }
    if (sg.starting) return;
    stopTones(); setMsg(''); $('sg-result').hidden = true; sg.freeNotes = null;
    if (mode === 'song') buildNotes(); else { sg.notes = []; sg.view = { t0: -8, t1: 0.3, lo: 52, hi: 74 }; }
    sg.mode = mode; sg.frames = []; sg.result = null;
    var btn = mode === 'song' ? $('sg-rec') : $('sg-free');
    var countIn = mode === 'song' ? 4 * sg.beat : 0;
    sg.starting = true;
    startCapture({ music: true, record: false, onFrame: function (f) {
      f.t -= countIn; sg.frames.push(f); sg.liveT = f.t;
      $('sg-note').textContent = f.midi != null ? noteName(f.midi) : '–';
      var tgt = targetAt(f.t);
      $('sg-cents').textContent = f.midi == null ? (f.t < 0 ? 'count-in…' : '') : (tgt != null ? centsLabel(centsErr(f.midi, tgt)) + ' vs ' + noteName(tgt) : centsLabel((f.midi - Math.round(f.midi)) * 100));
      if (mode === 'song' && f.t > sg.songLen + 0.6) finishSing();
    } }).then(function (cap) {
      sg.cap = cap; btn.classList.add('on'); btn.querySelector('.lbl').textContent = 'Stop';
      var ctx = cap.ctx, at = ctx.currentTime + 0.05;
      if (mode === 'song') {
        for (var b = 0; b < 4; b++) click(ctx, at + b * sg.beat, b === 0);
        if ($('sg-guide').checked) sg.notes.forEach(function (n) { tone(ctx, n.midi, at + countIn + n.start, n.dur, 0.18); });
        else tone(ctx, sg.notes[0].midi, at + 0.1, Math.min(countIn - 0.3, 1.2), 0.14); // starting pitch during the count-in
      } else sg.freeTimeout = setTimeout(finishSing, 60000);
      cancelAnimationFrame(sg.raf);
      (function loop() {
        if (!sg.cap) return;
        var t = sg.liveT || 0;
        if (mode === 'song') { sg.view.t0 = t - 3; sg.view.t1 = t + 5; }
        else {
          sg.view.t0 = t - 8; sg.view.t1 = t + 0.3;
          var recent = sg.frames.slice(-120).filter(function (f) { return f.midi != null; }).map(function (f) { return f.midi; });
          if (recent.length > 5) { var md = median(recent); sg.view.lo = Math.min(sg.view.lo, Math.floor(md) - 7); sg.view.hi = Math.max(sg.view.hi, Math.ceil(md) + 7); }
        }
        drawRoll(t); sg.raf = requestAnimationFrame(loop);
      })();
    }).catch(function (e) { setMsg(e.message, 'err'); }).finally(function () { sg.starting = false; });
  }
  function finishSing() {
    var cap = sg.cap; if (!cap) return; sg.cap = null; clearTimeout(sg.freeTimeout);
    cancelAnimationFrame(sg.raf); stopTones(); cap.stop();
    $('sg-rec').classList.remove('on'); $('sg-free').classList.remove('on');
    $('sg-rec').querySelector('.lbl').textContent = 'Sing along'; $('sg-free').querySelector('.lbl').textContent = '🎤 Free sing';
    sg.liveT = null;
    var voiced = sg.frames.filter(function (f) { return f.midi != null && f.t >= 0; });
    if (voiced.length < 15) { setMsg('I barely heard any singing. Move closer to the mic and sing out.', 'warn'); drawRoll(null); return; }
    if (sg.mode === 'song') {
      sg.result = scoreMelody(sg.notes, sg.frames); sg.view = fullView(sg.notes); drawRoll(null); renderSongResult(sg.result);
    } else {
      var segs = segmentNotes(voiced), rv = reviewFreeSing(segs);
      if (!segs.length) { setMsg('No sustained notes found. Hold each note a little longer.', 'warn'); drawRoll(null); return; }
      sg.freeNotes = rv.notes;
      var ms = segs.map(function (s) { return s.nearest; });
      sg.view = { t0: voiced[0].t - 0.3, t1: voiced[voiced.length - 1].t + 0.3, lo: Math.min.apply(null, ms) - 4, hi: Math.max.apply(null, ms) + 4 };
      if (sg.view.hi - sg.view.lo < 12) sg.view.hi = sg.view.lo + 12;
      drawRoll(null); renderFreeResult(rv);
    }
  }
  function renderSongResult(r, canned) {
    $('sg-result').hidden = false; setScore($('sg-score'), r.score);
    var off = r.notes.filter(function (n) { return n.cls === 'off'; });
    var offTxt = off.length ? off.length + ' note' + (off.length > 1 ? 's' : '') + ' went off-key (' + off.slice(0, 3).map(function (n) { return (n.lyric || n.name) + ' ' + centsLabel(n.cents); }).join(', ') + ')' : '';
    $('sg-headline').textContent = r.score >= 85 ? (off.length ? 'Nearly perfect: ' + offTxt + '.' : 'Beautifully on pitch.') : (off.length ? offTxt : 'Close: a few notes drifted.');
    $('sg-sub').textContent = sg.title + ' · tendency: ' + (r.tendency === 'centred' ? 'centred' : r.tendency + ' by ' + Math.abs(r.bias) + '¢ on average');
    $('sg-stats').innerHTML = stat('notes in tune', r.inTunePct + '%', r.inTunePct >= 70 ? 'good' : 'warn') + stat('notes sung', r.sungPct + '%', r.sungPct < 80 ? 'warn' : 'good') +
      stat('average drift', centsLabel(r.bias), Math.abs(r.bias) > 25 ? 'warn' : 'good') + stat('wobble', '±' + r.wobble + '¢', r.wobble > 40 ? 'warn' : '') +
      (r.avgLag != null ? stat('note entries', (r.avgLag > 0 ? 'late ' : 'early ') + Math.abs(r.avgLag) + 's', Math.abs(r.avgLag) > 0.15 ? 'warn' : 'good') : '');
    $('sg-notes').innerHTML = r.notes.map(function (n) {
      return '<div class="n ' + n.cls + '" title="' + esc(n.cls === 'none' ? 'Not heard' : 'Sung ' + n.sungName + ', ' + centsLabel(n.cents)) + '"><b>' + esc(n.lyric || n.name) + '</b><small>' + esc(n.name) + '</small><small>' + (n.cls === 'none' ? '—' : centsLabel(n.cents)) + '</small></div>';
    }).join('');
    if (canned) { renderCoach($('sg-coach'), normFb(canned), function () { return $('sp-voice').value; }); return; }
    coachSing({ type: 'melody', title: sg.title, overall: { score: r.score, in_tune_pct: r.inTunePct, sung_pct: r.sungPct, avg_cents: r.bias, wobble_cents: r.wobble, entry_lag_s: r.avgLag },
      notes: r.notes.map(function (n, i) { return (i + 1) + '. ' + (n.lyric || '-') + ' ' + n.name + ' ' + (n.cls === 'none' ? 'not sung' : centsLabel(n.cents).replace('¢', 'c')); }) });
  }
  function renderFreeResult(r) {
    $('sg-result').hidden = false; setScore($('sg-score'), r.score);
    $('sg-headline').textContent = r.key ? 'Sounds like ' + r.key.name + (r.outOfKey ? ', with ' + r.outOfKey + ' note' + (r.outOfKey > 1 ? 's' : '') + ' outside the key' : '. Every note stayed in key.') : 'Free sing';
    $('sg-sub').textContent = 'Free sing · ' + r.notes.length + ' sustained notes · tendency: ' + r.tendency + (r.tendency !== 'centred' ? ' by ' + Math.abs(r.bias) + '¢' : '');
    $('sg-stats').innerHTML = stat('key', r.key ? r.key.name : '?') + stat('notes in tune', r.inTunePct + '%', r.inTunePct >= 70 ? 'good' : 'warn') + stat('outside key', r.outOfKey, r.outOfKey ? 'warn' : 'good') + stat('average drift', centsLabel(r.bias), Math.abs(r.bias) > 25 ? 'warn' : 'good');
    $('sg-notes').innerHTML = r.notes.slice(0, 60).map(function (n) { return '<div class="n ' + n.cls + '"><b>' + esc(n.name) + '</b><small>' + centsLabel(n.cents) + '</small><small>' + (n.inKey ? n.dur.toFixed(1) + 's' : 'out of key') + '</small></div>'; }).join('');
    coachSing({ type: 'free', key: r.key && r.key.name, overall: { score: r.score, in_tune_pct: r.inTunePct, out_of_key: r.outOfKey, avg_cents: r.bias },
      notes: r.notes.slice(0, 40).map(function (n) { return n.name + ' ' + centsLabel(n.cents).replace('¢', 'c') + (n.inKey ? '' : ' OUT-OF-KEY'); }) });
  }
  function coachSing(data) {
    var box = $('sg-coach');
    if (!currentKey()) { box.innerHTML = '<div class="who">🎙️ Coach</div><p>The pitch analysis above is free and ran on your device. Connect Pollen to get the coach\'s written and spoken advice on this take.</p>'; return; }
    box.innerHTML = '<div class="who">🎙️ Coach is listening back…</div>';
    chatJson('You are Voice Gym\'s singing coach: kind, practical, specific. You get measured pitch per note (cents vs the target, folded to the nearest octave; positive = sharp, negative = flat). ' +
      'Name the exact notes or lyrics that went off-key and why that usually happens (big leaps, high notes, running out of breath at phrase ends, tension), and give fixes a singer can try right now. ' +
      'Reply with JSON only: {"headline": "one sentence takeaway", "wins": ["1-2"], "fixes": [{"where": "the note or lyric", "tip": "what to do"}], "next": "one exercise for the next take"}. At most 3 fixes.',
      JSON.stringify(data), 600).then(function (o) {
      var fb = normFb(o); renderCoach(box, fb, function () { return $('sp-voice').value; });
      if ($('sg-speak-fb').checked && fb.speakable) say(fb.speakable, $('sp-voice').value);
    }).catch(function (e) { box.innerHTML = '<div class="who">🎙️ Coach</div><p>' + esc(e.message) + '</p>'; });
  }
  function findRange() {
    if (sg.cap) return;
    var b = $('sg-find'), frames = []; busy(b, true); setMsg('Hum or sing one comfortable note for 3 seconds…', 'ok');
    startCapture({ music: true, record: false, onFrame: function (f) { if (f.midi != null) frames.push(f.midi); $('sg-note').textContent = f.midi != null ? noteName(f.midi) : '–'; } })
      .then(function (cap) {
        setTimeout(function () {
          cap.stop(); busy(b, false);
          if (frames.length < 25) { setMsg('I did not catch a steady note. Try again a bit louder.', 'warn'); return; }
          sg.humAnchor = median(frames);
          var sel = $('sg-range'), opt = sel.querySelector('option[value="hum"]');
          if (!opt) { opt = document.createElement('option'); opt.value = 'hum'; sel.appendChild(opt); }
          opt.textContent = 'From my hum (' + noteName(sg.humAnchor) + ')'; sel.value = 'hum'; savePref('hum', sg.humAnchor); savePref('range', 'hum');
          setMsg('Got it: your comfy note is ' + noteName(sg.humAnchor) + '. Melodies are now centred there.', 'ok'); buildNotes();
        }, 3000);
      }).catch(function (e) { busy(b, false); setMsg(e.message, 'err'); });
  }
  function genWarmup() {
    var b = $('sg-gen'), topic = $('sg-topic').value.trim() || 'a fun 8-bar vocal warm-up';
    if (!needKey()) return;
    busy(b, true);
    chatJson('You compose short vocal warm-ups. Write for an alto voice between G3 and D5 (the app transposes later). Reply with JSON only: {"title": "2-5 words", "notes": [{"n": "C4", "beats": 1, "lyric": "ma"}]} with 8-24 notes, beats 0.5-2, singable steps and leaps.',
      'Warm-up request: ' + topic, 700).then(function (o) {
      var mel = parseMelody(o); if (!mel) throw new Error('The coach wrote an unusable melody. Try again.');
      sg.custom = mel; fillSongs(); $('sg-song').value = '0'; buildNotes(); setMsg('New warm-up ready: ' + mel.title + '. Press ▶ to hear it.', 'ok');
    }).catch(function (e) { setMsg(e.message, 'err'); }).finally(function () { busy(b, false); });
  }

  /* ===== TALK (realtime voice agent) ===== */
  var tk = { ws: null, ctx: null, mic: null, proc: null, src: null, out: null, rec: null, chunks: [], playing: [], playAt: 0, agentLines: [], cur: null, t0: 0, timer: null, turns: 0 };
  function pcm16b64(f32) {
    var bytes = new Uint8Array(f32.length * 2), view = new DataView(bytes.buffer);
    for (var i = 0; i < f32.length; i++) { var s = Math.max(-1, Math.min(1, f32[i])); view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
    var bin = ''; for (var j = 0; j < bytes.length; j += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(j, j + 0x8000));
    return btoa(bin);
  }
  function b64pcm16(b64) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var view = new DataView(bytes.buffer), out = new Float32Array(bytes.byteLength >> 1); for (var k = 0; k < out.length; k++) out[k] = view.getInt16(k * 2, true) / 0x8000; return out;
  }
  function resampleTo24k(input, fromRate) {
    if (fromRate === 24000) return input;
    var ratio = fromRate / 24000, n = Math.floor(input.length / ratio), out = new Float32Array(n);
    for (var i = 0; i < n; i++) { var p = i * ratio, a = Math.floor(p), f = p - a; out[i] = (input[a] || 0) * (1 - f) + (input[a + 1] || 0) * f; }
    return out;
  }
  function bubble(cls, text) { var d = document.createElement('div'); d.className = 'bubble ' + cls; d.textContent = text; $('tk-log').appendChild(d); $('tk-log').scrollTop = 1e9; return d; }
  function tkState(s) { $('tk-state').textContent = s; }
  function sceneInstructions() {
    var sc = SCENES[+$('tk-scene').value] || SCENES[0], lang = $('tk-lang').value, level = $('tk-level').value;
    var role = sc[1] || ($('tk-custom').value.trim() || 'A friendly conversation partner.');
    return 'You are a role-play partner in Voice Gym, a speaking practice app. Role: ' + role + '\n' +
      'Speak only ' + langName(lang) + ', at a ' + level.toLowerCase() + ' learner level (' + (level === 'Beginner' ? 'short simple sentences, slow and clear' : (level === 'Advanced' ? 'natural native speed and idioms' : 'everyday vocabulary, moderate pace')) + '). ' +
      'Keep each reply to 1-3 sentences and end with a question or prompt so the learner keeps talking. ' +
      'If the learner makes a clear mistake, recast it correctly inside your reply in a natural way, never lecture. ' +
      'Stay in role, warm and PG. Start the scene now with a short greeting.';
  }
  function startTalk() {
    if (tk.ws || tk.starting) return;
    var key = needKey(); if (!key) return;
    setMsg(''); $('tk-result').hidden = true; $('tk-log').innerHTML = ''; tk.agentLines = []; tk.turns = 0; tk.chunks = []; tk.cur = null;
    var btn = $('tk-start'); busy(btn, true); tkState('connecting…'); tk.starting = true;
    var ctx = audioCtx(); tk.ctx = ctx;
    tk.out = ctx.createMediaStreamDestination(); $('tk-speaker').srcObject = tk.out.stream; $('tk-speaker').play().catch(function () {});
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }).then(function (mic) {
      tk.mic = mic;
      var model = $('tk-model').value;
      // Browsers cannot set headers on a WebSocket, so the user's own sk_ key goes in ?key= (documented by Pollinations).
      var ws = new WebSocket('wss://gen.pollinations.ai/v1/realtime?model=' + encodeURIComponent(model) + '&key=' + encodeURIComponent(key));
      tk.ws = ws; var opened = false;
      ws.onopen = function () {
        opened = true; tk.starting = false; busy(btn, false); btn.classList.add('on'); btn.querySelector('.lbl').textContent = 'Live'; $('tk-end').disabled = false; tkState('live');
        ws.send(JSON.stringify({ type: 'session.update', session: { type: 'realtime', instructions: sceneInstructions() } }));
        ws.send(JSON.stringify({ type: 'response.create' }));
        bubble('sys', 'Connected to ' + model + '. The agent opens the scene; then just talk. It answers when you pause.');
        var src = ctx.createMediaStreamSource(mic), proc = ctx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = function (e) {
          if (tk.ws !== ws || ws.readyState !== 1) return;
          var ch = e.inputBuffer.getChannelData(0), r = 0; for (var i = 0; i < ch.length; i += 8) r += ch[i] * ch[i];
          meter($('tk-meter'), Math.sqrt(r / (ch.length / 8)));
          ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pcm16b64(resampleTo24k(ch, ctx.sampleRate)) }));
        };
        var mute = ctx.createGain(); mute.gain.value = 0;
        src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
        tk.proc = proc; tk.src = src;
        if (window.MediaRecorder) {
          var mime = pickMime();
          try { tk.rec = new MediaRecorder(mic, mime ? { mimeType: mime } : undefined); } catch (e) { tk.rec = new MediaRecorder(mic); }
          tk.rec.ondataavailable = function (e) { if (e.data && e.data.size) tk.chunks.push(e.data); };
          tk.rec.start(500);
        }
        tk.t0 = performance.now();
        tk.timer = setInterval(function () { var s = (performance.now() - tk.t0) / 1000; tkState('live · ' + fmtTime(s) + ' / 5:00'); if (s > 300) endTalk(); }, 500);
      };
      ws.onmessage = function (m) { if (typeof m.data !== 'string') return; var ev; try { ev = JSON.parse(m.data); } catch (e) { return; } handleRealtime(ev); };
      ws.onclose = function (e) {
        if (!opened) {
          tk.starting = false; busy(btn, false);
          setMsg('The live session could not start' + (e.reason ? ': ' + e.reason : '. Check your Pollen balance and that realtime was allowed when you connected.'), 'err');
          cleanupTalk(); return;
        }
        if (tk.ws === ws) { bubble('sys', 'Session closed' + (e.reason ? ': ' + e.reason : '') + '.'); endTalk(); }
      };
    }).catch(function (e) { tk.starting = false; busy(btn, false); tkState('idle'); setMsg(e && e.name === 'NotAllowedError' ? 'Microphone access was blocked.' : 'Mic error: ' + (e && e.message), 'err'); });
  }
  function stopAgentAudio() { tk.playing.forEach(function (n) { try { n.stop(); } catch (e) {} }); tk.playing = []; tk.playAt = 0; }
  function handleRealtime(ev) {
    var t = ev.type || '';
    if (t === 'response.created') tk.cur = null;
    else if (t === 'response.output_audio_transcript.delta' || t === 'response.audio_transcript.delta' || t === 'response.output_text.delta' || t === 'response.text.delta') {
      if (!tk.cur) { tk.cur = bubble('agent', ''); tk.agentLines.push(''); }
      tk.cur.textContent += ev.delta || ''; tk.agentLines[tk.agentLines.length - 1] += ev.delta || ''; $('tk-log').scrollTop = 1e9;
    }
    else if (t === 'response.output_audio.delta' || t === 'response.audio.delta') {
      var ctx = tk.ctx; if (!ctx || !ev.delta) return;
      var s = b64pcm16(ev.delta); if (!s.length) return;
      var buf = ctx.createBuffer(1, s.length, 24000); buf.copyToChannel(s, 0);
      var node = ctx.createBufferSource(); node.buffer = buf; node.connect(tk.out);
      node.onended = function () { var i = tk.playing.indexOf(node); if (i >= 0) tk.playing.splice(i, 1); };
      tk.playing.push(node);
      tk.playAt = Math.max(tk.playAt, ctx.currentTime); node.start(tk.playAt); tk.playAt += buf.duration;
    }
    else if (t === 'input_audio_buffer.speech_started') { stopAgentAudio(); tk.youBubble = bubble('you', '🎙️ you’re speaking…'); }
    else if (t === 'input_audio_buffer.speech_stopped') { tk.turns++; if (tk.youBubble) tk.youBubble.textContent = '🎙️ you spoke (turn ' + tk.turns + ')'; }
    else if (t === 'error') { var msg = (ev.error && ev.error.message) || 'Realtime error'; if (!/no active response|cancel/i.test(msg)) bubble('sys', '⚠️ ' + msg); }
  }
  function cleanupTalk() {
    clearInterval(tk.timer); stopAgentAudio();
    try { if (tk.proc) { tk.proc.onaudioprocess = null; tk.proc.disconnect(); } if (tk.src) tk.src.disconnect(); } catch (e) {}
    if (tk.mic) tk.mic.getTracks().forEach(function (tr) { tr.stop(); });
    var ws = tk.ws; tk.ws = null; if (ws && ws.readyState <= 1) ws.close(1000);
    tk.proc = tk.src = tk.mic = null;
    var btn = $('tk-start'); btn.classList.remove('on'); btn.querySelector('.lbl').textContent = 'Start talking'; $('tk-end').disabled = true; meter($('tk-meter'), 0); tkState('idle');
  }
  function endTalk() {
    if (!tk.ws && !tk.rec) return;
    var rec = tk.rec; tk.rec = null;
    cleanupTalk();
    if (!rec || rec.state === 'inactive') return;
    rec.onstop = function () {
      var blob = tk.chunks.length ? new Blob(tk.chunks, { type: rec.mimeType || 'audio/webm' }) : null;
      if (!blob || !blob.size || !tk.turns) { setMsg('Session ended. Say a few sentences next time to get a review.', 'warn'); return; }
      reviewTalk(blob);
    };
    rec.stop();
  }
  function reviewTalk(blob) {
    var lang = $('tk-lang').value, box = $('tk-coach');
    $('tk-result').hidden = false; $('tk-stats').innerHTML = ''; box.innerHTML = '<div class="who">🎙️ Transcribing your side…</div>';
    transcribe(blob, lang, FILLER_PROMPT[lang]).then(function (tr) {
      var m = speechMetrics(tr.words, null, 0, lang, null);
      $('tk-stats').innerHTML = stat('your turns', tk.turns) + stat('words spoken', m.words) + stat('fillers', m.fillers, m.fillers > 3 ? 'warn' : 'good') + stat('longest pause', m.longestPause + 's', m.longestPause > 3 ? 'warn' : '');
      box.innerHTML = '<div class="who">🎙️ Coach is reviewing…</div>';
      var sc = SCENES[+$('tk-scene').value] || SCENES[0];
      return chatJson('You are Voice Gym\'s conversation coach for ' + langName(lang) + ' learners. You get what the learner said (speech-to-text of the whole session, may contain recognition errors) and what the AI partner said in a role-play. ' +
        'Reply with JSON only: {"headline": "one sentence takeaway", "wins": ["1-2"], "fixes": [{"you_said": "short exact quote", "better": "corrected natural version in ' + langName(lang) + '", "why": "short reason in English"}], "phrases": ["2-3 useful ' + langName(lang) + ' phrases for this scenario"], "next": "what to try next session"}. At most 4 fixes, only real errors.',
        'Scenario: ' + sc[0] + '. Level: ' + $('tk-level').value + '.\nLearner said: ' + (tr.text || '(nothing)') + '\nPartner said: ' + tk.agentLines.join(' | ').slice(0, 3000) + '\nMetrics: ' + JSON.stringify({ fillers: m.fillers, longest_pause_s: m.longestPause, words: m.words }), 900)
        .then(function (o) {
          renderCoach(box, normFb(o), function () { return $('sp-voice').value; }, '<details><summary>What you said (transcript)</summary><p>' + esc(tr.text) + '</p></details>');
        });
    }).catch(function (e) { box.innerHTML = '<div class="who">🎙️ Coach</div><p>' + esc(e.message) + '</p>'; });
  }


  /* ===== no-sign-in sample takes ===== */
  function showSampleSpeak() {
    hideWelcome(true); hideAuthPrompt(); selectTab('speak');
    $('sp-lang').value = 'en'; fillDrills();
    var i, list = sp.list || [];
    for (i = 0; i < list.length; i++) if (/sea shells/i.test(list[i][0] + list[i][1])) { pickDrill(i); $('sp-drill').value = String(i); break; }
    var drill = sp.drill, lang = 'en';
    var heard = 'She sells um sea shelves by the shore and the shells she sell are sea shells for sure';
    var words = heard.split(' ').map(function (w, i) { return { word: w, start: i * 0.32, end: i * 0.32 + 0.26 }; });
    words[7].start += 0.8; words[7].end += 0.8;
    for (i = 8; i < words.length; i++) { words[i].start += 0.8; words[i].end += 0.8; }
    var ops = alignWords(drill.text, words, lang);
    var n = tokenize(drill.text).filter(function (w) { return normWord(w, lang); }).length;
    var m = speechMetrics(words, ops, n, lang, null);
    var tr = { text: heard, words: words };
    $('sp-result').hidden = false; $('sp-take').removeAttribute('src'); $('sp-take').classList.add('sample');
    renderSpeech(ops, tr, m, speakScore(m), lang);
    var fb = normFb({
      headline: 'Clear take, watch the plural S and the missed “sea”.',
      wins: ['Steady pace, and you kept the rhythm of the twister.', 'You recovered well after the pause mid-line.'],
      fixes: [
        { word: 'shells', better: 'shells', tip: 'You said “shelves”. Finish with a clean L-Z, not V.', say: 'shells' },
        { word: 'sea', better: 'sea', tip: 'The second “sea” was skipped. Tap it and hear the coach say it, then land it slowly.' },
        { word: 'sells', better: 'sells', tip: 'You dropped the S on “sell”. Keep the tongue on the ridge for the full sound.' }
      ],
      next: 'Say “sea shells” five times slowly, then try the take again.'
    });
    $('sp-headline').textContent = fb.headline;
    renderCoach($('sp-coach'), fb, function () { return $('sp-voice').value; });
    showDemoBanner('This is a sample take — no sign-in needed. Word-by-word scoring ran in your browser. <button type="button" class="btn small" id="demo-connect-a">Connect Pollen</button> to record your own and hear the coach.');
    var b = $('demo-connect-a'); if (b) b.addEventListener('click', openConnect);
    $('sp-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function showSampleSing() {
    hideWelcome(true); hideAuthPrompt(); selectTab('sing');
    var l = songList(), idx = 0;
    for (var i = 0; i < l.length; i++) if (/Twinkle/i.test(l[i][0])) idx = i;
    $('sg-song').value = String(idx);
    $('sg-bpm').value = '90'; $('sg-bpm-out').textContent = '90';
    buildNotes();
    var frames = [];
    sg.notes.forEach(function (n, i) {
      var drift = (i === 4 || i === 6) ? 0.7 : (i === 10 ? -0.85 : (i === 11 ? null : 0.04));
      if (drift == null) return;
      for (var t = n.start + 0.05; t < n.start + n.dur - 0.04; t += 0.025) frames.push({ t: t, midi: n.midi + drift });
    });
    sg.frames = frames; sg.result = scoreMelody(sg.notes, frames); sg.view = fullView(sg.notes);
    resizeRoll(); drawRoll(null);
    renderSongResult(sg.result, {
      headline: 'Lovely start. The leap up to “star” went sharp, and one later note was missed.',
      wins: ['The opening “Twinkle twinkle” sat right on pitch.', 'Steady tempo through the first phrase.'],
      fixes: [
        { where: 'star (G)', tip: 'You went about 70 cents sharp. Slide up to it on an “ng”, then open to the vowel.' },
        { where: 'what (D)', tip: 'This note was not heard. Breathe earlier so you are not grabbing for air at the end of the phrase.' }
      ],
      next: 'Hum the 1–5 leap (C to G) slowly three times before singing the lyric.'
    });
    showDemoBanner('This is a sample score. Pitch tracking is free and runs on your device. <button type="button" class="btn small" id="demo-connect-b">Connect Pollen</button> to get the coach on your own take.');
    var b = $('demo-connect-b'); if (b) b.addEventListener('click', openConnect);
    $('sg-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function startDemo(which) {
    if (which === 'sing') showSampleSing();
    else showSampleSpeak();
  }

  /* ===== wiring ===== */
  function selectTab(name) {
    ['speak', 'sing', 'talk'].forEach(function (n) { $('tab-' + n).setAttribute('aria-selected', String(n === name)); $('panel-' + n).hidden = n !== name; });
    savePref('tab', name); if (name === 'sing') setTimeout(resizeRoll, 0);
  }
  function init() {
    initAuth();
    ['speak', 'sing', 'talk'].forEach(function (n) { $('tab-' + n).addEventListener('click', function () { selectTab(n); }); });
    fillLangs($('sp-lang'), prefs.lang || 'en'); fillDrills();
    $('sp-lang').addEventListener('change', function () { savePref('lang', this.value); fillDrills(); });
    $('sp-drill').addEventListener('change', function () { pickDrill(+this.value); });
    if (prefs.voice) $('sp-voice').value = prefs.voice;
    $('sp-voice').addEventListener('change', function () { savePref('voice', this.value); });
    $('sp-gen').addEventListener('click', genDrill);
    $('sp-topic').addEventListener('keydown', function (e) { if (e.key === 'Enter') genDrill(); });
    $('sp-hear').addEventListener('click', hearDrill);
    $('sp-rec').addEventListener('click', toggleSpeakRec);
    fillSongs();
    if (prefs.hum) { sg.humAnchor = prefs.hum; var o = document.createElement('option'); o.value = 'hum'; o.textContent = 'From my hum (' + noteName(prefs.hum) + ')'; $('sg-range').appendChild(o); }
    if (prefs.range) $('sg-range').value = prefs.range;
    $('sg-range').addEventListener('change', function () { savePref('range', this.value); buildNotes(); });
    $('sg-song').addEventListener('change', buildNotes);
    $('sg-bpm').addEventListener('input', function () { $('sg-bpm-out').textContent = this.value; if (!sg.cap) buildNotes(); });
    $('sg-play').addEventListener('click', playGuide);
    $('sg-rec').addEventListener('click', function () { if (sg.cap && sg.mode !== 'song') return; startSing('song'); });
    $('sg-free').addEventListener('click', function () { if (sg.cap && sg.mode !== 'free') return; startSing('free'); });
    $('sg-find').addEventListener('click', findRange);
    $('sg-gen').addEventListener('click', genWarmup);
    $('sg-topic').addEventListener('keydown', function (e) { if (e.key === 'Enter') genWarmup(); });
    window.addEventListener('resize', function () { if (!$('panel-sing').hidden) resizeRoll(); });
    buildNotes();
    $('tk-scene').innerHTML = SCENES.map(function (s, i) { return '<option value="' + i + '">' + esc(s[0]) + '</option>'; }).join('');
    fillLangs($('tk-lang'), prefs.lang || 'en');
    $('tk-scene').addEventListener('change', function () { var s = SCENES[+this.value]; $('tk-custom').hidden = !!s[1]; if (s[2]) $('tk-lang').value = s[2]; });
    $('tk-start').addEventListener('click', startTalk);
    $('tk-end').addEventListener('click', endTalk);
    var q = new URLSearchParams(location.search).get('tab');
    selectTab(q === 'sing' || q === 'talk' || q === 'speak' ? q : (prefs.tab || 'speak'));
    if ($('sp-demo')) $('sp-demo').addEventListener('click', showSampleSpeak);
    if ($('sg-demo')) $('sg-demo').addEventListener('click', showSampleSing);
    wireWelcome(startDemo);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) setMsg('This browser cannot open the microphone here. Use a recent Chrome, Edge, Firefox or Safari over https.', 'err');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})(typeof window !== 'undefined' ? window : globalThis);
