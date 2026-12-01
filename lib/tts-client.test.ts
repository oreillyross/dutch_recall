import { describe, expect, it, vi } from "vitest";
import { entryKey } from "./words";
import { CONFIGS, type LanguageCode } from "./languages";
import { TtsError, forgetSpeech, getSpeech, ttsCacheKey, type CacheLike, type CacheStorageLike } from "./tts-client";

const tts = { voiceId: "voice-a", model: "eleven_multilingual_v2" };
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]);

/** In-memory Cache that mimics the parts of the Cache API we rely on, including `ignoreSearch`. */
function fakeStorage() {
  const store = new Map<string, Blob>();
  const strip = (k: string) => k.split("?")[0];
  const cache: CacheLike = {
    async match(req) {
      const b = store.get(req);
      return b ? new Response(b, { headers: { "content-type": b.type } }) : undefined;
    },
    async put(req, res) {
      store.set(req, await res.blob());
    },
    async delete(req, opts) {
      let removed = false;
      for (const k of [...store.keys()]) {
        if (k === req || (opts?.ignoreSearch && strip(k) === strip(req))) removed = store.delete(k) || removed;
      }
      return removed;
    },
  };
  const caches: CacheStorageLike = { open: async () => cache };
  return { store, caches };
}

const audioResponse = () => new Response(MP3, { status: 200, headers: { "content-type": "audio/mpeg" } });
const okFetch = () => vi.fn(async () => audioResponse());
const speak = (entry: string, deps: Parameters<typeof getSpeech>[0]["deps"], lang: LanguageCode = "nl", cfg = tts) =>
  getSpeech({ entry, lang, tts: cfg, deps });

describe("ttsCacheKey", () => {
  it("keeps entries that differ only after a # (or contain ? or /) apart", () => {
    const keys = ["foo#bar", "foo#baz", "foo?a=1", "foo?a=2", "a/b", "a/c", "foo"].map((w) => ttsCacheKey("nl", w, tts));
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of keys) {
      // no raw fragment, and exactly one query separator (ours)
      expect(k).not.toContain("#");
      expect(k.split("?")).toHaveLength(2);
    }
  });

  it("changes with language, voice and model", () => {
    const base = ttsCacheKey("nl", "fiets", tts);
    expect(ttsCacheKey("de", "fiets", tts)).not.toBe(base);
    expect(ttsCacheKey("nl", "fiets", { ...tts, voiceId: "voice-b" })).not.toBe(base);
    expect(ttsCacheKey("nl", "fiets", { ...tts, model: "eleven_flash_v2_5" })).not.toBe(base);
  });

  it("keeps German Essen and essen distinct but folds Dutch case", async () => {
    const { caches, store } = fakeStorage();
    const fetchImpl = okFetch();
    await speak("Essen", { caches, fetchImpl }, "de");
    await speak("essen", { caches, fetchImpl }, "de");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(store.size).toBe(2);

    await speak("Fiets", { caches, fetchImpl }, "nl");
    await speak("fiets", { caches, fetchImpl }, "nl");
    expect(fetchImpl).toHaveBeenCalledTimes(3); // Dutch keys are lowercased: the second is a cache hit
    expect(CONFIGS.de.caseSensitiveKeys).toBe(true);
    expect(entryKey("Fiets", false)).toBe(entryKey("fiets", false));
  });
});

