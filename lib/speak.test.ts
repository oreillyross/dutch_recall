import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { CONFIGS } from "./languages";
import type { LanguageCode, LanguageConfig } from "./languages";
import { _resetRateLimit, rateLimit, sessionToken } from "./guard";
import { handleSpeak } from "./speak";

const configs = {
  ...CONFIGS,
  nl: { ...CONFIGS.nl, tts: { voiceId: "voice-nl", model: "eleven_multilingual_v2" } },
} as Record<LanguageCode, LanguageConfig>;

const KEY = "sk-test-secret-key";
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]);

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/speak", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "1.2.3.4", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const ok = () => vi.fn(async () => new Response(MP3, { status: 200 }));

beforeEach(() => {
  _resetRateLimit();
  vi.stubEnv("ELEVENLABS_API_KEY", KEY);
  vi.stubEnv("ACCESS_CODE", "letmein");
  vi.stubEnv("RATE_LIMIT_PER_MIN", "30");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const authed = { cookie: () => `nl_session=${sessionToken()}` };
const call = (body: unknown, fetchImpl = ok(), headers: Record<string, string> = { cookie: authed.cookie() }) =>
  handleSpeak(post(body, headers), { configs, fetchImpl });

describe("/api/speak", () => {
  it("returns the MP3 with no-store, and calls ElevenLabs with the configured voice and model", async () => {
    const fetchImpl = ok();
    const res = await call({ entry: "  de fiets ", target: "nl" }, fetchImpl);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(MP3);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/voice-nl?output_format=mp3_44100_128");
    expect((init.headers as Record<string, string>)["xi-api-key"]).toBe(KEY);
    expect(JSON.parse(init.body as string)).toEqual({ text: "de fiets", model_id: "eleven_multilingual_v2" });
  });

  it("answers 429 before 401 (rate limit first)", async () => {
    vi.stubEnv("RATE_LIMIT_PER_MIN", "1");
    expect((await call({ entry: "x", target: "nl" }, ok(), {})).status).toBe(401);
    const res = await call({ entry: "x", target: "nl" }, ok(), {});
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });

  it("uses its own rate bucket, separate from the insight route", async () => {
    vi.stubEnv("RATE_LIMIT_PER_MIN", "1");
    expect((await call({ entry: "x", target: "nl" })).status).toBe(200);
    expect((await call({ entry: "x", target: "nl" })).status).toBe(429);
    expect(rateLimit("1.2.3.4")).toBeNull(); // the insight bucket for the same IP is untouched
  });

  it("returns 401 without a valid session cookie, and never calls upstream", async () => {
    const fetchImpl = ok();
    expect((await call({ entry: "x", target: "nl" }, fetchImpl, {})).status).toBe(401);
    expect((await call({ entry: "x", target: "nl" }, fetchImpl, { cookie: "nl_session=nope" })).status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails closed with 503 in production when no ACCESS_CODE is set", async () => {
    vi.stubEnv("ACCESS_CODE", "");
    vi.stubEnv("NODE_ENV", "production");
    const fetchImpl = ok();
    expect((await call({ entry: "x", target: "nl" }, fetchImpl, {})).status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("still works without a code outside production", async () => {
    vi.stubEnv("ACCESS_CODE", "");
    vi.stubEnv("NODE_ENV", "development");
    expect((await call({ entry: "x", target: "nl" }, ok(), {})).status).toBe(200);
  });

  it.each([
    ["not JSON", "{nope"],
    ["empty entry", { entry: "   ", target: "nl" }],
    ["entry over 200 chars", { entry: "a".repeat(201), target: "nl" }],
    ["unknown target", { entry: "x", target: "xx" }],
    ["missing target", { entry: "x" }],
  ])("returns 400 for %s", async (_name, body) => {
    const fetchImpl = ok();
    expect((await call(body, fetchImpl)).status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns 400 for a language without a voice", async () => {
    const fetchImpl = ok();
    const res = await call({ entry: "Haus", target: "de" }, fetchImpl);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/No pronunciation voice/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns a generic 500 when the key is missing", async () => {
    vi.stubEnv("ELEVENLABS_API_KEY", "");
    const res = await call({ entry: "x", target: "nl" });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/ELEVENLABS/);
  });

  it("maps upstream 429 to 429", async () => {
    const res = await call({ entry: "x", target: "nl" }, vi.fn(async () => new Response("busy", { status: 429 })));
    expect(res.status).toBe(429);
  });

  it.each([401, 402, 403, 500])("maps upstream %i to a generic 502 without leaking the body or key", async (status) => {
    const leaky = vi.fn(async () => new Response(`bad key ${KEY} quota exceeded`, { status }));
    const res = await call({ entry: "x", target: "nl" }, leaky);
    const text = await res.text();
    expect(res.status).toBe(502);
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/quota/);
  });

  it("returns 502 when the network call throws or the audio is empty", async () => {
    expect((await call({ entry: "x", target: "nl" }, vi.fn(async () => { throw new Error("boom"); }))).status).toBe(502);
    expect((await call({ entry: "x", target: "nl" }, vi.fn(async () => new Response(new Uint8Array(0), { status: 200 })))).status).toBe(502);
  });

  it("returns 502 when the audio stream fails after the headers arrive", async () => {
    const broken = vi.fn(
      async () =>
        new Response(new ReadableStream({ start: (c) => c.error(new Error("stream died")) }), { status: 200 }),
    );
    const res = await call({ entry: "x", target: "nl" }, broken);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe("Could not generate audio.");
  });

  it("logs characters, model and voice but never the key or the word", async () => {
    await call({ entry: "gezellig", target: "nl" });
    const logged = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(" ");
    expect(logged).toContain("tts usage");
    expect(logged).toContain('"chars":8');
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain("gezellig");
  });
});
