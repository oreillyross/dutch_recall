"use client";

import { useEffect, useRef, useState } from "react";
import type { LanguageCode, TtsConfig } from "@/lib/languages";
import type { Messages } from "@/lib/i18n";
import { TtsError, getSpeech } from "@/lib/tts-client";

type Status = "idle" | "loading" | "playing";

/**
 * Pronunciation button for a card front. Mount it with `key` set to the card (language + word): a new card then gets
 * fresh state (clears any error, stops the audio) and a late response for the old card is cached but never played.
 * See SPEC-TTS.md section 4.
 */
export function SpeakButton({
  entry,
  lang,
  tts,
  locked,
  t,
}: {
  entry: string;
  lang: LanguageCode;
  tts: TtsConfig;
  locked: boolean;
  t: Messages;
}) {
  const [status, setStatus] = useState<Status>("idle");
  const [msg, setMsg] = useState("");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);
  const alive = useRef(true);

  const release = () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false; // stale guard: a response arriving after this is cached by getSpeech but not played
      audioRef.current?.pause();
      audioRef.current = null;
      release();
    };
  }, []);

  const play = async (blob: Blob) => {
    const audio = (audioRef.current ??= new Audio());
    release();
    urlRef.current = URL.createObjectURL(blob);
    audio.src = urlRef.current;
    audio.currentTime = 0;
    audio.onended = () => {
      if (alive.current) setStatus("idle");
      release();
    };
    await audio.play();
    if (alive.current) setStatus("playing");
  };

  const onTap = async (e: React.MouseEvent) => {
    e.stopPropagation(); // never flip the card
    if (locked || status === "loading" || (msg && msg !== t.tts.tapAgain)) return;
    setMsg("");
    // Already loaded audio on this card: restart it inside this gesture.
    if (audioRef.current && urlRef.current) {
      try {
        audioRef.current.currentTime = 0;
        await audioRef.current.play();
        setStatus("playing");
      } catch {
        setStatus("idle");
      }
      return;
    }
    setStatus("loading");
    try {
      const blob = await getSpeech({ entry, lang, tts });
      if (!alive.current) return;
      await play(blob);
    } catch (err) {
      if (!alive.current) return;
      setStatus("idle");
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        // iOS: the gesture expired during the download. The audio is cached, so the next tap plays instantly.
        setMsg(t.tts.tapAgain);
        setTimeout(() => alive.current && setMsg(""), 4000);
      } else if (err instanceof TtsError) {
        setMsg(err.status === 401 ? t.tts.needsAccess : err.status === 429 ? t.tts.tooManyRequests : t.tts.failed);
      } else {
        setMsg(t.tts.failed);
      }
    }
  };

  const shown = locked ? t.tts.needsAccess : msg;
  const errored = !locked && !!msg && msg !== t.tts.tapAgain;
  return (
    <div className="speak">
      <span className="speak-msg" aria-live="polite">
        {shown}
      </span>
      <button
        type="button"
        className={status === "playing" ? "playing" : undefined}
        aria-label={t.tts.play(entry)}
        title={locked ? t.tts.needsAccess : undefined}
        aria-busy={status === "loading"}
        disabled={locked || errored}
        onClick={onTap}
      >
        {status === "loading" ? (
          <span className="spin" role="status" aria-label={t.tts.loading} />
        ) : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M11 5 6 9H3v6h3l5 4V5z" />
            <path d="M15.5 8.5a5 5 0 0 1 0 7" />
            {status === "playing" && <path d="M18.5 5.5a9 9 0 0 1 0 13" />}
          </svg>
        )}
      </button>
    </div>
  );
}
