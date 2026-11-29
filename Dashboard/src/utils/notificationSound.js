const ORDER_SOUND_URL = '/sounds/new-order.mp3';
const MAX_TONE_AGE_MS = 60_000;

let audioCtx = null;
let orderBuffer = null;
let bufferLoading = null;
let fallbackAudio = null;
let pendingTone = null;
const listeners = new Set();

export const notificationSoundReady = () => audioCtx?.state === 'running';
export function subscribeToNotificationSound(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notifyState() {
  playPendingTone();
  for (const listener of listeners) listener();
}

function loadOrderSound(ctx) {
  if (orderBuffer || bufferLoading) return;
  bufferLoading = fetch(ORDER_SOUND_URL)
    .then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.arrayBuffer();
    })
    // Older Safari needs the callback form.
    .then(bytes => new Promise((resolve, reject) => {
      ctx.decodeAudioData(bytes, resolve, reject)?.then(resolve, reject);
    }))
    .then(buffer => { orderBuffer = buffer; })
    .catch(() => {})
    .finally(() => { bufferLoading = null; });
}

export function resumeNotificationSound() {
  if (notificationSoundReady()) { playPendingTone(); return; }
  if (!audioCtx || audioCtx.state === 'closed') return;
  try { audioCtx.resume()?.then(notifyState, notifyState); } catch { notifyState(); }
}

// Keep creation and the first playback inside the user's tap or key event.
export function unlockNotificationSound() {
  if (typeof window === 'undefined' || notificationSoundReady()) return;
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) return;
  try {
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AudioContext();
      audioCtx.onstatechange = notifyState;
    }
    const source = audioCtx.createBufferSource();
    source.buffer = audioCtx.createBuffer(1, 1, audioCtx.sampleRate);
    source.connect(audioCtx.destination);
    source.start(0);
    resumeNotificationSound();
    notifyState();
    loadOrderSound(audioCtx);
  } catch { /* A later tap can retry. */ }
}

function playOrderBuffer() {
  if (!notificationSoundReady() || !orderBuffer) return false;
  try {
    const src = audioCtx.createBufferSource();
    const gain = audioCtx.createGain();
    gain.gain.value = 0.85;
    src.buffer = orderBuffer;
    src.connect(gain);
    gain.connect(audioCtx.destination);
    src.start(0);
    return true;
  } catch (_) { return false; }
}

// Bell tones, through the same engine — the WhatsApp sound, and the order
// sound's stand-in while the mp3 is still loading.
function playSynth(type) {
  if (!notificationSoundReady()) return false;
  try {
    const ctx = audioCtx;
    const now = ctx.currentTime;
    const bell = (freq, start, dur, peak) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now + start);
      gain.gain.setValueAtTime(0.0001, now + start);
      gain.gain.exponentialRampToValueAtTime(peak, now + start + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + start);
      osc.stop(now + start + dur + 0.03);
    };
    if (type === 'order') {
      bell(1046.50, 0.00, 0.55, 0.45);
      bell(1567.98, 0.10, 0.65, 0.45);
      bell(2093.00, 0.10, 0.45, 0.20);
    } else {
      bell(880, 0.00, 0.30, 0.30);
      bell(1318.51, 0.06, 0.32, 0.22);
    }
    return true;
  } catch (_) { return false; }
}

function playTone(type) {
  return (type === 'order' && playOrderBuffer()) || playSynth(type);
}

function playPendingTone() {
  if (!pendingTone) return;
  if (Date.now() - pendingTone.receivedAt > MAX_TONE_AGE_MS) {
    pendingTone = null;
  } else if (!document.hidden && notificationSoundReady() && playTone(pendingTone.type)) {
    pendingTone = null;
  }
}

export function clearPendingNotificationSound() {
  pendingTone = null;
}

export function previewNotificationSound() {
  // Use the interrupted live alert as the confirmation tone if there is one.
  if (!pendingTone || Date.now() - pendingTone.receivedAt > MAX_TONE_AGE_MS) {
    pendingTone = { type: 'whatsapp', receivedAt: Date.now() };
  }
  unlockNotificationSound();
  playPendingTone();
}

export function playNotificationSound(type) {
  const visible = !document.hidden;
  if (visible) pendingTone = null;
  if (playTone(type)) return;

  // A live alert may arrive as iOS is restoring audio, or before the first tap.
  // Keep one recent tone so that alert still has an audible cue once audio starts.
  const queued = visible ? { type, receivedAt: Date.now() } : null;
  if (queued) {
    pendingTone = queued;
    resumeNotificationSound();
    if (window.AudioContext || window.webkitAudioContext) return;
  }
  // Keep the order tone available if the browser allows HTML audio playback.
  if (type !== 'order' || typeof Audio === 'undefined') return;
  try {
    if (!fallbackAudio) {
      fallbackAudio = new Audio(ORDER_SOUND_URL);
      fallbackAudio.volume = 0.85;
    }
    fallbackAudio.currentTime = 0;
    fallbackAudio.play()?.then(() => {
      if (pendingTone === queued) pendingTone = null;
    }, () => {});
  } catch { /* Wait for another gesture. */ }
}
