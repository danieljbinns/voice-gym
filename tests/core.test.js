const C = require('../script.js');
const assert = require('assert');
// pitch
for (const f of [98, 196, 261.63, 440, 880]) {
  const sr = 48000, n = 2048, b = new Float32Array(n);
  for (let i = 0; i < n; i++) b[i] = 0.3 * Math.sin(2 * Math.PI * f * i / sr) + 0.1 * Math.sin(4 * Math.PI * f * i / sr);
  const p = C.detectPitch(b, sr); assert(p, 'no pitch ' + f);
  const cents = 1200 * Math.log2(p.freq / f); assert(Math.abs(cents) < 5, f + ' off ' + cents);
}
assert.strictEqual(C.detectPitch(new Float32Array(2048), 48000), null);
assert.strictEqual(C.noteName(60), 'C4'); assert.strictEqual(C.parseNote('A4'), 69); assert.strictEqual(C.parseNote('Bb3'), 58);
assert(Math.abs(C.centsErr(48.3, 60) - 30) < 1e-9);
// melody scoring
const notes = [{ midi: 60, start: 0, dur: 0.6 }, { midi: 64, start: 0.66, dur: 0.6 }, { midi: 67, start: 1.32, dur: 0.6 }];
const frames = [];
for (let t = 0; t < 2; t += 0.025) {
  let m = null; if (t < 0.6) m = 60.05; else if (t > 0.7 && t < 1.25) m = 63.4; // 3rd note silent
  frames.push({ t, midi: m });
}
const r = C.scoreMelody(notes, frames);
assert.strictEqual(r.notes[0].cls, 'good'); assert.strictEqual(r.notes[1].cls, 'off'); assert.strictEqual(r.notes[2].cls, 'none');
assert(r.notes[1].cents < -50); console.log('melody', JSON.stringify({ score: r.score, bias: r.bias, tendency: r.tendency, inTune: r.inTunePct }));
// free sing
const ff = []; [[60, 0.5], [62, 0.5], [64, 0.5], [66.1, 0.5], [67, 0.5]].forEach(([m, d], k) => { for (let t = 0; t < d; t += 0.025) ff.push({ t: k * 0.6 + t, midi: m }); ff.push({ t: k * 0.6 + 0.55, midi: null }); });
const segs = C.segmentNotes(ff); assert.strictEqual(segs.length, 5, 'segs ' + segs.length);
const rv = C.reviewFreeSing(segs); console.log('free', rv.key.name, rv.outOfKey, rv.notes.map(n => n.name + n.cls).join(' '));
// alignment
const heard = 'She sells um sea shelves by the shore and the shells she sell are sea shells for sure'.split(' ').map((w, i) => ({ word: w, start: i * 0.3, end: i * 0.3 + 0.25 }));
heard[7].start += 1.0;
const ops = C.alignWords('She sells sea shells by the sea shore, and the shells she sells are sea shells for sure.', heard, 'en');
console.log(ops.map(o => o.op + ':' + (o.target || '') + '/' + (o.heard || '')).join(' '));
const m = C.speechMetrics(heard, ops, 18, 'en', null);
console.log('metrics', JSON.stringify({ acc: m.accuracy, wpm: m.wpm, fillers: m.fillers, pauses: m.pauses, score: C.speakScore(m) }));
assert.strictEqual(m.fillers, 1); assert(ops.some(o => o.op === 'miss' && o.target === 'sea'));
assert(ops.some(o => o.op === 'near' && o.heard === 'shelves'));
// json
assert.deepStrictEqual(C.extractJson('<think>x</think>```json\n{"a": [1,2,],}\n```'), { a: [1, 2] });
const mel = C.parseMelody({ title: 't', notes: [{ n: 'C4', beats: 1 }, { n: 'E4' }, { n: 'G4', beats: 2, lyric: 'la' }, { n: 'Z9' }] });
assert.strictEqual(mel.notes.length, 3);
console.log('ALL OK');
