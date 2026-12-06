// Live video and sound from go2rtc over WebRTC, through the WebRTC Camera
// integration's websocket (/api/webrtc/ws, the one its webrtc-camera card uses).
// Home Assistant signs the address for us; the page must be on Home Assistant's own
// origin (inside HA / its app), so this doesn't work on Panalume's direct port.
//
// const live = webrtc('doorbird', { mic: true, ontrack, onstate, onmic });
// live.talk(true) unmutes the microphone; live.stop() ends it all.
//
// Go easy on the doorbell: go2rtc shares one connection to the camera between all
// viewers, but the doorbell's talk-back channel opens as soon as a viewer offers a
// microphone. So pictures and sound use a receive-only connection, and talking gets
// its own send-only one (recv: false) for as long as the talk button is on.
import { send } from './ha.svelte.js';

export function webrtc(stream, { mic = false, micStream: given = null, recv = true, ontrack, onstate, onmic } = {}) {
  let stopped = false;
  let ws, pc, micStream;
  const state = (s, problem = '') => !stopped && onstate?.(s, problem);

  function stop() {
    stopped = true;
    try { ws?.close(); } catch {}
    try { pc?.close(); } catch {}
    // Ein von außen gegebenes Mikrofon (bleibt für den nächsten Druck offen) nur stumm schalten, nicht beenden.
    for (const tr of micStream?.getTracks() || []) { if (given) tr.enabled = false; else tr.stop(); }
    ws = pc = micStream = null;
  }

  function talk(on) {
    const tracks = micStream?.getAudioTracks() || [];
    for (const tr of tracks) tr.enabled = !!on;
    return !!on && tracks.length > 0;
  }

  (async () => {
    state('connecting');
    let path;
    try {
      path = (await send({ type: 'auth/sign_path', path: '/api/webrtc/ws' })).path;
    } catch {
      return state('error', 'Keine Verbindung zur WebRTC-Integration');
    }
    if (stopped) return;
    // Microphone first (send-only, muted until talk), as the webrtc-camera card does.
    if (mic && given) micStream = given;
    else if (mic) {
      try { micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); } catch { micStream = null; }
      if (stopped) { for (const tr of micStream?.getTracks() || []) tr.stop(); micStream = null; return; }
    }
    let conn;
    try {
      conn = pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle', iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    } catch {
      return state('error', 'WebRTC wird hier nicht unterstützt');
    }
    for (const tr of micStream?.getAudioTracks() || []) { tr.enabled = false; conn.addTransceiver(tr, { direction: 'sendonly' }); }
    onmic?.(!!micStream?.getAudioTracks().length);
    if (mic && !micStream?.getAudioTracks().length && !recv) { stop(); return; }
    if (recv) {
      conn.addTransceiver('video', { direction: 'recvonly' });
      conn.addTransceiver('audio', { direction: 'recvonly' });
    }
    const remote = new MediaStream();
    conn.ontrack = (ev) => { remote.addTrack(ev.track); if (!stopped) ontrack?.(remote); };
    conn.onconnectionstatechange = () => {
      if (conn.connectionState === 'connected') state('live');
      else if (conn.connectionState === 'failed') state('error', 'Verbindung zur Kamera fehlgeschlagen (VPN aktiv?)');
    };
    const sock = (ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}&url=${encodeURIComponent(stream)}`));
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

  return { stop, talk };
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
