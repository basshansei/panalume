<script module>
  import { states } from '../lib/ha.svelte.js';
  const first = (pre, re) => [...states.keys()].filter((id) => id.startsWith(pre) && re.test(id)).sort()[0] || '';
  export const meta = {
    type: 'doorbell', name: 'Doorbell', icon: 'mdi:doorbell-video', category: 'Media',
    size: { w: 400, h: 320 }, tap: 'doorbell',
    defaults: { name: 'Haustür', show: 'image', image: '', event: '', stream: '', open: '', light: '' },
    // A DoorBird (or any doorbell) found by its names; blanks fall back to the
    // doorbell pop-up's settings (Layout → Doorbell).
    autofill: () => ({
      event: first('event.', /door(bell|bird)|klingel/),
      image: first('image.', /klingel|ring|doorbell/) || first('camera.', /door(bird|bell)/),
      open: first('button.', /doorbird.*relay|door.*open|tur_offnen/),
      light: first('button.', /doorbird.*(_ir|light)/),
    }),
    sections: [{ key: 'picture', label: 'Picture' }, { key: 'last', label: 'Last ring' }, { key: 'buttons', label: 'Buttons' }],
    fields: [
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'show', label: 'Picture', type: 'select', section: 'picture', options: [{ value: 'image', label: 'Picture of the last ring (image or camera)' }, { value: 'live', label: 'Live video (WebRTC)' }, { value: 'none', label: 'None (just the buttons)' }] },
      { key: 'image', label: 'Picture (image or camera entity)', type: 'entity', domain: ['image', 'camera'], section: 'picture' },
      { key: 'stream', label: 'Live stream (go2rtc name, blank = pop-up setting)', type: 'text', section: 'picture' },
      { key: 'event', label: 'Doorbell (event entity, blank = pop-up setting)', type: 'entity', domain: 'event', section: 'last' },
      { key: 'open', label: 'Door opener (blank = pop-up setting)', type: 'entity', domain: ['button', 'input_button', 'lock', 'switch', 'script'], section: 'buttons' },
      { key: 'light', label: 'Night light (blank = pop-up setting)', type: 'entity', domain: ['button', 'input_button', 'light', 'switch', 'script'], section: 'buttons' },
    ],
    watch: (p) => [p.image, p.event, p.open, p.light].filter(Boolean),
  };
</script>

