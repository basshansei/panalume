// SIP über die Integration „SIP Core“ (Asterisk-App) für das Klingel-Pop-up.
// Panalume läuft als Ingress-Seite in einem iframe der Home-Assistant-Oberfläche. SIP Core
// läuft dort oben (im Fenster von Home Assistant, gleiche Herkunft): ist es noch nicht
// geladen, wird sein Modul einmal in dieses Fenster eingehängt. Der Ton der Gegenseite
// spielt das <audio id="remoteAudio"> von SIP Core oben ab, das Mikrofon holt SIP Core dort.
// Auf dem direkten Port (ohne Home Assistant drumherum) gibt es kein SIP.

const SIP_URL = '/sip_core_files/sip_core.js';

function topWin() {
  try {
    const w = window.top;
    if (w && w !== window && w.document.querySelector('home-assistant')) return w;
  } catch { /* andere Herkunft */ }
  return null;
}

/** Ob SIP hier überhaupt möglich ist (innerhalb von Home Assistant). */
export const sipPossible = () => !!topWin();

/** SIP Core holen (lädt es bei Bedarf); null, wenn nicht möglich. */
export async function getSip() {
  const w = topWin();
  if (!w) return null;
  if (w.sipCore) return w.sipCore;
  if (!w.__panalumeSipLoad) {
    w.__panalumeSipLoad = new Promise((done) => {
      // Dieselbe Adresse wie die Lovelace-Ressource: ein schon geladenes Modul läuft nicht zweimal.
      const s = w.document.createElement('script');
      s.type = 'module';
      s.src = SIP_URL;
      s.onload = s.onerror = () => done();
      w.document.head.appendChild(s);
    });
  }
  await w.__panalumeSipLoad;
  // init() von SIP Core wartet auf Konfiguration und Ingress, danach steht window.sipCore.
  for (let i = 0; i < 50 && !w.sipCore; i++) await new Promise((r) => setTimeout(r, 100));
  return w.sipCore || null;
}

/** Angemeldet? Sonst neu anmelden (z. B. nach dem Aufwachen), höchstens ~8 s warten. */
export async function ensureRegistered(sip) {
  if (!sip) return false;
  try { if (sip.registered) return true; } catch { return false; }
  try { await sip.ensureHassioSession?.(); } catch { /* weiter versuchen */ }
  try { sip.ua?.stop?.(); } catch {}
  try { sip.ua?.start?.(); } catch {}
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (sip.registered) return true;
  }
  return !!sip.registered;
}

/** Das Audio-Element von SIP Core (Ton der Gegenseite). */
export function remoteAudio() {
  return topWin()?.document.getElementById('remoteAudio') || null;
}

/** Auf Änderungen von SIP Core hören; gibt eine Abmelde-Funktion zurück. */
export function onSip(cb) {
  const w = topWin();
  if (!w) return () => {};
  const evs = ['sipcore-update', 'sipcore-call-started', 'sipcore-call-ended'];
  evs.forEach((e) => w.addEventListener(e, cb));
  return () => evs.forEach((e) => w.removeEventListener(e, cb));
}
