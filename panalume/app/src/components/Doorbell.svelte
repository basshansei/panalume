<script>
  // Doorbell pop-up (see lib/doorbell.svelte.js). Live-Bild über WebRTC von go2rtc (WebRTC Camera,
  // /api/webrtc/ws), nur Video. Ton und Sprechen über einen SIP-Anruf an die DoorBird (SIP Core +
  // Asterisk, lib/sip.js) – go2rtc darf den Ton der DoorBird nicht belegen, sie nimmt nur eine
  // Sprachverbindung an. Beides geht nur innerhalb von Home Assistant (Ingress), nicht am direkten Port.
  import { untrack } from 'svelte';
  import Icon from './Icon.svelte';
  import { app } from '../lib/config.svelte.js';
  import { states, callService } from '../lib/ha.svelte.js';
  import { webrtc, pressFor } from '../lib/webrtc.js';
  import { getSip, ensureRegistered, remoteAudio, onSip, sipPossible } from '../lib/sip.js';
  import { playRing, stopRing, unlockRing, ringSettings } from '../lib/ringtone.js';
  unlockRing();
  // Probe aus der Visu (System › Einstellungen › Türklingel): document-Ereignis 'panalume-ringtest', detail = {tone, volume}
  $effect(() => {
    const f = (e) => { const r = ringSettings(states, popupConfig()) || { tone: 'Ding-Dong', volume: 0.6 }; playRing({ ...r, times: 1, ...(e.detail || {}) }); };
    document.addEventListener('panalume-ringtest', f);
    return () => document.removeEventListener('panalume-ringtest', f);
  });
  import { doorbell, doorbellConfig, popupConfig, openDoorbell, closeDoorbell, doorbellOffHere } from '../lib/doorbell.svelte.js';

  // Ring detection needs the pop-up switched on; an open pop-up (also from a card) uses popupConfig.
  const ringCfg = $derived(doorbellConfig());
  const cfg = $derived(doorbell.open ? popupConfig() : null);

  // ---- ring detection: a new state on the event entity with a matching event type ----
  let lastSeen;
  $effect(() => {
    const d = ringCfg;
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
    // Klingelton am Gerät (Layout → Doorbell → Ringtone)
    { const r = ringSettings(states, d); if (r) playRing(r); }
  });

  // ---- Bild: WebRTC (nur Video) von go2rtc ----
  let video = $state();
  let status = $state('idle'); // idle | connecting | live | error
  let problem = $state('');
  let live = null;

  function connect(stream) {
    live?.stop();
    live = webrtc(stream, {
      onstate: (s, p) => { status = s; problem = p; },
      ontrack: (ms) => { if (video && video.srcObject !== ms) { video.srcObject = ms; video.play?.().catch(() => {}); } },
    });
  }

  // ---- Ton und Sprechen: SIP-Anruf an die DoorBird über SIP Core / Asterisk ----
  // Ein Anruf je Pop-up: „Ton“ oder das erste Drücken von „Sprechen“ ruft an, Schließen legt auf.
  // Wechselsprechen wie in der DoorBird-App: solange Sprechen gehalten wird, ist das Mikrofon
  // offen und der Lautsprecher hier stumm; sonst ist das Mikrofon stumm.
  // Die DoorBird nimmt nur einen Anruf gleichzeitig an (auch die DoorBird-App zählt): ist sie
  // belegt, lehnt sie ab → „Belegt“. Der Schalter talk_lock zeigt den anderen Geräten, dass hier
  // gerade ein Anruf läuft.
  const sipOk = sipPossible();
  let sound = $state(false);
  let talk = $state(false);
  let call = $state('');      // '' | wait | ringing | live
  let callErr = $state('');
  let sip = null, session = null, callToken = 0, mine = false, offSip = null;

  const lockId = $derived(cfg?.talk_lock || '');
  const lockedByOther = $derived(!!lockId && states.get(lockId)?.state === 'on' && !mine && !call);
  function setLock(on) {
    if (!lockId || !states.get(lockId)) return;
    callService('input_boolean', on ? 'turn_on' : 'turn_off', {}, { entity_id: lockId });
  }

  // Mikrofon und Lautsprecher passend zu Ton/Sprechen schalten.
  function applyAudio() {
    try { if (session?.isEstablished?.()) talk ? session.unmute({ audio: true }) : session.mute({ audio: true }); } catch {}
    const a = remoteAudio();
    if (a) { a.muted = !(sound && !talk); if (!a.muted) a.play?.().catch(() => {}); }
  }

  function why(e) {
    const c = String(e?.cause || ''), code = e?.message?.status_code;
    if (code === 603 || code === 486 || c === 'Busy' || c === 'Rejected') return 'Belegt – spricht gerade jemand (DoorBird-App)?';
    if (c === 'User Denied Media Access') return 'Mikrofon nicht freigegeben';
    if (c === 'Unavailable' || c === 'Not Found' || code === 404) return 'DoorBird nicht bei Asterisk angemeldet';
    return 'Anruf fehlgeschlagen' + (c ? ' (' + c + ')' : '');
  }

  async function startCall() {
    if (call) return;
    callErr = '';
    call = 'wait';
    const my = ++callToken;
    sip = await getSip();
    if (my !== callToken) return;
    if (!sip) { call = ''; callErr = 'SIP Core nicht geladen'; return; }
    // Mikrofon gibt es im Browser nur über HTTPS oder in der HA-App – ohne kommt der Anruf nie zustande
    { let md = null; try { md = window.top.navigator.mediaDevices; } catch {} if (!md?.getUserMedia) { call = ''; callErr = 'Ton & Sprechen nur über HTTPS oder die HA-App'; return; } }
    if (!(await ensureRegistered(sip))) { if (my === callToken) { call = ''; callErr = 'SIP nicht angemeldet – bitte neu laden'; } return; }
    if (my !== callToken) return;
    if (sip.RTCSession) { call = ''; callErr = 'Auf diesem Gerät läuft schon ein Anruf'; return; }
    try { await sip.startCall(String(cfg?.sip_ext || '200')); }
    catch (e) { if (my === callToken) { call = ''; callErr = why(e); } return; }
    if (my !== callToken) { try { sip.RTCSession?.terminate(); } catch {} return; }
    session = sip.RTCSession;
    if (!session) { call = ''; callErr = 'Anruf fehlgeschlagen'; return; }
    call = 'ringing';
    try { session.mute({ audio: true }); } catch {}
    try { sip.stopOutgoingTone?.(); } catch {}   // kein Freizeichen im Raum
    mine = true;
    setLock(true);
    session.on('accepted', () => { if (my !== callToken) return; call = 'live'; try { sip.stopOutgoingTone?.(); } catch {} applyAudio(); });
    session.on('confirmed', () => { if (my !== callToken) return; call = 'live'; applyAudio(); });
    session.on('failed', (e) => { if (my !== callToken) return; callErr = why(e); endCall(true); });
    session.on('ended', () => { if (my !== callToken) return; endCall(true); });
    offSip = onSip(() => { if (my === callToken && session && !sip?.RTCSession) endCall(true); });
  }

  function endCall(already) {
    callToken++;
    offSip?.(); offSip = null;
    if (!already) { try { session?.terminate(); } catch {} }
    session = null;
    call = '';
    if (talk) talk = false;
    const a = remoteAudio(); if (a) a.muted = false;   // SIP Core so hinterlassen, wie es war
    if (mine) { mine = false; setLock(false); }
  }

  function teardown() {
    stopRing();
    clearTimeout(talkTimer);
    endCall();
    live?.stop();
    live = null;
    if (video) video.srcObject = null;
    status = 'idle'; problem = ''; sound = false; talk = false; callErr = '';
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

  function setSound(on) {
    stopRing();
    sound = on;
    if (on && !call) startCall();
    applyAudio();
  }
  let talkTimer;
  function setTalk(on) {
    clearTimeout(talkTimer);
    talk = !!on && sipOk && !lockedByOther;
    if (talk && !call) startCall();
    applyAudio();
    if (talk) talkTimer = setTimeout(() => setTalk(false), Math.max(10, Number(cfg?.talk_secs) || 180) * 1000);
  }
  // Gedrückt halten: loslassen (auch außerhalb des Knopfs) oder App im Hintergrund beendet das Sprechen.
  function talkDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    touch();
    stopRing();
    setTalk(true);
  }
  const talkUp = () => { if (talk) setTalk(false); };
  $effect(() => {
    const vis = () => document.hidden && talkUp();
    window.addEventListener('pointerup', talkUp);
    window.addEventListener('pointercancel', talkUp);
    document.addEventListener('visibilitychange', vis);
    return () => {
      window.removeEventListener('pointerup', talkUp);
      window.removeEventListener('pointercancel', talkUp);
      document.removeEventListener('visibilitychange', vis);
    };
  });

  // ---- door and light ----
  function press(id) {
    const [d, sv] = pressFor(id) || [];
    if (d) callService(d, sv, {}, { entity_id: id });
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
    clearTimeout(talkTimer);
    closeDoorbell();
  }

  const time = $derived(new Date(doorbell.at || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
</script>

<svelte:window onkeydown={(e) => doorbell.open && e.key === 'Escape' && close()} />

{#if doorbell.open && cfg}
  <!-- Im Panalume-Stil: Glas-Pop-up wie die Detail-Pop-ups, Türöffner wie die Door-lock-Karte (großer runder Knopf, zweimal tippen) -->
  <div class="back" role="dialog" aria-modal="true" aria-label={cfg.title} onpointerdown={touch}>
    <div class="pop" class:ring={doorbell.reason === 'ring'}>
      <div class="head">
        <span class="hic"><Icon icon="mdi:doorbell-video" size="1.5em" /></span>
        <div class="ttl"><b>{cfg.title}</b><small>{doorbell.reason === 'ring' ? `Es hat geläutet · ${time}` : 'Live-Ansicht'}</small></div>
        <button class="x" onclick={close} aria-label="Schließen"><Icon icon="mdi:close" size="1.3em" /></button>
      </div>
      {#if Number(cfg.close_secs) > 0}<div class="track"><div class="bar" style:width="{left * 100}%"></div></div>{/if}

      <div class="body">
        <div class="stage">
          <!-- svelte-ignore a11y_media_has_caption -->
          <video bind:this={video} autoplay playsinline muted></video>
          {#if status === 'live'}<span class="live"><i></i>LIVE{#if call === 'live' && sound && !talk} · Ton{/if}{#if call === 'live' && talk} · Mikro{/if}</span>{/if}
          {#if status !== 'live'}
            <div class="msg">
              {#if status === 'error'}<Icon icon="mdi:video-off-outline" size="2.4em" /><span>{problem}</span>
              {:else}<span class="spin"><Icon icon="mdi:loading" size="2.4em" /></span><span>Verbindung wird aufgebaut…</span>{/if}
            </div>
          {/if}
        </div>

        <div class="side">
          {#if cfg.open}
            {@const dc = opened ? '#5bd88f' : armed ? '#ff8a4c' : '#5bd88f'}
            <div class="opener" style="--c:{dc}">
              <div class="glow"></div>
              <button class="pad" class:armed class:opened onclick={openDoor} aria-label="Tür öffnen">
                <Icon icon={opened || armed ? 'mdi:door-open' : 'mdi:door-closed'} size="3.4em" />
              </button>
              <div class="big">{opened ? 'Geöffnet' : armed ? 'Nochmal tippen' : 'Tür öffnen'}</div>
              <div class="hint">{opened ? 'Der Türöffner wurde ausgelöst' : armed ? 'zum Bestätigen' : 'zweimal tippen'}</div>
            </div>
          {/if}
          <div class="row">
            <button class="blue" class:on={sound} disabled={!sipOk || (lockedByOther && !call)} onclick={() => setSound(!sound)}>
              <Icon icon={sound ? 'mdi:volume-high' : 'mdi:volume-off'} size="1.6em" /><span>{sound ? (call === 'live' ? 'Ton an' : call ? 'Verbinde…' : 'Ton an') : 'Ton'}</span>
            </button>
            <button class="red talk" class:on={talk} disabled={!sipOk || lockedByOther} onpointerdown={talkDown} oncontextmenu={(e) => e.preventDefault()}>
              <Icon icon={talk || (sipOk && !lockedByOther) ? 'mdi:microphone' : 'mdi:microphone-off'} size="1.6em" /><span>{talk ? (call === 'live' ? 'Jetzt sprechen' : 'Verbinde…') : !sipOk ? 'Nur in HA' : lockedByOther ? 'Belegt' : 'Halten zum Sprechen'}</span>
              {#if callErr && !call}<small class="terr">{callErr}</small>{/if}
            </button>
            {#if cfg.light}
              <button class="amber" onclick={() => press(cfg.light)}>
                <Icon icon="mdi:weather-night" size="1.6em" /><span>Nachtlicht</span>
              </button>
            {/if}
            {#if cfg.outside_light && states.get(cfg.outside_light)}
              {@const lon = states.get(cfg.outside_light)?.state === 'on'}
              <button class="yellow" class:on={lon} onclick={() => { touch(); callService(cfg.outside_light.split('.')[0], 'toggle', {}, { entity_id: cfg.outside_light }); }}>
                <Icon icon={lon ? 'mdi:outdoor-lamp' : 'mdi:outdoor-lamp'} size="1.6em" /><span>{lon ? 'Licht außen an' : 'Licht außen'}</span>
              </button>
            {/if}
          </div>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .back { position: fixed; inset: 0; z-index: 990; display: grid; place-items: center; padding: calc(16px + var(--sa-top, 0px)) calc(16px + var(--sa-right, 0px)) calc(16px + var(--sa-bottom, 0px)) calc(16px + var(--sa-left, 0px));
    background: rgba(0,0,0,.45); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); color: var(--text, #eef2f8); animation: fade .18s ease; }
  .pop { position: relative; box-sizing: border-box; width: min(1120px, 100%); height: min(720px, 100%); display: flex; flex-direction: column; gap: 14px; padding: 20px 22px 22px;
    background: rgba(22,26,38,.92); border: 1px solid rgba(255,255,255,.08); border-radius: 26px; box-shadow: 0 30px 80px rgba(0,0,0,.5); animation: rise .22s cubic-bezier(.2,.9,.3,1.2); overflow: hidden; }
  .head { display: flex; align-items: center; gap: 12px; }
  .hic { width: 44px; height: 44px; flex: none; border-radius: 50%; display: grid; place-items: center; background: rgba(255,255,255,.07); color: var(--muted, rgba(238,242,248,.6)); }
  .ring .hic { background: rgba(255,200,97,.2); color: #ffc861; animation: bell 1.6s ease-in-out infinite; }
  @keyframes bell { 50% { box-shadow: 0 0 0 7px rgba(255,200,97,.12); } }
  .ttl { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .ttl b { font-size: 1.15em; font-weight: 600; }
  .ttl small { font-size: .85em; color: var(--muted, rgba(238,242,248,.6)); }
  .x { width: 38px; height: 38px; flex: none; border-radius: 50%; border: 0; background: rgba(255,255,255,.08); color: inherit; display: grid; place-items: center; }
  .track { height: 4px; border-radius: 2px; background: rgba(255,255,255,.07); overflow: hidden; margin-top: -4px; }
  .bar { height: 100%; background: color-mix(in srgb, var(--accent, #7aa2ff) 70%, transparent); border-radius: 2px; transition: width .2s linear; }
  .body { flex: 1; min-height: 0; display: flex; gap: 18px; }
  .stage { position: relative; flex: 1; min-width: 0; border-radius: 18px; overflow: hidden; background: #000; border: 1px solid rgba(255,255,255,.08); }
  video { width: 100%; height: 100%; object-fit: contain; display: block; }
  .live { position: absolute; left: 12px; top: 12px; display: flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: rgba(0,0,0,.5); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px); font-size: .78em; font-weight: 600; letter-spacing: .04em; }
  .live i { width: 7px; height: 7px; border-radius: 50%; background: #ff5f6e; animation: blink 1.4s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: .3; } }
  .msg { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; color: rgba(255,255,255,.7); text-align: center; padding: 20px; }
  .spin { display: grid; animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .side { width: 280px; flex: none; display: flex; flex-direction: column; gap: 14px; }
  /* Türöffner wie die Door-lock-Karte: großer runder Knopf mit Schein, zweimal tippen */
  .opener { --c: #5bd88f; position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; border-radius: 22px;
    background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.06); overflow: hidden; isolation: isolate; }
  .glow { position: absolute; inset: 0; z-index: -1; background: radial-gradient(90% 70% at 50% 42%, color-mix(in srgb, var(--c) 20%, transparent), transparent 70%); transition: background .5s; pointer-events: none; }
  .pad { width: min(150px, 70%); aspect-ratio: 1; border-radius: 50%; border: 2px solid color-mix(in srgb, var(--c) 45%, transparent); background: color-mix(in srgb, var(--c) 14%, rgba(255,255,255,.03));
    color: var(--c); display: grid; place-items: center; padding: 0; transition: border-color .4s, background .4s, color .4s, transform .15s; -webkit-tap-highlight-color: transparent; }
  .pad:active { transform: scale(.95); }
  .pad.armed { animation: ask .9s ease-in-out infinite; }
  @keyframes ask { 50% { box-shadow: 0 0 0 10px color-mix(in srgb, var(--c) 25%, transparent); } }
  .pad.opened { background: color-mix(in srgb, var(--c) 30%, transparent); border-color: var(--c); }
  .big { margin-top: 8px; font-weight: 600; font-size: 1.2em; color: var(--c); }
  .hint { font-size: .82em; color: var(--muted, rgba(238,242,248,.6)); }
  /* Ton / Sprechen / Nachtlicht wie die Modus-Knöpfe der Panalume-Karten */
  /* Tür öffnen groß oben, darunter 2 × 2: Ton | Sprechen / Nachtlicht | Licht außen */
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .row button { flex: 1; min-width: 0; min-height: 76px; border: 0; border-radius: 16px; background: rgba(255,255,255,.07); color: var(--muted, rgba(238,242,248,.6)); font: inherit; font-size: .85em; font-weight: 500;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; -webkit-tap-highlight-color: transparent; user-select: none; transition: background .2s, color .2s; }
  .row button :global(svg) { color: var(--c); }
  .row button:active:not(:disabled) { transform: scale(.96); }
  .row button:disabled { opacity: .4; }
  .row button.on { background: color-mix(in srgb, var(--c) 26%, transparent); color: var(--text, #eef2f8); font-weight: 600; }
  .blue { --c: #7aa2ff; } .red { --c: #ff5f6e; } .amber { --c: #ffc861; } .yellow { --c: #f5c451; }
  .terr { font-size: .78em; color: #ff9aa4; font-weight: 500; line-height: 1.2; text-align: center; }
  .talk { touch-action: none; -webkit-touch-callout: none; -webkit-user-select: none; }
  .red.on { animation: talk 1.4s ease-in-out infinite; }
  @keyframes talk { 50% { box-shadow: 0 0 0 5px rgba(255,95,110,.18); } }
  /* Hochformat / schmal: Video oben, Bedienung darunter */
  @media (max-aspect-ratio: 1/1), (max-width: 700px) {
    .pop { height: 100%; }
    .body { flex-direction: column; }
    .side { width: auto; flex-direction: row; }
    .opener { flex: 0 0 44%; padding: 12px 0; }
    .pad { width: min(110px, 60%); }
    .row { flex: 1; }
  }
  @keyframes fade { from { opacity: 0; } }
  @keyframes rise { from { transform: translateY(20px) scale(.97); opacity: 0; } }
</style>
