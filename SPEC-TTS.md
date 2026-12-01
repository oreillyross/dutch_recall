# Pronunciation Button (TTS) — Spec

## Goal
A small speaker button on the **front of the flashcard** that says the word or phrase aloud in a native-sounding voice
of the language being learned. Dutch ships first; de, fr and it follow as config-only changes.

`SPEC.md` and `SPEC-LANGUAGES.md` list audio/TTS as a non-goal. This spec supersedes them **for audio only**. Everything
else they say still holds. This spec follows the code as it is on `main`: all four languages live in one deployment and
the learner switches language in Settings, so `target` is a request field validated against the known codes.

## Decisions (settled in the grill, not up for re-litigation here)
| Area | Decision |
| --- | --- |
| Vendor / model | ElevenLabs, **Starter** plan (~$5/mo, 30k credits), model **`eleven_multilingual_v2`** (1 credit per character) |
| Voice | Netherlands Dutch library voice, **picked by the owner** after auditioning in the Voice Library |
| Quality bar | Native-sounding. No lower-quality fallback voice |
| Placement | Card **front only** |
| Interaction | Tap to play. **No autoplay, no keyboard shortcut** |
| Generation | **Lazy**: audio is generated on the first tap for a word, never in advance |
| Caching | **Per-device browser Cache API.** No server-side audio store |
| Failure | Button **disabled with a short message**. No fallback |
| Auth | Behind the existing access code. Unauthenticated callers get no audio |
| Usage tracking | **None in the Usage tab** for v1. Log characters server-side only |
| Other languages | Optional `tts` field in `LanguageConfig`; only `nl` is filled in at first |

## Non-goals (v1)
Autoplay, prefetching, browser `speechSynthesis` fallback, audio on the card back / example sentences / word pills /
search suggestions, playback speed control, keyboard shortcut, Flemish voices, server-side or cross-device audio
storage, a TTS counter in the Usage tab, other TTS vendors, streaming playback.

## External prerequisites (outside the code)
1. `ELEVENLABS_API_KEY` on Vercel (Production and Preview) and as a secret in the dev environment.
2. The chosen Dutch `voiceId`.
3. Network access to `api.elevenlabs.io` in any environment that tests this for real.
4. **Unverified:** ElevenLabs' terms on storing generated audio. Owner to skim the Terms of Use (Output licence) before
   release. Caching your own paid-plan output for your own use is believed low risk but was not confirmed.

---

## 1. Language config
Add one optional field. A language **without** it has no speaker button. Nothing else changes per language.

```ts
// lib/languages/types.ts, inside LanguageConfig
/** Pronunciation voice. Absent = no speaker button for this language. */
tts?: {
  /** ElevenLabs voice id. Not a secret. */
  voiceId: string;
  /** ElevenLabs model id, e.g. "eleven_multilingual_v2". Change here to swap models (e.g. Flash). */
  model: string;
};
```
- `nl.ts` gets `tts: { voiceId: "<owner picks>", model: "eleven_multilingual_v2" }`. Until the voice id exists the field
  is left out, so the feature ships dark and nothing visible changes.
- Provider is **not** abstracted (one vendor, one use). Add an abstraction only when a second vendor is real.

## 2. API: `POST /api/speak`
File `app/api/speak/route.ts`, `runtime = "nodejs"`, `maxDuration = 30`. Mirrors `/api/insight`.

**Request** (Zod): `{ entry: string (trimmed, 1–200), target: "nl" | "de" | "fr" | "it" }`. `target` must be a known
code, never free text.

**Order of checks** (same as insight):
1. Rate limit: `rateLimit("tts:" + clientIp(req))`, **same limit, separate bucket** from the LLM route. Over limit →
   429 with `retry-after`.
2. Access: `accessAllowed(req)` else 401 `Access code missing or incorrect.`
3. **Fail closed in production:** if `ACCESS_CODE` is **not** set and `NODE_ENV === "production"`, return 503
   `Pronunciation is disabled: this site has no access code.` Rationale: with no code the guard lets everyone in, and
   this route spends money per call. (Deliberately stricter than `/api/insight`.)
4. Parse body → 400 `entry must be 1-200 characters`.
5. `CONFIGS[target].tts` missing → 400 `No pronunciation voice for this language.`
6. `ELEVENLABS_API_KEY` missing → 500 generic `The server is not configured for pronunciation.` (log the detail).

**Upstream call:** `POST https://api.elevenlabs.io/v1/text-to-speech/{voiceId}?output_format=mp3_44100_128`
- Header `xi-api-key: $ELEVENLABS_API_KEY`, `content-type: application/json`.
- Body `{ "text": entry, "model_id": tts.model }`. Do **not** send `language_code` unless the current ElevenLabs docs
  confirm `eleven_multilingual_v2` accepts it. Check the docs at build time; don't guess from memory.
