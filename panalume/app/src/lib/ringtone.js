// Klingelton für das Klingel-Pop-up, mit WebAudio erzeugt (keine Datei nötig).
// Einstellungen kommen aus Home Assistant (gelten für alle Tablets, in der Visu unter
// System › Einstellungen › Türklingel): input_boolean.klingelton_tablets (an/aus),
// input_select.klingelton_ton (Ton), input_number.klingelton_lautstarke (0–100 %).
// input_boolean.klingelton_tablets_nach_zeitplan: nur innerhalb schedule.gong_zeiten läuten.
// Pro Gerät stumm: localStorage 'haus3d-ring-off' = '1' (Visu: „Dieses Tablet“).
// Gibt es die Helfer nicht, gelten die Doorbell-Einstellungen (ringtone/ring_volume/ring_times).
//
// Browser spielen Ton erst nach einer Berührung der Seite ab: beim ersten Tippen wird der
// Audio-Kontext einmal freigeschaltet (unlockRing). In Fully Kiosk „Autoplay Audio“ erlauben.

export const RING_E = { on: 'input_boolean.klingelton_tablets', tone: 'input_select.klingelton_ton', vol: 'input_number.klingelton_lautstarke', bySched: 'input_boolean.klingelton_tablets_nach_zeitplan', sched: 'schedule.gong_zeiten' };
export const RING_TONES = ['Ding-Dong', 'Gong', 'Glocke', 'Westminster', 'Dreiklang'];

let ctx = null;
let playing = null;

function audio() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { ctx = new AC(); } catch { return null; }
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

/** Beim ersten Tippen den Audio-Kontext freischalten, damit es später ohne Berührung klingt. */
export function unlockRing() {
  const once = () => {
    const a = audio();
    if (a) { const o = a.createOscillator(), g = a.createGain(); g.gain.value = 0; o.connect(g).connect(a.destination); o.start(); o.stop(a.currentTime + 0.01); }
    window.removeEventListener('pointerdown', once, true);
    window.removeEventListener('keydown', once, true);
  };
  window.addEventListener('pointerdown', once, true);
  window.addEventListener('keydown', once, true);
}

// Glocken-ähnlicher Ton: Grundton + Obertöne, schneller Anschlag, Ausklingen
function bell(a, out, freq, at, dur, vol, partials = [[1, 1], [2.76, 0.25], [5.4, 0.08]]) {
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(vol, at + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  g.connect(out);
  const nodes = [g];
  for (const [mul, v] of partials) {
    const o = a.createOscillator(), og = a.createGain();
    o.type = 'sine'; o.frequency.value = freq * mul; og.gain.value = v;
    o.connect(og).connect(g); o.start(at); o.stop(at + dur + 0.05);
    nodes.push(o, og);
  }
  return nodes;
}

const N = { C5: 523.25, D5: 587.33, E5: 659.25, G4: 392.0, G5: 783.99, B4: 493.88, A4: 440, C6: 1046.5 };
// Jede Melodie: [Frequenz, Start (s), Dauer (s)], Länge einer Runde (s), Obertöne
const MELODIES = {
  'Ding-Dong': { len: 2.2, notes: [[N.E5, 0, 1.6], [N.C5, 0.55, 2.0]] },
  'Gong': { len: 3.2, notes: [[196, 0, 3.0], [98, 0, 3.0]], partials: [[1, 1], [2.0, 0.4], [2.92, 0.25], [4.1, 0.12]] },
  'Glocke': { len: 1.4, notes: [[N.C6, 0, 1.2], [N.C6, 0.35, 1.2]], partials: [[1, 1], [2.4, 0.3], [4.2, 0.1]] },
  'Westminster': { len: 3.6, notes: [[N.E5, 0, 1.0], [N.C5, 0.6, 1.0], [N.D5, 1.2, 1.0], [N.G4, 1.8, 1.6]] },
  'Dreiklang': { len: 2.0, notes: [[N.C5, 0, 1.2], [N.E5, 0.25, 1.2], [N.G5, 0.5, 1.5]] },
};

/** Ton spielen. tone = Name aus RING_TONES, times = Runden, volume 0…1. */
export function playRing({ tone = 'Ding-Dong', times = 2, volume = 0.6 } = {}) {
  stopRing();
  const a = audio();
  if (!a) return;
  const m = MELODIES[tone] || MELODIES['Ding-Dong'];
  const v = Math.max(0, Math.min(1, Number(volume))) * 0.5;
  if (!(v > 0)) return;
  const out = a.createGain(); out.gain.value = 1; out.connect(a.destination);
  const t0 = a.currentTime + 0.05, nodes = [out];
  for (let i = 0; i < Math.max(1, Math.min(5, times)); i++)
    for (const [f, s, dur] of m.notes) nodes.push(...bell(a, out, f, t0 + i * m.len + s, dur, v, m.partials));
  playing = nodes;
}

export function stopRing() {
  if (!playing) return;
  for (const n of playing) { try { n.stop?.(); } catch {} try { n.disconnect(); } catch {} }
  playing = null;
}

/** Aktuelle Einstellung aus HA (states = Map entity_id → state) und dem Gerät; null = stumm. */
export function ringSettings(states, cfg = {}) {
  try { if (localStorage.getItem('haus3d-ring-off') === '1') return null; } catch {}
  const on = states?.get?.(RING_E.on), tone = states?.get?.(RING_E.tone), vol = states?.get?.(RING_E.vol);
  if (on) {
    if (on.state !== 'on') return null;
    // „Klingelton Tablets nach Zeitplan“: außerhalb der Gong-Zeiten still (Pop-up kommt trotzdem)
    const bs = states.get(RING_E.bySched), sc = states.get(RING_E.sched);
    if (bs?.state === 'on' && sc && sc.state !== 'on') return null;
    return { tone: tone?.state || 'Ding-Dong', volume: vol ? Number(vol.state) / 100 : 0.6, times: Number(cfg.ring_times) || 2 };
  }
  if (cfg.ringtone === false) return null;
  return { tone: 'Ding-Dong', volume: cfg.ring_volume ?? 0.6, times: Number(cfg.ring_times) || 2 };
}
