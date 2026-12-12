// Live-Bild von go2rtc über WebRTC, über den Websocket der WebRTC-Camera-Integration
// (/api/webrtc/ws, derselbe wie bei ihrer webrtc-camera-Karte). Home Assistant signiert die
// Adresse; die Seite muss auf der Herkunft von Home Assistant laufen (in HA / in der App),
// am direkten Port von Panalume geht es nicht.
//
// const live = webrtc('doorbird', { ontrack, onstate });  live.stop() beendet es.
//
// Nur Empfang (Bild, und Ton falls der Stream welchen hat). Ton und Sprechen zur DoorBird laufen
// über SIP (lib/sip.js): der go2rtc-Stream darf den DoorBird-Ton nicht belegen.
import { send } from './ha.svelte.js';

export function webrtc(stream, { ontrack, onstate } = {}) {
  let stopped = false;
  let ws, pc;
  const state = (s, problem = '') => !stopped && onstate?.(s, problem);

  function stop() {
    stopped = true;
    try { ws?.close(); } catch {}
    try { pc?.close(); } catch {}
    ws = pc = null;
  }

  (async () => {
    state('connecting');
    let path;
    try {
      // Die Stream-Angabe mitsignieren: Home Assistant prüft auch die Parameter der signierten Adresse.
      const want = { type: 'auth/sign_path', path: '/api/webrtc/ws?url=' + encodeURIComponent(stream) };
      // Mit der Anmeldung der Home-Assistant-Seite um Panalume signieren (der angemeldete Benutzer, wie die
      // webrtc-camera-Karte), sonst über Panalumes eigene Verbindung. Eine vom App-Konto signierte Adresse
      // weist Home Assistant (seit 2026.12) beim Websocket ab.
      let outer = null;
      try { outer = window.top.document.querySelector('home-assistant')?.hass; } catch { outer = null; }
      path = (outer?.callWS ? await outer.callWS(want) : await send(want)).path;
    } catch {
      return state('error', 'Keine Verbindung zur WebRTC-Integration');
    }
    if (stopped) return;
    let conn;
    try {
      conn = pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle', iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    } catch {
      return state('error', 'WebRTC wird hier nicht unterstützt');
    }
    conn.addTransceiver('video', { direction: 'recvonly' });
    conn.addTransceiver('audio', { direction: 'recvonly' });
    const remote = new MediaStream();
    conn.ontrack = (ev) => { remote.addTrack(ev.track); if (!stopped) ontrack?.(remote); };
    conn.onconnectionstatechange = () => {
      if (conn.connectionState === 'connected') state('live');
      else if (conn.connectionState === 'failed') state('error', 'Verbindung zur Kamera fehlgeschlagen (VPN aktiv?)');
    };
    const sock = (ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`));
    const out = (m) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify(m));
    sock.onopen = async () => {
      conn.onicecandidate = (ev) => out({ type: 'webrtc/candidate', value: ev.candidate ? ev.candidate.candidate : '' });
      try {
        const offer = await conn.createOffer();
        await conn.setLocalDescription(offer);
        out({ type: 'webrtc/offer', value: offer.sdp });
      } catch {
        state('error', 'WebRTC wird hier nicht unterstützt');
      }
    };
    sock.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'webrtc/answer') conn.setRemoteDescription({ type: 'answer', sdp: msg.value }).catch((e) => console.warn('webrtc answer', e));
      else if (msg.type === 'webrtc/candidate' && msg.value) conn.addIceCandidate({ candidate: msg.value, sdpMid: '0' }).catch((e) => console.warn('webrtc candidate', e));
      else if (msg.type === 'error') state('error', String(msg.value || 'Fehler vom Kamera-Server'));
    };
    sock.onerror = () => { if (conn.connectionState !== 'connected') state('error', 'Kamera-Server nicht erreichbar'); };
  })();

  return { stop };
}

/** Press a door opener / light: buttons are pressed, locks opened, scripts run, the rest toggled. */
export function pressFor(id) {
  if (!id) return null;
  const dom = id.split('.')[0];
  if (dom === 'button' || dom === 'input_button') return [dom, 'press'];
  if (dom === 'lock') return ['lock', 'open'];
  if (dom === 'script') return ['script', 'turn_on'];
  return ['homeassistant', 'toggle'];
}