- Speak the entry **as stored** (article included, e.g. `de fiets`).
- Server-only key; it must never reach the client bundle or a response.

**Responses**
- 200: raw MP3 bytes, `content-type: audio/mpeg`, `cache-control: private, no-store` (the browser cache is managed by
  the client, so no CDN or shared cache may keep an authenticated response).
- Upstream 429 → 429 `The voice service is busy. Try again shortly.`
- Upstream 401/402/403 (bad key, out of credits) → 502 `Could not generate audio.` and `console.error` the status (never
  the body or the key).
- Any other failure → 502 `Could not generate audio.` Never leak raw provider errors.
- Success log, like insight: `console.log("tts usage", JSON.stringify({ chars: entry.length, model, voiceId }))`.

`.env.example` and the README get `ELEVENLABS_API_KEY=`.

## 3. Client audio module: `lib/tts-client.ts`
Pure logic with injected dependencies (`fetch`, a `CacheStorage`-like object) so it runs under the existing node-only
vitest (`lib/**/*.test.ts`). No DOM needed in tests.

```ts
export function ttsCacheKey(lang: LanguageCode, entryKey: string, tts: { voiceId: string; model: string }): string;
export async function getSpeech(args: { entry: string; lang: LanguageCode; tts: TtsConfig; deps?: Deps }): Promise<Blob>;
export async function forgetSpeech(lang: LanguageCode, entryKey: string, deps?: Deps): Promise<void>;
```

**Cache key.** A synthetic same-origin URL string, e.g. `/tts/<lang>/<entryKey>?v=<voiceId>-<model>`. `entryKey` is the
existing `entryKey()` (so German `Essen` and `essen` stay distinct), **passed through `encodeURIComponent` before it goes
into the path**. Saved words can contain `#`, `?` or `/`, and the Cache API ignores URL fragments, so an unencoded
`foo#bar` and `foo#baz` would collapse to one key and play each other's audio. Including voice and model means
**changing the voice or model automatically regenerates**. Store in `caches.open("tts-v1")`.

**Service worker.** `public/sw.js` deletes every cache except `langcards-v2` when it activates, which would wipe
`tts-v1` on every app update (and break offline playback). Change its cleanup to keep `tts-v1` too, e.g. keep any cache
in an allow-list `[CACHE, "tts-v1"]`. Do **not** version `tts-v1` into `CACHE`; the audio must outlive app releases.

**`getSpeech` algorithm**
1. Cache hit → return the stored blob. **Zero network calls.** Works offline.
2. Else, if an in-flight request for the same key exists in a module-level `Map<key, Promise<Blob>>`, return that
   same promise. **Rapid repeated taps share one request.**
3. Else `POST /api/speak` (`credentials: "same-origin"`, body `{ entry, target }`), on 200 write the blob to the cache,
   remove the key from the in-flight map (success **or** failure), return the blob.
4. Errors throw a `TtsError { message, status }` shaped like `InsightError`. 401 → "needs an access code".
5. If `caches` is unavailable (private mode, blocked, SSR) the module still works, just without persistence. All cache
   access is wrapped in try/catch, like `lib/storage.ts`.

**`forgetSpeech`** deletes every variant for that language + word using `cache.delete(req, { ignoreSearch: true })`, so
removed words don't leave audio behind regardless of which voice made it. Called from `confirmDelete` in
`app/flashcards.tsx`. Failures are ignored.

Size note: ~24 KB per word at 128 kbps; 1,000 words ≈ 24 MB. No eviction in v1.

## 4. UI (`app/flashcards.tsx`, `app/globals.css`)
**Visibility.** Render the button only when `cfg.tts` exists **and** the card is not flipped. Flipping to the back or
leaving the Cards tab stops any playing audio.

**Structure (important).** The card front is already a `role="button"` that flips on click, Enter and Space. The speaker
button must **not** be inside it (nested interactive elements, and a tap would flip the card). Render it as a **sibling**
of `.card` inside `.scene`, absolutely positioned top-right and above the card (`z-index`). Its click handler calls
`stopPropagation()` as belt and braces.

**States**
| State | Look | Behaviour |
| --- | --- | --- |
| idle | speaker icon, `aria-label` "Pronounce *word*" | tap → `getSpeech` → play |
| loading | existing `.spin` spinner, `aria-busy` | extra taps are ignored (they would share the in-flight request anyway) |
| playing | icon with playing state | tap again → `currentTime = 0` and play again (restart) |
| disabled: locked | disabled, tooltip/short text "Unlock in Settings" | when `session.required && !session.unlocked` |
| disabled: error | disabled, short message in an `aria-live` region | message from `TtsError`; **clears when the card changes** |

