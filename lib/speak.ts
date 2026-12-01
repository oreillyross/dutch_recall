import "server-only";
import { z } from "zod";
import { accessAllowed, clientIp, rateLimit } from "@/lib/guard";
import { CONFIGS, LANGUAGE_CODES, type LanguageCode, type LanguageConfig } from "@/lib/languages";

const ELEVENLABS_TTS_URL = "https://api.elevenlabs.io/v1/text-to-speech";
const UPSTREAM_TIMEOUT_MS = 25_000;

// `target` is a known language code only, never free text.
const bodySchema = z.object({
  entry: z.string().trim().min(1).max(200),
  target: z.enum(LANGUAGE_CODES as [LanguageCode, ...LanguageCode[]]),
});

const json = (body: unknown, status: number, headers?: Record<string, string>) =>
  Response.json(body, { status, headers });

export type SpeakDeps = {
  configs?: Record<LanguageCode, LanguageConfig>;
  fetchImpl?: typeof fetch;
};

/**
 * POST /api/speak: `{ entry, target }` -> `audio/mpeg`.
 * Check order: rate limit (own bucket) -> access code -> fail closed without a code in production -> body -> voice -> key.
 */
export async function handleSpeak(req: Request, { configs = CONFIGS, fetchImpl = fetch }: SpeakDeps = {}): Promise<Response> {
  // Own bucket, so audio taps don't use up the insight quota.
  const wait = rateLimit(`tts:${clientIp(req)}`);
  if (wait !== null) {
    return json({ error: "Too many requests. Wait a moment, then try again." }, 429, { "retry-after": String(wait) });
  }
  if (!accessAllowed(req)) return json({ error: "Access code missing or incorrect." }, 401);
  // This route spends money per call, so unlike /api/insight it never runs open in production.
  if (!process.env.ACCESS_CODE && process.env.NODE_ENV === "production") {
    return json({ error: "Pronunciation is disabled: this site has no access code." }, 503);
  }

  let parsed;
  try {
    parsed = bodySchema.safeParse(await req.json());
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }
  if (!parsed.success) return json({ error: "entry must be 1-200 characters" }, 400);
  const { entry, target } = parsed.data;

  const tts = configs[target].tts;
  if (!tts) return json({ error: "No pronunciation voice for this language." }, 400);

  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    console.error("config error: ELEVENLABS_API_KEY is not set on the server");
    return json({ error: "The server is not configured for pronunciation." }, 500);
  }

  let upstream: Response;
  try {
    upstream = await fetchImpl(`${ELEVENLABS_TTS_URL}/${encodeURIComponent(tts.voiceId)}?output_format=mp3_44100_128`, {
      method: "POST",
      headers: { "xi-api-key": apiKey, "content-type": "application/json", accept: "audio/mpeg" },
      // Spoken as stored (article included). No `language_code`: unconfirmed for eleven_multilingual_v2.
      body: JSON.stringify({ text: entry, model_id: tts.model }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    console.error("tts upstream error", (err as Error)?.name);
    return json({ error: "Could not generate audio." }, 502);
  }

  if (!upstream.ok) {
    console.error("tts upstream status", upstream.status); // never the body or the key
    if (upstream.status === 429) return json({ error: "The voice service is busy. Try again shortly." }, 429);
    return json({ error: "Could not generate audio." }, 502);
  }

  let audio: ArrayBuffer;
  try {
    audio = await upstream.arrayBuffer(); // the stream can still fail, or the timeout fire, after the headers arrive
  } catch (err) {
    console.error("tts upstream read error", (err as Error)?.name);
    return json({ error: "Could not generate audio." }, 502);
  }
  if (audio.byteLength === 0) return json({ error: "Could not generate audio." }, 502);
  console.log("tts usage", JSON.stringify({ chars: entry.length, model: tts.model, voiceId: tts.voiceId }));
  // The browser keeps its own copy; no shared cache may hold an authenticated response.
  return new Response(audio, { status: 200, headers: { "content-type": "audio/mpeg", "cache-control": "private, no-store" } });
}
