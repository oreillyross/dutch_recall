// One shared <audio> element for pronunciation, so only one word plays at a time. Client-only; call from handlers.
let audio: HTMLAudioElement | null = null;
let objectUrl: string | null = null;

/** Create the element. Call it inside the tap handler so the browser treats playback as user-initiated. */
export function primeAudio(): HTMLAudioElement {
  return (audio ??= new Audio());
}

function releaseUrl() {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
}

/** Play a blob from the start. Rejects like `HTMLMediaElement.play()` (e.g. `NotAllowedError`). */
export async function playBlob(blob: Blob, onEnded: () => void): Promise<void> {
  const el = primeAudio();
  releaseUrl();
  objectUrl = URL.createObjectURL(blob);
  el.src = objectUrl;
  el.onended = onEnded;
  await el.play();
}

/** Tapping again while it plays: start over. */
export function restart(): void {
  if (!audio) return;
  audio.currentTime = 0;
  void audio.play().catch(() => {});
}

export function stopPlayback(): void {
  audio?.pause();
  releaseUrl();
}