Respect `prefers-reduced-motion` (no animated icon; the spinner already follows the existing rule).

**Playback.** One shared `HTMLAudioElement` for the whole component. Play from `URL.createObjectURL(blob)`; revoke the
URL when playback ends or the element is reused. Starting a new card pauses the element.

**Stale guard.** Same idea as `reqId`: if the card changed while audio was being generated, **still cache the audio**
(it was paid for) but **do not play it** on the new card.

**iOS gesture risk.** iOS Safari may reject `play()` after an `await`, because the user gesture has expired by the time
the network returns. Mitigation, no extra code path needed: on `NotAllowedError` show "Tap again to play". The audio is
already cached, so the second tap plays instantly inside a fresh gesture. Must be checked on a real iPhone.

**Strings.** New `tts` group in `lib/i18n/types.ts`, `en.ts`, `nl.ts` (the type forces both): `play(word)`, `loading`,
`needsAccess`, `failed`, `tooManyRequests`, `tapAgain`.

## 5. Acceptance criteria
- With `tts` configured for `nl` and a key set: tapping the speaker on a Dutch card plays the word in the chosen voice.
  A second tap (any number, any speed) plays the **cached** audio with **no additional request** (test: N rapid taps on an
  uncached word → exactly **one** request; further taps → zero).
- After a reload, and with the network off, a previously heard word still plays.
- A service-worker update (new `CACHE` version) does **not** delete cached audio: a previously heard word still plays offline afterwards.
- Unlocked-only: with `ACCESS_CODE` set and no session cookie, `/api/speak` returns 401 and the UI shows the locked state.
  With `ACCESS_CODE` unset in production, `/api/speak` returns 503.
- Changing `voiceId` or `model` in config makes the next tap regenerate; removing a word deletes its cached audio.
- No button on a language without `tts`; no button on the card back; the card still flips from Enter/Space/click, and
  tapping the speaker never flips it.
- A failure (402, 429, offline + uncached, missing key) disables the button with a short message and leaves the rest of
  the app working. No key, stack trace or raw provider body in any response.
- Rate limiting: audio taps do not consume the insight quota (separate bucket), and 31 requests inside a minute from one IP
  get a 429.
- `pnpm lint`, `pnpm test` and `pnpm build` pass. Verified manually on desktop Chrome, a real iPhone Safari (gesture
  behaviour above) and Android Chrome.

### Tests (vitest, node)
- `lib/tts-client.test.ts`: `foo#bar` and `foo#baz` (and entries with `?` or `/`) get **distinct** cache keys; cache hit makes zero fetches; concurrent calls share one fetch; the in-flight entry is removed
  after both success and failure; the cache key changes with voice/model/language and keeps German case distinct;
  `forgetSpeech` removes all variants; works when `caches` is unavailable.
- `app/api/speak/route.test.ts` (or `lib/speak.test.ts` if the handler logic is extracted): the order of checks (429 → 401 →
  503 → 400); separate rate bucket; language without `tts` → 400; upstream error mapping; the key never appears in a body.

## 6. Build order (smallest slices; ship each)
1. `tts` field on `LanguageConfig` (unset everywhere) + `/api/speak` + route tests. Ships dark.
2. `lib/tts-client.ts` + tests (cache, dedupe, forget).
3. i18n strings + `SpeakButton` in `.scene` + states, behind `cfg.tts`.
4. Wire `forgetSpeech` into `confirmDelete`; keep `tts-v1` in the `public/sw.js` activation cleanup (section 3);
   `.env.example`, README.
5. Set the real Dutch `voiceId`; manual check on desktop, iPhone, Android. **Release.**
6. **Rollout to de, fr, it (config only, one language per PR).** For each: audition a voice for that language in the Voice
   Library, add `tts: { voiceId, model }` to its config, listen to its five `placeholderWords`, merge. No code changes.
   (`eleven_multilingual_v2` covers all four per ElevenLabs' language list.)

## 7. Open questions (defaults chosen, change if you disagree)
1. **Fail-closed without an access code in production** (section 2, check 3). New in this spec, not discussed in the grill.
   Default: on, because the route spends money per call. Say so if you'd rather it behave like `/api/insight`.
2. **Retry after an error:** the button stays disabled until the card changes; there is no in-place retry. Default: keep it
   simple. A "Try again" is a small follow-up if it annoys you.
3. **Storage terms** (prerequisite 4) are unverified.
4. **`language_code` parameter** with `eleven_multilingual_v2`: omit unless the docs confirm it (section 2).
5. **iOS Safari gesture behaviour** is mitigated by the "tap again" path but needs a real-device check.
6. **Pricing figures** (about $0.10 per 1,000 characters on Multilingual v2; 30k credits on Starter) come mostly from
   secondary sources. Check ElevenLabs' pricing page before relying on them.