<script>
  // Doorbell card: the picture from the last ring (or live video), when it last rang,
  // and Live / Night light / Open door buttons. Tapping the card opens the doorbell
  // pop-up with sound and talking. Glows for a minute after it rings.
  import { untrack } from 'svelte';
  import Icon from '../components/Icon.svelte';
  import { t, ent } from '../lib/tpl.js';
  import { relTime } from '../lib/entity.js';
  import { haImage, callService } from '../lib/ha.svelte.js';
  import { clock } from '../lib/clock.svelte.js';
  import { app } from '../lib/config.svelte.js';
  import { doorbell, openDoorbell, DOORBELL_DEFAULTS, saverOn } from '../lib/doorbell.svelte.js';
  import { webrtc, pressFor } from '../lib/webrtc.js';
  let { props, w = 400, h = 320 } = $props();
  const show = (k) => !props.hide?.[k];

  // Card settings first, then the pop-up's (Layout → Doorbell).
  const g = $derived({ ...DOORBELL_DEFAULTS, ...(app.config?.doorbell || {}) });
  const pick = (k) => t(props[k]) || g[k] || '';
  const ev = $derived(ent(pick('event')));
  const pic = $derived(ent(props.image));
  const stream = $derived(pick('stream'));
  const openId = $derived(pick('open'));
  const lightId = $derived(pick('light'));

  // When it last rang, and a glow for a minute afterwards.
  const rangAt = $derived(ev && !['unknown', 'unavailable'].includes(ev.state) ? Date.parse(ev.state) : NaN);
  const ringing = $derived(Number.isFinite(rangAt) && clock.now - rangAt < 60e3);
  const glow = $derived(ringing);
  const lastText = $derived(Number.isFinite(rangAt) ? `Zuletzt geläutet ${relTime(ev.state)}` : 'Noch nicht geläutet');

  // Picture of the last ring (image entity), or a camera snapshot.
  const imgSrc = $derived.by(() => {
    if (!pic) return '';
    if (pic.entity_id.startsWith('image.')) return haImage(pic.attributes.entity_picture);
    // A camera snapshot only when the card appears and after each ring, not on a timer,
    // so the doorbell isn't asked for pictures all day.
    return `ha/api/camera_proxy/${pic.entity_id}?t=${encodeURIComponent(ev?.state || '')}`;
  });

  // Live video on the card: muted, no microphone; paused while the pop-up is open.
  let video = $state();
  let status = $state('');
  let problem = $state('');
  let sound = $state(false);
  // Not while the pop-up is open, the page is hidden, or the screensaver is up, so the
  // doorbell isn't streaming to a screen nobody looks at.
  let visible = $state(document.visibilityState === 'visible');
  $effect(() => { const f = () => (visible = document.visibilityState === 'visible'); document.addEventListener('visibilitychange', f); return () => document.removeEventListener('visibilitychange', f); });
  const wantLive = $derived(show('picture') && props.show === 'live' && !!stream && !doorbell.open && !app.editing && visible && !saverOn());
  $effect(() => {
    if (!wantLive) return;
    const s = stream;
    let live;
    untrack(() => {
      live = webrtc(s, {
        onstate: (st, p) => { status = st; problem = p; },
        ontrack: (ms) => { if (video && video.srcObject !== ms) { video.srcObject = ms; video.play?.().catch(() => {}); } },
      });
    });
    return () => { live.stop(); untrack(() => { if (video) video.srcObject = null; status = ''; sound = false; }); };
  });
  function toggleSound() {
    sound = !sound;
    if (video) { video.muted = !sound; if (sound) video.play?.().catch(() => {}); }
  }

  // The pop-up uses this card's own choices where it has them.
  const openPopup = () => !app.editing && openDoorbell('manual', { stream, open: openId, light: lightId, title: t(props.name) });
  function press(id) {
    const [d, sv] = pressFor(id) || [];
    if (d) callService(d, sv, {}, { entity_id: id });
  }
  // Two taps to open the door.
  let armed = $state(false), opened = $state(false), timer;
  function openDoor() {
    if (!armed) { armed = true; clearTimeout(timer); timer = setTimeout(() => (armed = false), 4000); return; }
    armed = false; clearTimeout(timer);
    press(openId);
    opened = true;
    setTimeout(() => (opened = false), 3000);
  }

  const picture = $derived(show('picture') && props.show !== 'none');
  const narrow = $derived(w < 300);
  const small = $derived(h < 180);
</script>

