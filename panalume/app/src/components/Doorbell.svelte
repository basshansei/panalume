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
  import { states, callService } from '../lib/ha.svelte.js';
  import { webrtc, pressFor } from '../lib/webrtc.js';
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
  });

  // ---- WebRTC ----
  // Watching and listening: one receive-only connection while the pop-up is open.
  // Talking: a second, send-only connection with the microphone, only while Sprechen
  // is on, so the doorbell's talk-back channel isn't held open the whole time.
  let video = $state();
  let status = $state('idle'); // idle | connecting | live | error
  let problem = $state('');
  let hasMic = $state(!!navigator.mediaDevices?.getUserMedia);
  let sound = $state(false);
  let talk = $state(false);
  let talkState = $state(''); // '' | connecting | live | error
  let live = null, talker = null;

  // Wechselsprechen wie in der DoorBird-App: Sprechen gedrückt halten, solange ist der
  // Lautsprecher hier stumm; loslassen trennt die Sprechverbindung sofort.
  // Sperre über einen Schalter in HA (talk_lock, Standard input_boolean.doorbird_sprechen),
  // damit nie zwei Geräte gleichzeitig zur Tür sprechen.
  let mine = false;
  const lockId = $derived(cfg?.talk_lock || '');
  const lockedByOther = $derived(!!lockId && states.get(lockId)?.state === 'on' && !talk);
  function setLock(on) {
    if (!lockId || !states.get(lockId)) return;
    callService('input_boolean', on ? 'turn_on' : 'turn_off', {}, { entity_id: lockId });
  }

  function stopTalker() {
    talkToken++;
    talker?.stop();
    talker = null;
    talkState = '';
    if (mine) { mine = false; setLock(false); }
  }

  // Mikrofon einmal holen (eine Freigabe-Abfrage) und behalten, solange das Pop-up offen ist;
  // jedes Drücken baut nur noch die kurze Sprechverbindung auf.
  let micKeep = null, talkToken = 0;
  let talkErr = $state('');
  async function getMic() {
    if (micKeep?.getAudioTracks().some((t) => t.readyState === 'live')) return micKeep;
    try { micKeep = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch (e) { micKeep = null; talkErr = 'Mikrofon nicht freigegeben' + (e?.name ? ' (' + e.name + ')' : ''); }
    return micKeep;
  }
  function dropMic() { for (const tr of micKeep?.getTracks() || []) tr.stop(); micKeep = null; }

  function teardown() {
    clearTimeout(talkTimer);
    stopTalker();
    dropMic();
    live?.stop();
    live = null;
    if (video) video.srcObject = null;
    status = 'idle'; problem = ''; sound = false; talk = false;
  }

  function connect(stream) {
    teardown();
    live = webrtc(stream, {
      onstate: (s, p) => { status = s; problem = p; },
      ontrack: (ms) => { if (video && video.srcObject !== ms) { video.srcObject = ms; video.play?.().catch(() => {}); } },
    });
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
  // Hören nur, wenn Ton an ist und gerade nicht gesprochen wird (sonst Rückkopplung zur Tür).
  function applySound() {
    const hear = sound && !talk;
    if (video) { video.muted = !hear; if (hear) video.play?.().catch(() => {}); }
  }
  function setSound(on) {
    sound = on;
    applySound();
  }
  let talkTimer;
  function setTalk(on) {
    clearTimeout(talkTimer);
    stopTalker();
    talk = !!on && !!cfg?.stream && !lockedByOther;
    applySound();
    if (!talk) return;
    mine = true;
    setLock(true);
    talkErr = '';
    talkState = 'mic';
    const my = ++talkToken, stream = cfg.stream;
    getMic().then((ms) => {
      if (my !== talkToken || !talk) return;              // schon losgelassen
      if (!ms) { talk = false; stopTalker(); applySound(); return; }
      talkState = 'connecting';
      const t = webrtc(stream, {
        mic: true, micStream: ms, recv: false,
        onmic: (m) => { if (!m && talker === t) { talkErr = 'Kein Mikrofon'; talk = false; stopTalker(); applySound(); } },
        onstate: (s, p) => { if (talker !== t) return; talkState = s; if (s === 'live') t.talk(true); if (s === 'error') { talkErr = p || 'Verbindung fehlgeschlagen'; talk = false; stopTalker(); applySound(); } },
      });
      talker = t;
    });
    talkTimer = setTimeout(() => setTalk(false), Math.max(10, Number(cfg?.talk_secs) || 180) * 1000);
  }
  // Gedrückt halten: loslassen (auch außerhalb des Knopfs) oder App im Hintergrund beendet das Sprechen.
  function talkDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    touch();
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
          {#if status === 'live'}<span class="live"><i></i>LIVE{#if sound} · Ton{/if}{#if talk && talkState === 'live'} · Mikro{/if}</span>{/if}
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
            <button class="blue" class:on={sound} onclick={() => setSound(!sound)}>
              <Icon icon={sound ? 'mdi:volume-high' : 'mdi:volume-off'} size="1.6em" /><span>{sound ? 'Ton an' : 'Ton'}</span>
            </button>
            <button class="red talk" class:on={talk} disabled={!hasMic || lockedByOther} onpointerdown={talkDown} oncontextmenu={(e) => e.preventDefault()}>
              <Icon icon={talk || (hasMic && !lockedByOther) ? 'mdi:microphone' : 'mdi:microphone-off'} size="1.6em" /><span>{talk ? (talkState === 'live' ? 'Jetzt sprechen' : talkState === 'mic' ? 'Mikrofon…' : 'Verbinde…') : !hasMic ? 'Kein Mikro' : lockedByOther ? 'Belegt' : 'Halten zum Sprechen'}</span>
              {#if talkErr && !talk}<small class="terr">{talkErr}</small>{/if}
            </button>
            {#if cfg.light}
              <button class="amber" onclick={() => press(cfg.light)}>
                <Icon icon="mdi:weather-night" size="1.6em" /><span>Nachtlicht</span>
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
  .row { display: flex; gap: 8px; }
  .row button { flex: 1; min-width: 0; min-height: 76px; border: 0; border-radius: 16px; background: rgba(255,255,255,.07); color: var(--muted, rgba(238,242,248,.6)); font: inherit; font-size: .85em; font-weight: 500;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; -webkit-tap-highlight-color: transparent; user-select: none; transition: background .2s, color .2s; }
  .row button :global(svg) { color: var(--c); }
  .row button:active:not(:disabled) { transform: scale(.96); }
  .row button:disabled { opacity: .4; }
  .row button.on { background: color-mix(in srgb, var(--c) 26%, transparent); color: var(--text, #eef2f8); font-weight: 600; }
  .blue { --c: #7aa2ff; } .red { --c: #ff5f6e; } .amber { --c: #ffc861; }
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
    .row { flex: 1; flex-wrap: wrap; } .row button { flex-basis: 40%; }
  }
  @keyframes fade { from { opacity: 0; } }
  @keyframes rise { from { transform: translateY(20px) scale(.97); opacity: 0; } }
</style>
