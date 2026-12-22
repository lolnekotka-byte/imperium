import { t } from './locale.mjs';

const preferenceKey = 'imperium.soundEnabled';

export function mountSound(button) {
  let enabled = true;
  try { enabled = localStorage.getItem(preferenceKey) !== 'false'; } catch {}
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  const nativeMusic = !AudioContext || /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let player;
  let context;
  let output;
  let musicLevel;
  let effectsLevel;
  let musicPending = false;
  let background;
  let effects = {};
  let revision = 0;
  const tracks = new Map();
  const activeEffects = new Set();

  function showState() {
    button.textContent = enabled ? t('Звук вкл.') : t('Звук выкл.');
    button.setAttribute('aria-pressed',String(enabled));
  }
  function track(name) {
    if (!tracks.has(name)) {
      const load = fetch('/media/' + name + '.mp3').then(response => {
        if (!response.ok) throw new Error('Audio not available');
        return response.arrayBuffer();
      }).then(bytes => context.decodeAudioData(bytes));
      tracks.set(name,load);
      load.catch(() => tracks.delete(name));
    }
    return tracks.get(name);
  }
  async function startMusic() {
    if (background || musicPending) return;
    musicPending = true;
    try {
      const buffer = await track('music');
      background = context.createBufferSource();
      background.buffer = buffer;
      background.loop = true;
      background.connect(musicLevel);
      background.start();
    } catch {}
    finally { musicPending = false; }
  }
  function startNativeMusic() {
    if (!player) {
      player = new Audio('/media/music.mp3');
      player.loop = true;
      player.volume = .30;
    }
    if (player.paused) void player.play().catch(() => {});
  }
  function wake() {
    if (!enabled || document.hidden) return;
    try {
      if (navigator.audioSession && navigator.audioSession.type !== 'playback') {
        navigator.audioSession.type = 'playback';
      }
    } catch {}
    if (nativeMusic) startNativeMusic();
    if (!AudioContext) return;
    if (!context) {
      context = new AudioContext();
      output = context.createGain();
      musicLevel = context.createGain();
      effectsLevel = context.createGain();
      musicLevel.gain.value = .30;
      effectsLevel.gain.value = .70;
      musicLevel.connect(output);
      effectsLevel.connect(output);
      output.connect(context.destination);
      for (const name of ['reveal','loss','start','win']) {
        if (name === 'reveal' || name === 'loss' || effects[name]) void track(name).catch(() => {});
      }
    }
    void context.resume().catch(() => {});
    if (!nativeMusic) void startMusic();
  }
  function wakeOnTap(event) {
    if (event.isTrusted && !button.contains(event.target)) wake();
  }
  document.addEventListener('touchend',wakeOnTap,{capture:true,passive:true});
  document.addEventListener('click',wakeOnTap,true);
  document.addEventListener('visibilitychange',() => {
    if (document.hidden) {
      player?.pause();
      if (context) void context.suspend().catch(() => {});
    } else if (context || player) wake();
  });
  button.addEventListener('click',() => {
    enabled = !enabled;
    revision++;
    try { localStorage.setItem(preferenceKey,String(enabled)); } catch {}
    showState();
    if (output) output.gain.value = enabled ? 1 : 0;
    if (enabled) wake();
    else {
      player?.pause();
      for (const effect of activeEffects) effect.stop();
      activeEffects.clear();
      if (context) void context.suspend().catch(() => {});
    }
  });
  showState();

  function playEffect(node,when = 0) {
    activeEffects.add(node);
    node.addEventListener('ended',() => activeEffects.delete(node),{once:true});
    node.start(when);
  }

  function useTemporaryCue(name) {
    const at = context.currentTime;
    const notes = name === 'win' ? [440,554.37,659.25,880] : [293.66,440];
    notes.forEach((frequency,index) => {
      const onset = at + index * (name === 'win' ? .085 : .065);
      const tone = context.createOscillator();
      const envelope = context.createGain();
      tone.type = 'sine';
      tone.frequency.value = frequency;
      envelope.gain.setValueAtTime(.001,onset);
      envelope.gain.exponentialRampToValueAtTime(.15,onset + .018);
      envelope.gain.exponentialRampToValueAtTime(.001,onset + .30);
      tone.connect(envelope).connect(effectsLevel);
      playEffect(tone,onset);
      tone.stop(onset + .31);
    });
  }
  return {
    setCustomEffects(value) { effects = value || {}; },
    async play(name) {
      if (!context || !enabled || document.hidden) return;
      const version = revision;
      if ((name === 'start' || name === 'win') && !effects[name]) {
        useTemporaryCue(name);
        return;
      }
      try {
        const buffer = await track(name);
        if (version !== revision || !enabled || document.hidden) return;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(effectsLevel);
        playEffect(source);
      } catch {
        if (version === revision && enabled && !document.hidden && (name === 'start' || name === 'win')) {
          useTemporaryCue(name);
        }
      }
    }
  };
}