<div class="db" class:glow>
  <div class="head">
    <span class="dot"><Icon icon={glow ? 'mdi:bell-ring' : 'mdi:doorbell-video'} size="1.1em" /></span>
    <div class="txt">
      <div class="name">{t(props.name) || 'Haustür'}</div>
      {#if show('last')}<div class="sub">{glow ? 'Es läutet!' : lastText}</div>{/if}
    </div>
  </div>

  {#if picture && !small}
    <div class="pic" role="button" tabindex="-1" onclick={openPopup} onkeydown={() => {}} data-stop>
      {#if props.show === 'live'}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video bind:this={video} autoplay playsinline muted></video>
        {#if status !== 'live'}<div class="msg">{#if !stream}Kein Stream eingestellt{:else if status === 'error'}{problem}{:else if doorbell.open}Im Pop-up{:else}Verbindung…{/if}</div>{/if}
        {#if status === 'live'}<button class="snd" onclick={(e) => { e.stopPropagation(); toggleSound(); }} data-stop aria-label="Ton"><Icon icon={sound ? 'mdi:volume-high' : 'mdi:volume-off'} size="1.1em" /></button>{/if}
      {:else if imgSrc}
        <img src={imgSrc} alt="" />
      {:else}
        <div class="msg"><Icon icon="mdi:image-off-outline" size="1.8em" /></div>
      {/if}
      <span class="live"><Icon icon="mdi:play" size="1em" /> Live</span>
    </div>
  {/if}

  {#if show('buttons')}
    <div class="btns" class:narrow>
      <button class="b blue" onclick={openPopup} data-stop><Icon icon="mdi:doorbell-video" size="1.3em" />{#if !narrow}<span>Live</span>{/if}</button>
      {#if lightId}<button class="b amber" onclick={() => press(lightId)} data-stop><Icon icon="mdi:weather-night" size="1.3em" />{#if !narrow}<span>Licht</span>{/if}</button>{/if}
      {#if openId}<button class="b green" class:on={armed || opened} onclick={openDoor} data-stop><Icon icon="mdi:door-open" size="1.3em" /><span>{opened ? 'Offen' : armed ? 'Nochmal' : narrow ? '' : 'Öffnen'}</span></button>{/if}
    </div>
  {/if}
</div>

<style>
  .db { position: relative; height: 100%; display: flex; flex-direction: column; gap: 10px; isolation: isolate; }
  .db::before { content: ''; position: absolute; inset: calc(var(--pad) * -1); z-index: -1; border-radius: inherit; pointer-events: none; transition: background .5s;
    background: radial-gradient(90% 70% at 20% 0%, rgba(122,162,255,.10), transparent 70%); }
  .db.glow::before { background: radial-gradient(90% 80% at 50% 30%, rgba(255,110,110,.30), transparent 75%); animation: pulse 1.4s ease-in-out infinite; }
  .head { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .dot { flex: none; width: 34px; height: 34px; border-radius: 50%; display: grid; place-items: center; background: rgba(122,162,255,.16); color: var(--accent); }
  .glow .dot { background: rgba(255,110,110,.25); color: #ff8a8a; }
  .txt { min-width: 0; }
  .name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { font-size: .8em; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .glow .sub { color: #ff9b9b; font-weight: 600; }
  .pic { position: relative; flex: 1; min-height: 0; border-radius: calc(var(--radius) * .6); overflow: hidden; background: rgba(0,0,0,.35); cursor: pointer; }
  .pic img, .pic video { width: 100%; height: 100%; object-fit: cover; display: block; }
  .msg { position: absolute; inset: 0; display: grid; place-items: center; color: var(--muted); font-size: .85em; text-align: center; padding: 10px; }
  .live { position: absolute; left: 8px; bottom: 8px; display: inline-flex; align-items: center; gap: 3px; padding: 3px 9px 3px 6px; border-radius: 12px; font-size: .75em; background: rgba(0,0,0,.45); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); }
  .snd { position: absolute; right: 8px; bottom: 8px; width: 34px; height: 34px; border-radius: 50%; border: 0; background: rgba(0,0,0,.5); color: #fff; display: grid; place-items: center; }
  .btns { display: flex; gap: 8px; }
  .b { flex: 1; min-height: 44px; border-radius: 14px; border: 1px solid rgba(255,255,255,.08); background: rgba(255,255,255,.06); color: inherit; font: inherit; font-size: .9em; font-weight: 500;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 0 8px; transition: background .15s; -webkit-tap-highlight-color: transparent; }
  .b :global(svg) { color: var(--c); }
  .b.on { background: var(--c); color: #0b0f17; }
  .b.on :global(svg) { color: #0b0f17; }
  .blue { --c: #4f8bff; } .amber { --c: #ffc861; } .green { --c: #5bd88f; }
  @keyframes pulse { 50% { opacity: .55; } }
</style>
