// Browser side of pronunciation: per-device audio cache (Cache API) + de-duplicated /api/speak requests.
// Client-only logic, with fetch and CacheStorage injectable so it can be tested in node. See SPEC-TTS.md section 3.
import { CONFIGS, type LanguageCode, type TtsConfig } from "@/lib/languages";
import { entryKey } from "@/lib/words";

export class TtsError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

/** The subset of `Cache` / `CacheStorage` this module uses (the real ones satisfy it). */
export type CacheLike = {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
  delete(request: string, options?: { ignoreSearch?: boolean }): Promise<boolean>;
};
export type CacheStorageLike = { open(name: string): Promise<CacheLike> };

export type Deps = {
  fetchImpl?: typeof fetch;
  /** Pass `null` to simulate an environment without the Cache API (private mode, blocked, SSR). */
  caches?: CacheStorageLike | null;
};

/** Kept across app releases on purpose: public/sw.js must not delete it (SPEC-TTS.md section 3). */
export const TTS_CACHE_NAME = "tts-v1";

const pathFor = (lang: LanguageCode, key: string) => `/tts/${lang}/${encodeURIComponent(key)}`;

/**
 * Synthetic same-origin cache key. The word is URL-encoded because words may contain `#`, `?` or `/`, and the Cache API
 * ignores fragments (`foo#bar` and `foo#baz` would otherwise collide). Voice and model are part of the key, so changing
 * either regenerates the audio.
 */
export function ttsCacheKey(lang: LanguageCode, key: string, tts: TtsConfig): string {
  return `${pathFor(lang, key)}?v=${encodeURIComponent(tts.voiceId)}-${encodeURIComponent(tts.model)}`;
}

const inflight = new Map<string, Promise<Blob>>();

async function openCache(deps?: Deps): Promise<CacheLike | null> {
  try {
    const store = deps && "caches" in deps ? deps.caches : (globalThis as { caches?: CacheStorageLike }).caches;
    return store ? await store.open(TTS_CACHE_NAME) : null;
  } catch {
    return null; // storage unavailable: still works, just without persistence
  }
}

async function readCached(cache: CacheLike | null, key: string): Promise<Blob | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(key);
    return hit ? await hit.blob() : null;
  } catch {
    return null;
  }
}

async function download(entry: string, lang: LanguageCode, key: string, cache: CacheLike | null, fetchImpl: typeof fetch): Promise<Blob> {
  let res: Response;
  try {
    res = await fetchImpl("/api/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin", // sends the HttpOnly session cookie
      body: JSON.stringify({ entry, target: lang }),
    });
  } catch {
    throw new TtsError("Network error. Check your connection and try again.");
  }
  if (res.status === 401) throw new TtsError("This site needs an access code. Unlock it in Settings.", 401);
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    const msg = (body as { error?: string } | null)?.error;
    throw new TtsError(msg || "Could not load the pronunciation. Try again.", res.status);
  }
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    throw new TtsError("The server returned an unexpected response.");
  }
  if (!blob.size || !blob.type.startsWith("audio/")) throw new TtsError("The server returned an unexpected response.");
  if (cache) {
    try {
      await cache.put(key, new Response(blob, { headers: { "content-type": blob.type } }));
    } catch {
      // cache full or blocked: the audio still plays this time
    }
  }
  return blob;
}

/**
 * The audio for a word. A cached word makes no network call (and works offline); otherwise one request is made, and any
 * taps on the same word in the meantime share it.
 */
export async function getSpeech(args: { entry: string; lang: LanguageCode; tts: TtsConfig; deps?: Deps }): Promise<Blob> {
  const { entry, lang, tts, deps } = args;
  const key = ttsCacheKey(lang, entryKey(entry, CONFIGS[lang].caseSensitiveKeys), tts);
  const cache = await openCache(deps);

  const hit = await readCached(cache, key);
  if (hit) return hit;

  let pending = inflight.get(key);
  if (!pending) {
    // Removed on success *and* failure, so a failed word can be retried. The cache write happens before this resolves.
    pending = download(entry, lang, key, cache, deps?.fetchImpl ?? fetch).finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  return pending;
}

/** Drop every cached variant (any voice or model) of one word, e.g. when the word is removed. Never throws. */
export async function forgetSpeech(lang: LanguageCode, key: string, deps?: Deps): Promise<void> {
  try {
    const cache = await openCache(deps);
    await cache?.delete(pathFor(lang, key), { ignoreSearch: true });
  } catch {
    // ignore
  }
}
