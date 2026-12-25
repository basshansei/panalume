// Doorbell pop-up: when the doorbell's event entity fires (e.g. a DoorBird "ring"),
// every screen that hasn't turned it off shows a full-screen pop-up with live video
// from go2rtc (WebRTC Camera integration), Ton/Sprechen über einen SIP-Anruf (SIP Core), and buttons to
// open the door or switch on the night light. Set up in Edit → Layout → Doorbell.
import { RING_E } from './ringtone.js';
import { app } from './config.svelte.js';

export const DOORBELL_DEFAULTS = { enabled: false, event: '', event_types: 'ring', stream: '', open: '', light: '', outside_light: 'light.licht_pool_aussen_nord', title: 'Tür', close_secs: 60, talk_secs: 180, talk_lock: 'input_boolean.doorbird_sprechen', sip_ext: '200', ringtone: true, ring_times: 2, ring_volume: 0.6 };

/** The doorbell settings, with defaults filled in (null when it's not set up). */
export function doorbellConfig() {
  const d = app.config?.doorbell;
  if (!d?.enabled) return null;
  return { ...DOORBELL_DEFAULTS, ...d };
}

export const doorbell = $state({ open: false, reason: '', at: 0, over: null });

/** What the open pop-up uses: its settings, with a card's own choices on top. Works
 *  for a pop-up opened from a card even when the ring pop-up itself is switched off. */
export function popupConfig() {
  const over = Object.fromEntries(Object.entries(doorbell.over || {}).filter(([, v]) => v));
  return { ...DOORBELL_DEFAULTS, ...(app.config?.doorbell || {}), ...over };
}

export function openDoorbell(reason = 'manual', over = null) {
  doorbell.reason = reason;
  doorbell.over = over;
  doorbell.at = Date.now();
  doorbell.open = true;
}

// Von außen öffnen (z. B. ein Knopf in einer eingebetteten Seite wie dem Live Dashboard der Haus-Visu):
// window.postMessage({ type: 'panalume-doorbell' }) an die Panalume-Seite oder das Ereignis 'panalume-doorbell' am document.
if (typeof window !== 'undefined') {
  window.addEventListener('message', (e) => { if (e.data?.type === 'panalume-doorbell') openDoorbell('manual'); });
  document.addEventListener('panalume-doorbell', () => openDoorbell('manual'));
}

export function closeDoorbell() {
  doorbell.open = false;
}

// Whether this screen pops up when the bell rings (kept in this browser only),
// e.g. off on the office PC, on for the hall tablet.
const screen = $state({ off: (() => { try { return localStorage.getItem('hd-doorbell-off') === '1'; } catch { return false; } })() });
export const doorbellOffHere = () => screen.off;
export function setDoorbellOffHere(off) {
  screen.off = !!off;
  try { off ? localStorage.setItem('hd-doorbell-off', '1') : localStorage.removeItem('hd-doorbell-off'); } catch {}
}

/** Entities the pop-up reads, so the dashboard subscribes to them. */
export function doorbellEntities() {
  const d = doorbellConfig();
  // dazu die Klingelton-Helfer (Ton, Lautstärke, An/Aus, Zeitplan), damit das Pop-up sie kennt
  return [...(d ? [d.event, d.open, d.light, d.outside_light] : []), popupConfig().outside_light, popupConfig().talk_lock, ...Object.values(RING_E)].filter(Boolean);
}

// Whether the screensaver is covering the dashboard (set by the Screensaver), so live
// pictures can pause.
const saver = $state({ on: false });
export const saverOn = () => saver.on;
export function setSaverOn(on) { saver.on = !!on; }