describe("getSpeech", () => {
  it("makes no network call for a cached word, even offline", async () => {
    const { caches } = fakeStorage();
    await speak("de fiets", { caches, fetchImpl: okFetch() });

    const offline = vi.fn(async () => {
      throw new TypeError("offline");
    });
    const blob = await speak("de fiets", { caches, fetchImpl: offline });
    expect(offline).not.toHaveBeenCalled();
    expect(blob.size).toBe(MP3.length);
  });

  it("POSTs { entry, target } with the session cookie and caches the audio", async () => {
    const { caches, store } = fakeStorage();
    const fetchImpl = okFetch();
    const blob = await speak("de fiets", { caches, fetchImpl });
    expect(blob.type).toBe("audio/mpeg");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(MP3);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/speak");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(JSON.parse(init.body as string)).toEqual({ entry: "de fiets", target: "nl" });
    expect([...store.keys()]).toEqual([ttsCacheKey("nl", "de fiets", tts)]);
  });

  it("shares one request between rapid taps on an uncached word, then serves the cache", async () => {
    const { caches } = fakeStorage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = vi.fn(async () => {
      await gate;
      return audioResponse();
    });

    const taps = Array.from({ length: 6 }, () => speak("gezellig", { caches, fetchImpl }));
    await new Promise((r) => setTimeout(r, 0)); // let every tap reach the in-flight map
    release();
    const blobs = await Promise.all(taps);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(blobs.every((b) => b.size === MP3.length)).toBe(true);

    await speak("gezellig", { caches, fetchImpl });
    await speak("gezellig", { caches, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1); // further taps: zero requests
  });

  it("clears the in-flight entry after a failure, so the next tap retries", async () => {
    const { caches } = fakeStorage();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: "The voice service is busy. Try again shortly." }, { status: 429 }))
      .mockResolvedValueOnce(audioResponse());

    await expect(speak("uitzoeken", { caches, fetchImpl })).rejects.toMatchObject({
      name: "Error",
      status: 429,
      message: "The voice service is busy. Try again shortly.",
    });
    await expect(speak("uitzoeken", { caches, fetchImpl })).resolves.toBeInstanceOf(Blob);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("shares a failure between concurrent taps too, without leaving a stuck request", async () => {
    const { caches } = fakeStorage();
    const fetchImpl = vi.fn(async () => Response.json({ error: "boom" }, { status: 502 }));
    const results = await Promise.allSettled([speak("kapot", { caches, fetchImpl }), speak("kapot", { caches, fetchImpl })]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(speak("kapot", { caches, fetchImpl: okFetch() })).resolves.toBeInstanceOf(Blob);
  });

  it("maps 401 to an access-code message and network failure to a network message", async () => {
    const { caches } = fakeStorage();
    const e401 = await speak("a", { caches, fetchImpl: vi.fn(async () => new Response("{}", { status: 401 })) }).catch((e) => e);
    expect(e401).toBeInstanceOf(TtsError);
    expect(e401).toMatchObject({ status: 401 });
    expect(e401.message).toMatch(/access code/);

    const net = await speak("b", {
      caches,
      fetchImpl: vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    }).catch((e) => e);
    expect(net).toBeInstanceOf(TtsError);
    expect(net.message).toMatch(/Network error/);
  });

  it("rejects a non-audio or empty 200 response and does not cache it", async () => {
    const { caches, store } = fakeStorage();
    const html = vi.fn(async () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }));
    await expect(speak("c", { caches, fetchImpl: html })).rejects.toBeInstanceOf(TtsError);
    const empty = vi.fn(async () => new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    await expect(speak("d", { caches, fetchImpl: empty })).rejects.toBeInstanceOf(TtsError);
    expect(store.size).toBe(0);
  });

  it("still works, just without persistence, when the Cache API is unavailable", async () => {
    const fetchImpl = okFetch();
    await expect(speak("e", { caches: null, fetchImpl })).resolves.toBeInstanceOf(Blob);
    await expect(speak("e", { caches: null, fetchImpl })).resolves.toBeInstanceOf(Blob);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("still works when opening or writing the cache throws", async () => {
    const throwing: CacheStorageLike = {
      open: async () => ({
        match: async () => {
          throw new Error("denied");
        },
        put: async () => {
          throw new Error("quota");
        },
        delete: async () => false,
      }),
    };
    const fetchImpl = okFetch();
    await expect(speak("f", { caches: throwing, fetchImpl })).resolves.toBeInstanceOf(Blob);
    const noOpen: CacheStorageLike = {
      open: async () => {
        throw new Error("blocked");
      },
    };
    await expect(speak("g", { caches: noOpen, fetchImpl })).resolves.toBeInstanceOf(Blob);
  });

  it("regenerates when the voice or model changes", async () => {
    const { caches } = fakeStorage();
    const fetchImpl = okFetch();
    await speak("h", { caches, fetchImpl });
    await speak("h", { caches, fetchImpl }, "nl", { ...tts, voiceId: "voice-b" });
    await speak("h", { caches, fetchImpl }, "nl", { ...tts, model: "eleven_flash_v2_5" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
});

describe("forgetSpeech", () => {
  it("removes every voice/model variant of one word and leaves other words and languages alone", async () => {
    const { caches, store } = fakeStorage();
    const fetchImpl = okFetch();
    await speak("fiets", { caches, fetchImpl });
    await speak("fiets", { caches, fetchImpl }, "nl", { ...tts, voiceId: "voice-b" });
    await speak("fietsen", { caches, fetchImpl });
    await speak("fiets", { caches, fetchImpl }, "de");
    expect(store.size).toBe(4);

    await forgetSpeech("nl", entryKey("fiets", false), { caches });
    expect([...store.keys()].sort()).toEqual([ttsCacheKey("de", "fiets", tts), ttsCacheKey("nl", "fietsen", tts)].sort());
  });

  it("does not remove a different word that merely shares a prefix or contains #", async () => {
    const { caches, store } = fakeStorage();
    const fetchImpl = okFetch();
    await speak("foo#bar", { caches, fetchImpl });
    await speak("foo#baz", { caches, fetchImpl });
    await forgetSpeech("nl", "foo#bar", { caches });
    expect([...store.keys()]).toEqual([ttsCacheKey("nl", "foo#baz", tts)]);
  });

  it("never throws, with no Cache API or a failing one", async () => {
    await expect(forgetSpeech("nl", "x", { caches: null })).resolves.toBeUndefined();
    const bad: CacheStorageLike = {
      open: async () => ({ match: async () => undefined, put: async () => {}, delete: async () => { throw new Error("nope"); } }),
    };
    await expect(forgetSpeech("nl", "x", { caches: bad })).resolves.toBeUndefined();
  });
});
