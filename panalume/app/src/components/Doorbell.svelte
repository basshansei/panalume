<script>
  // Doorbell pop-up (see lib/doorbell.svelte.js). Live video and the visitor's voice
  // come over WebRTC from go2rtc through the WebRTC Camera integration's websocket
  // (/api/webrtc/ws, the same one its webrtc-camera card uses). The microphone is
  // asked for when the pop-up opens and stays muted until Sprechen is pressed.
  // WebRTC from Home Assistant's own address only works inside Home Assistant
  // (ingress), not on the direct port.
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { app } from '../lib/config.svelte.js';
  import { states, send, callService } from '../lib/ha.svelte.js';
  import { doorbell, doorbellConfig, openDoorbell, closeDoorbell, doorbellOffHere } from '../lib/doorbell.svelte.js';

  const cfg = $derived(doorbellConfig());

  // ---- ring detection: a new state on the event entity with a matching event type ----
  let lastSeen;
  $effect(() => {
    const d = cfg;
    if (!d?.event) return;
    const s = states.get(d.event);
    if (!s) return;
    // The first state we see is the last ring before this page loaded: not a new one.
    if (lastSeen === undefined || lastSeen.id !== d.event) { lastSeen = { id: d.event, state: s.state }; return; }
    if (s.state === lastSeen.state) return;
    lastSeen = { id: d.event, state: s.state };
    if (['unavailable', 'unknown'].includes(s.state)) return;
    const types = String(d.event_types || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (types.length && !types.includes(s.attributes.event_type)) return;
    if (app.editing || doorbellOffHere()) return;
    openDoorbell('ring');
  });

  // ---- WebRTC ----
  let video = $state();
  let status = $state('idle'); // idle | connecting | live | error
  let problem = $state('');
  let hasMic = $state(false);
  let sound = $state(false);
  let talk = $state(false);
  let ws, pc, mic;
  let gen = 0; // a newer connect or a close makes older async steps give up

  function teardown() {
    gen++;
    try { ws?.close(); } catch {}
    try { pc?.close(); } catch {}
    for (const tr of mic?.getTracks() || []) tr.stop();
    ws = pc = mic = null;
    if (video) video.srcObject = null;
    status = 'idle'; problem = ''; hasMic = false; sound = false; talk = false;
  }

  async function connect(stream) {
    teardown();
    const my = gen;
    status = 'connecting';
    let path;
    try {
      path = (await send({ type: 'auth/sign_path', path: '/api/webrtc/ws' })).path;
    } catch {
      status = 'error'; problem = 'Keine Verbindung zur WebRTC-Integration'; return;
    }
    if (my !== gen) return;
    // Microphone first (send-only, muted until Sprechen), as the webrtc-camera card does.
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      mic = null;
    }
    if (my !== gen) { for (const tr of mic?.getTracks() || []) tr.stop(); mic = null; return; }
    const conn = new RTCPeerConnection({ bundlePolicy: 'max-bundle', iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    pc = conn;
    for (const tr of mic?.getAudioTracks() || []) { tr.enabled = false; conn.addTransceiver(tr, { direction: 'sendonly' }); }
    hasMic = !!mic?.getAudioTracks().length;
    conn.addTransceiver('video', { direction: 'recvonly' });
    conn.addTransceiver('audio', { direction: 'recvonly' });
    const remote = new MediaStream();
    conn.ontrack = (ev) => {
      remote.addTrack(ev.track);
      if (video && video.srcObject !== remote) { video.srcObject = remote; video.play?.().catch(() => {}); }
    };
    conn.onconnectionstatechange = () => {
      if (pc !== conn) return;
      if (conn.connectionState === 'connected') status = 'live';
      else if (conn.connectionState === 'failed') { status = 'error'; problem = 'Verbindung zur Kamera fehlgeschlagen (VPN aktiv?)'; }
    };
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}&url=${encodeURIComponent(stream)}`;
    const sock = new WebSocket(url);
    ws = sock;
    const out = (m) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify(m));
    sock.onopen = async () => {
      conn.onicecandidate = (ev) => out({ type: 'webrtc/candidate', value: ev.candidate ? ev.candidate.candidate : '' });
      try {
        const offer = await conn.createOffer();
        await conn.setLocalDescription(offer);
        out({ type: 'webrtc/offer', value: offer.sdp });
      } catch (e) {
        status = 'error'; problem = 'WebRTC wird hier nicht unterstützt';
      }
    };
    sock.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'webrtc/answer') conn.setRemoteDescription({ type: 'answer', sdp: msg.value }).catch((e) => console.warn('doorbell answer', e));
      else if (msg.type === 'webrtc/candidate' && msg.value) conn.addIceCandidate({ candidate: msg.value, sdpMid: '0' }).catch((e) => console.warn('doorbell candidate', e));
      else if (msg.type === 'error') { status = 'error'; problem = String(msg.value || 'Fehler vom Kamera-Server'); }
    };
    sock.onerror = () => { if (ws === sock && status !== 'live') { status = 'error'; problem = 'Kamera-Server nicht erreichbar'; } };
  }

  // (Re)connect when the pop-up opens or the stream setting changes; nothing else.
  const stream = $derived(cfg?.stream || '');
  const showing = $derived(doorbell.open && !!cfg);
  $effect(() => {
    if (!showing) return;
    const s = stream;
    untrack(() => {
      if (s) connect(s);
      else { status = 'error'; problem = 'Kein Kamera-Stream eingestellt (Bearbeiten → Layout → Doorbell)'; }
    });
    return () => untrack(teardown);
  });

  // ---- sound and talk ----
  function setSound(on) {
    sound = on;
    if (!on) setTalk(false);
    if (video) { video.muted = !on; if (on) video.play?.().catch(() => {}); }
  }
  let talkTimer;
  function setTalk(on) {
    talk = on && hasMic;
    for (const tr of mic?.getAudioTracks() || []) tr.enabled = talk;
    clearTimeout(talkTimer);
    if (talk) {
      if (!sound) setSound(true);
      talkTimer = setTimeout(() => setTalk(false), Math.max(10, Number(cfg?.talk_secs) || 180) * 1000);
    }
  }

  // ---- door and light ----
  function press(id) {
    if (!id) return;
    const dom = id.split('.')[0];
    if (dom === 'button' || dom === 'input_button') callService(dom, 'press', {}, { entity_id: id });
    else if (dom === 'lock') callService('lock', 'open', {}, { entity_id: id });
    else if (dom === 'script') callService('script', 'turn_on', {}, { entity_id: id });
    else callService('homeassistant', 'toggle', {}, { entity_id: id });
  }
  // Two taps to open the door: the first arms the button for a few seconds.
  let armed = $state(false);
  let opened = $state(false);
  let armTimer;
  function openDoor() {
    if (!armed) { armed = true; clearTimeout(armTimer); armTimer = setTimeout(() => (armed = false), 4000); return; }
    armed = false; clearTimeout(armTimer);
    press(cfg.open);
    opened = true;
    setTimeout(() => (opened = false), 3000);
  }

  // ---- closing by itself (a bar counts down; any touch starts it again; not while talking) ----
  let left = $state(1);
  let lastTouch = Date.now();
  const touch = () => (lastTouch = Date.now());
  $effect(() => {
    if (!doorbell.open) return;
    lastTouch = Date.now();
    left = 1;
    const i = setInterval(() => {
      const secs = Math.max(0, Number(cfg?.close_secs) || 0);
      if (!secs) return void (left = 1);
      if (talk) { lastTouch = Date.now(); left = 1; return; }
      left = Math.max(0, 1 - (Date.now() - lastTouch) / (secs * 1000));
      if (left <= 0) close();
    }, 200);
    return () => clearInterval(i);
  });

  function close() {
    setTalk(false);
    closeDoorbell();
  }

  const time = $derived(new Date(doorbell.at || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
</script>

<svelte:window onkeydown={(e) => doorbell.open && e.key === 'Escape' && close()} />

{#if doorbell.open && cfg}
  <div class="door" role="dialog" aria-modal="true" aria-label={cfg.title} onpointerdown={touch}>
    <div class="head">
      <Icon icon="mdi:doorbell-video" size="1.4em" />
      <div class="ttl">{cfg.title}<small>{doorbell.reason === 'ring' ? `Es hat geläutet · ${time}` : 'Live'}</small></div>
      <button class="x" onclick={close} aria-label="Schließen"><Icon icon="mdi:close" size="1.5em" /></button>
    </div>
    {#if Number(cfg.close_secs) > 0}<div class="track"><div class="bar" style:width="{left * 100}%"></div></div>{/if}

    <div class="stage">
      <!-- svelte-ignore a11y_media_has_caption -->
      <video bind:this={video} autoplay playsinline muted></video>
      {#if status !== 'live'}
        <div class="msg">
          {#if status === 'error'}<Icon icon="mdi:video-off-outline" size="2.4em" /><span>{problem}</span>
          {:else}<Icon icon="mdi:loading" size="2.4em" /><span>Verbindung wird aufgebaut…</span>{/if}
        </div>
      {/if}
    </div>

    <div class="btns">
      <button class:on={sound} class="blue" onclick={() => setSound(!sound)}>
        <Icon icon={sound ? 'mdi:volume-high' : 'mdi:volume-off'} size="1.8em" /><span>{sound ? 'Ton an' : 'Ton'}</span>
      </button>
      <button class:on={talk} class="red" disabled={!hasMic} onclick={() => setTalk(!talk)}>
        <Icon icon={talk ? 'mdi:microphone' : 'mdi:microphone-off'} size="1.8em" /><span>{talk ? 'Sprechen aktiv' : hasMic ? 'Sprechen' : 'Kein Mikrofon'}</span>
      </button>
      {#if cfg.light}
        <button class="amber" onclick={() => press(cfg.light)}>
          <Icon icon="mdi:weather-night" size="1.8em" /><span>Nachtlicht</span>
        </button>
      {/if}
      {#if cfg.open}
        <button class="green" class:on={armed || opened} onclick={openDoor}>
          <Icon icon="mdi:door-open" size="1.8em" /><span>{opened ? 'Geöffnet' : armed ? 'Nochmal tippen' : 'Tür öffnen'}</span>
        </button>
      {/if}
    </div>
  </div>
{/if}

<style>
  .door { position: fixed; inset: 0; z-index: 990; display: flex; flex-direction: column; gap: 14px; padding: calc(16px + var(--sa-top, 0px)) calc(16px + var(--sa-right, 0px)) calc(16px + var(--sa-bottom, 0px)) calc(16px + var(--sa-left, 0px));
    background: rgba(8,11,18,.82); backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); color: var(--text, #eef2f8); animation: fade .2s ease; }
  .head { display: flex; align-items: center; gap: 12px; }
  .ttl { flex: 1; font-size: 22px; font-weight: 600; display: flex; flex-direction: column; }
  .ttl small { font-size: 13px; font-weight: 400; color: var(--muted, rgba(238,242,248,.6)); }
  .x { width: 48px; height: 48px; border-radius: 50%; border: 0; background: rgba(255,255,255,.08); color: inherit; display: grid; place-items: center; }
  .track { height: 6px; border-radius: 3px; background: rgba(255,255,255,.08); overflow: hidden; }
  .bar { height: 100%; background: #ff9b9b; border-radius: 3px; transition: width .2s linear; }
  .stage { position: relative; flex: 1; min-height: 0; border-radius: var(--radius, 22px); overflow: hidden; background: #000; border: 1px solid rgba(255,255,255,.08); }
  video { width: 100%; height: 100%; object-fit: contain; display: block; }
  .msg { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; color: rgba(255,255,255,.7); text-align: center; padding: 20px; }
  .btns { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }
  .btns button { min-height: 72px; border-radius: 18px; border: 1px solid rgba(255,255,255,.08); background: rgba(255,255,255,.06); color: inherit; font: inherit; font-size: 16px; font-weight: 500;
    display: flex; align-items: center; justify-content: center; gap: 10px; -webkit-tap-highlight-color: transparent; user-select: none; transition: background .15s; }
  .btns button:disabled { opacity: .4; }
  .blue { --c: #4f8bff; } .red { --c: #ff5a5a; } .amber { --c: #ffc861; } .green { --c: #5bd88f; }
  .btns button :global(svg) { color: var(--c); }
  .btns button.on { background: var(--c); color: #0b0f17; }
  .btns button.on :global(svg) { color: #0b0f17; }
  @keyframes fade { from { opacity: 0; } }
</style>
