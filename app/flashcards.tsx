"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { InsightError, fetchDescription, fetchInsight } from "@/lib/insight-client";
import { CONFIGS, LANGUAGE_CODES, themeCss, type LanguageCode } from "@/lib/languages";
import type { BackMode, Description, Insight } from "@/lib/schema";
import { getSession, lock, unlock, type SessionState } from "@/lib/session-client";
import { BUILD } from "@/lib/build-info";
import { APP_NAME, buildMessages, type Messages } from "@/lib/i18n";
import { getItem, keysFor, migrateCaches, readBackMode, readLang, removeItem, saveLang, setItem } from "@/lib/storage";
import { emptyUsage, recordCall, recordError, type UsageTotals } from "@/lib/usage";
import { TtsError, getSpeech } from "@/lib/tts-client";
import { playBlob, primeAudio, restart, stopPlayback } from "@/lib/tts-player";
import { entryKey, parseWords, shuffled } from "@/lib/words";

type Tab = "cards" | "words" | "settings" | "usage";
type TtsState = { status: "idle" } | { status: "loading" } | { status: "playing" } | { status: "tapAgain" } | { status: "error"; message: string };
type BackState<T = Insight> =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string; needsAccess?: boolean }
  | { status: "ok"; data: T };

export default function Flashcards() {
  const [ready, setReady] = useState(false);
  const [tab, setTab] = useState<Tab>("cards");
  const [langCode, setLangCode] = useState<LanguageCode>("nl"); // language being learned
  const [raw, setRaw] = useState(""); // saved words, newline-separated
  const [draft, setDraft] = useState(""); // new words typed but not yet saved
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [shuffleOn, setShuffleOn] = useState(true);
  const [deck, setDeck] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [insights, setInsights] = useState<Record<string, Insight>>({});
  const [session, setSession] = useState<SessionState | null>(null);
  const [codeInput, setCodeInput] = useState("");
  const [sessionMsg, setSessionMsg] = useState("");
  const [descriptions, setDescriptions] = useState<Record<string, Description>>({});
  const [backMode, setBackMode] = useState<BackMode>("en"); // saved UI + card-back language
  const [pendingMode, setPendingMode] = useState<BackMode>("en"); // staged in Settings until "Save settings"
  const [pendingShuffle, setPendingShuffle] = useState(true);
  const [settingsSaved, setSettingsSaved] = useState(false);
  const [usage, setUsage] = useState<UsageTotals>(emptyUsage);
  const [flipped, setFlipped] = useState(false);
  const [fetchState, setFetchState] = useState<BackState<never>>({ status: "idle" });
  const [query, setQuery] = useState(""); // Cards-tab typeahead
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeHit, setActiveHit] = useState(0);

  const [tts, setTts] = useState<TtsState>({ status: "idle" }); // pronunciation button on the card front

  const reqId = useRef(0);
  const ttsToken = useRef(0); // bumped whenever audio must be abandoned (card change, flip, tab change)
  const readyRef = useRef<{ word: string; blob: Blob } | null>(null); // fetched but blocked by autoplay rules: next tap plays it synchronously
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const backRef = useRef<HTMLDivElement>(null);

  const cfg = CONFIGS[langCode];
  const KEYS = useMemo(() => keysFor(langCode), [langCode]);

  /** Abandon any pronunciation in progress: stop playback, ignore a request still in flight, clear its message. */
  const stopAudio = useCallback(() => {
    ttsToken.current++;
    readyRef.current = null;
    stopPlayback();
    setTts((s) => (s.status === "idle" ? s : { status: "idle" }));
  }, []);

  useEffect(() => stopAudio, [stopAudio]); // on unmount

  // Load everything saved for one language (client only).
  const hydrate = useCallback((code: LanguageCode) => {
    stopAudio();
    const k = keysFor(code);
    migrateCaches(k); // old Dutch-specific cache field names -> language-neutral ones
    const d = getItem<string[]>(k.deck, []);
    const i = Math.min(getItem<number>(k.index, 0), Math.max(d.length - 1, 0));
    reqId.current++; // drop any in-flight request for the previous language
    setLangCode(code);
    setRaw(getItem<string>(k.raw, ""));
    const sh = getItem<boolean>(k.shuffle, true);
    setShuffleOn(sh);
    setPendingShuffle(sh);
    setDeck(d);
    setIndex(i);
    setInsights(getItem<Record<string, Insight>>(k.insights, {}));
    setDescriptions(getItem<Record<string, Description>>(k.descriptions, {}));
    const lang: BackMode = readBackMode(k);
    setBackMode(lang);
    setPendingMode(lang);
    removeItem(k.access); // legacy plaintext access code from older versions
    setUsage(getItem<UsageTotals>(k.usage, emptyUsage()));
    setDraft("");
    setQuery("");
    setFlipped(false);
    setFetchState({ status: "idle" });
    setSettingsSaved(false);
    return d.length;
  }, [stopAudio]);

  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    const n = hydrate(readLang());
    if (!n) setTab("words");
    setReady(true);
    /* eslint-enable react-hooks/set-state-in-effect */
    getSession()
      .then(setSession)
      .catch(() => setSession(null));
  }, [hydrate]);

  const switchLanguage = (code: LanguageCode) => {
    if (code === langCode) return;
    saveLang(code);
    hydrate(code);
  };

  const messages = useMemo(() => buildMessages(cfg), [cfg]);
  const t = messages[backMode];

  // Accent colour follows the language being learned.
  useEffect(() => {
    let el = document.getElementById("lang-theme");
    if (!el) {
      el = document.createElement("style");
      el.id = "lang-theme";
      document.head.appendChild(el);
    }
    el.textContent = themeCss(cfg);
  }, [cfg]);


  // Keep the tab title and <html lang> in the chosen language.
  useEffect(() => {
    document.title = `${APP_NAME} · ${t.deckName}`;
    document.documentElement.lang = t.locale;
  }, [t]);

  const word = deck[index];
  const cached = word ? insights[entryKey(word, cfg.caseSensitiveKeys)] : undefined;
  const cachedNl = word ? descriptions[entryKey(word, cfg.caseSensitiveKeys)] : undefined;
  const back: BackState = cached ? { status: "ok", data: cached } : fetchState;
  const backNl: BackState<Description> = cachedNl ? { status: "ok", data: cachedNl } : fetchState;
  const savedWords = parseWords(raw, cfg.caseSensitiveKeys);
  const draftCount = parseWords(draft, cfg.caseSensitiveKeys).length;
  const count = parseWords(`${raw}\n${draft}`, cfg.caseSensitiveKeys).length;
  const hasExplanation = (w: string) => {
    const k = entryKey(w, cfg.caseSensitiveKeys);
    return k in insights || k in descriptions;
  };
  const hits = (() => {
    const q = foldForSearch(query.trim());
    if (!q) return [];
    return deck
      .map((w, i) => ({ w, i }))
      .filter(({ w }) => foldForSearch(w).includes(q))
      .sort((a, b) => Number(foldForSearch(b.w).startsWith(q)) - Number(foldForSearch(a.w).startsWith(q)) || a.i - b.i)
      .slice(0, 8);
  })();

  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (pendingDelete && !d.open) d.showModal();
    else if (!pendingDelete && d.open) d.close();
  }, [pendingDelete]);

  const showTab = useCallback(
    (t: Tab) => {
      if (t !== "cards") stopAudio();
      setTab(t);
      if (t === "words") requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
    },
    [stopAudio],
  );

  const resetCard = useCallback((nextIndex: number) => {
    stopAudio();
    reqId.current++; // invalidate any in-flight response
    setIndex(nextIndex);
    setFlipped(false);
    setFetchState({ status: "idle" });
    setItem(KEYS.index, nextIndex);
    if (backRef.current) backRef.current.scrollTop = 0;
  }, [KEYS, stopAudio]);

  const loadInsight = useCallback(
    async (force: boolean, lang: BackMode = backMode) => {
      if (!word) return;
      const key = entryKey(word, cfg.caseSensitiveKeys);
      if (!force && (lang === "native" ? descriptions[key] : insights[key])) return;
      const my = ++reqId.current;
      setFetchState({ status: "loading" });
      try {
        let u;
        if (lang === "native") {
          const res = await fetchDescription(word, langCode);
          u = res.usage;
          setDescriptions((prev) => {
            const next = { ...prev, [key]: res.insight };
            setItem(KEYS.descriptions, next);
            return next;
          });
        } else {
          const res = await fetchInsight(word, langCode);
          u = res.usage;
          setInsights((prev) => {
            const next = { ...prev, [key]: res.insight };
            setItem(KEYS.insights, next);
            return next;
          });
        }
        if (u) {
          setUsage((prev) => {
            const next = recordCall(prev, u);
            setItem(KEYS.usage, next);
            return next;
          });
        }
        if (my === reqId.current) setFetchState({ status: "idle" });
      } catch (err) {
        setUsage((prev) => {
          const next = recordError(prev);
          setItem(KEYS.usage, next);
          return next;
        });
        if (my !== reqId.current) return;
        setFetchState({
          status: "error",
          message: err instanceof InsightError ? err.message : messages[lang].cards.loadFailed,
          needsAccess: err instanceof InsightError && err.status === 401,
        });
      }
    },
    [word, insights, descriptions, backMode, langCode, cfg, messages, KEYS],
  );

  const saveSettings = () => {
    const langChanged = pendingMode !== backMode;
    const shuffleChanged = pendingShuffle !== shuffleOn;
    setItem(KEYS.shuffle, pendingShuffle);
    setShuffleOn(pendingShuffle);
    if (langChanged) {
      setBackMode(pendingMode);
      setItem(KEYS.backLang, pendingMode);
      reqId.current++; // drop any in-flight request for the other language
      setFetchState({ status: "idle" });
    }
    if (shuffleChanged) {
      // New order applies to the whole deck, so start again from card 1.
      const nextDeck = pendingShuffle ? shuffled(savedWords) : savedWords;
      setDeck(nextDeck);
      setItem(KEYS.deck, nextDeck);
      resetCard(0);
    } else if (langChanged && flipped) {
      void loadInsight(false, pendingMode);
    }
    setSettingsSaved(true);
  };

  const flip = useCallback(() => {
    if (!deck.length) return;
    if (!flipped) {
      stopAudio();
      setFlipped(true);
      void loadInsight(false);
    } else {
      setFlipped(false);
    }
  }, [deck.length, flipped, loadInsight, stopAudio]);

  const startAudio = async (blob: Blob, token: number, forWord: string) => {
    try {
      await playBlob(blob, () => {
        if (ttsToken.current === token) setTts({ status: "idle" });
      });
      if (token === ttsToken.current) setTts({ status: "playing" });
    } catch (err) {
      if (token !== ttsToken.current) return;
      if ((err as DOMException)?.name === "NotAllowedError") {
        // The browser dropped the gesture while we were fetching (iOS). The audio is ready: the next tap plays it at once.
        readyRef.current = { word: forWord, blob };
        setTts({ status: "tapAgain" });
      } else {
        setTts({ status: "error", message: t.tts.failed });
      }
    }
  };

  const speak = async () => {
    const conf = cfg.tts;
    if (!conf || !word || tts.status === "loading") return;
    primeAudio(); // created inside the tap, so it counts as user-initiated
    if (tts.status === "playing") {
      restart(); // tapping again starts over
      return;
    }
    const ready = readyRef.current;
    if (ready && ready.word === word) {
      readyRef.current = null;
      void startAudio(ready.blob, ++ttsToken.current, word);
      return;
    }
    const token = ++ttsToken.current;
    setTts({ status: "loading" });
    try {
      const blob = await getSpeech({ entry: word, lang: langCode, tts: conf });
      if (token !== ttsToken.current) return; // card changed meanwhile: the audio is cached, but don't play it on another card
      await startAudio(blob, token, word);
    } catch (err) {
      if (token !== ttsToken.current) return;
      const status = err instanceof TtsError ? err.status : undefined;
      setTts({ status: "error", message: status === 401 ? t.tts.needsAccess : status === 429 ? t.tts.tooManyRequests : t.tts.failed });
    }
  };

  const go = useCallback(
    (delta: number) => {
      const n = index + delta;
      if (n < 0 || n >= deck.length) return;
      resetCard(n);
    },
    [index, deck.length, resetCard],
  );

  const confirmDelete = () => {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!target) return;
    const key = entryKey(target, cfg.caseSensitiveKeys);
    const nextSaved = savedWords.filter((w) => entryKey(w, cfg.caseSensitiveKeys) !== key).join("\n");
    const nextDeck = deck.filter((w) => entryKey(w, cfg.caseSensitiveKeys) !== key);
    setRaw(nextSaved);
    setItem(KEYS.raw, nextSaved);
    setDeck(nextDeck);
    setItem(KEYS.deck, nextDeck);
    resetCard(Math.min(index, Math.max(nextDeck.length - 1, 0)));
  };

  const saveWords = () => {
    const cs = cfg.caseSensitiveKeys;
    const merged = parseWords(`${raw}\n${draft}`, cs);
    const known = new Set(savedWords.map((w) => entryKey(w, cs)));
    const added = parseWords(draft, cs).filter((w) => !known.has(entryKey(w, cs)));
    const mergedKeys = new Set(merged.map((w) => entryKey(w, cs)));
    // Just-added words first, then everything else in its existing order.
    const addedKeys = new Set(added.map((w) => entryKey(w, cs)));
    const rest = deck.filter((w) => mergedKeys.has(entryKey(w, cs)) && !addedKeys.has(entryKey(w, cs)));
    const restKeys = new Set(rest.map((w) => entryKey(w, cs)));
    const orphans = merged.filter((w) => !addedKeys.has(entryKey(w, cs)) && !restKeys.has(entryKey(w, cs)));
    const nextDeck = [...added, ...rest, ...(shuffleOn ? shuffled(orphans) : orphans)];
    const mergedRaw = merged.join("\n");
    setRaw(mergedRaw);
    setDraft("");
    setQuery("");
    setItem(KEYS.raw, mergedRaw);
    setItem(KEYS.deck, nextDeck);
    setDeck(nextDeck);
    resetCard(added.length ? 0 : Math.min(index, Math.max(nextDeck.length - 1, 0)));
    setTab("cards");
  };

  const jumpTo = (i: number) => {
    resetCard(i);
    setQuery("");
    setSearchOpen(false);
    setActiveHit(0);
  };

  // Keyboard: Space flips, arrows navigate (ignored while typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (tab !== "cards") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT")) return;
      if (e.key === " " && !(t && t.tagName === "BUTTON")) {
        e.preventDefault();
        flip();
      } else if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [tab, flip, go]);

  if (!ready) return <div className="app" />;

  const hasDeck = deck.length > 0;
  const lockedOut = !!session?.required && !session.unlocked;
  const long = !!word && (word.length > 22 || word.split(" ").length > 3);

  return (
    <div className="app">
      <header>
        <h1>
          Lang<span>cards</span>
        </h1>
        <nav role="tablist" aria-label={t.tabs.aria}>
          <button role="tab" id="tab-cards" aria-selected={tab === "cards"} aria-controls="panel-cards" onClick={() => showTab("cards")}>
            {t.tabs.cards}
          </button>
          <button role="tab" id="tab-words" aria-selected={tab === "words"} aria-controls="panel-words" onClick={() => showTab("words")}>
            {t.tabs.words}
          </button>
          <button role="tab" id="tab-settings" aria-selected={tab === "settings"} aria-controls="panel-settings" onClick={() => showTab("settings")}>
            {t.tabs.settings}
          </button>
          <button role="tab" id="tab-usage" aria-selected={tab === "usage"} aria-controls="panel-usage" onClick={() => showTab("usage")}>
            {t.tabs.usage}
          </button>
        </nav>
      </header>

      <section className="panel" id="panel-cards" role="tabpanel" aria-labelledby="tab-cards" hidden={tab !== "cards"}>
        {hasDeck ? (
          <div id="deck">
            <div className="search">
              <input
                type="search"
                role="combobox"
                aria-expanded={searchOpen && query.trim() !== ""}
                aria-controls="search-hits"
                aria-autocomplete="list"
                aria-activedescendant={hits.length ? `hit-${activeHit}` : undefined}
                aria-label={t.cards.searchAria}
                placeholder={t.cards.searchPlaceholder}
                autoComplete="off"
                spellCheck={false}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSearchOpen(true);
                  setActiveHit(0);
                }}
                onFocus={() => setSearchOpen(true)}
                onBlur={() => setSearchOpen(false)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" && hits.length) {
                    e.preventDefault();
                    setActiveHit((h) => (h + 1) % hits.length);
                  } else if (e.key === "ArrowUp" && hits.length) {
                    e.preventDefault();
                    setActiveHit((h) => (h - 1 + hits.length) % hits.length);
                  } else if (e.key === "Enter" && hits[activeHit]) {
                    e.preventDefault();
                    jumpTo(hits[activeHit].i);
                  } else if (e.key === "Escape") {
                    setQuery("");
                    setSearchOpen(false);
                  }
                }}
              />
              {searchOpen && query.trim() !== "" && (
                <ul className="hits" id="search-hits" role="listbox" aria-label={t.cards.searchAria}>
                  {hits.length === 0 && <li className="none">{t.cards.noMatches}</li>}
                  {hits.map(({ w, i }, n) => (
                    <li
                      key={w}
                      id={`hit-${n}`}
                      role="option"
                      aria-selected={n === activeHit}
                      className={hasExplanation(w) ? "done" : undefined}
                      onMouseDown={(e) => {
                        e.preventDefault(); // keep input focus until we handle the pick
                        jumpTo(i);
                      }}
                      onMouseEnter={() => setActiveHit(n)}
                    >
                      <span lang={cfg.code}>{w}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="progress">
              <span>
                {t.cards.progress(index + 1, deck.length)}
              </span>
              <div className="bar">
                <i style={{ width: `${((index + 1) / deck.length) * 100}%` }} />
              </div>
            </div>
            <div className="scene">
              {cfg.tts && !flipped && (
                <>
                  <button
                    type="button"
                    className={`speak${tts.status === "playing" ? " playing" : ""}`}
                    onClick={(e) => {
                      e.stopPropagation(); // never flips the card
                      void speak();
                    }}
                    disabled={tts.status === "loading" || tts.status === "error" || lockedOut}
                    aria-busy={tts.status === "loading"}
                    aria-label={t.tts.play(word)}
                    title={lockedOut ? t.tts.needsAccess : t.tts.play(word)}
                  >
                    {tts.status === "loading" ? (
                      <span className="spin" aria-hidden="true" />
                    ) : (
                      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M11 5 6 9H3v6h3l5 4V5z" />
                        <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                        <path d="M18.5 5.5a9 9 0 0 1 0 13" />
                      </svg>
                    )}
                  </button>
                  <div className="speak-msg" role="status" aria-live="polite">
                    {tts.status === "loading" ? t.tts.loading : tts.status === "tapAgain" ? t.tts.tapAgain : tts.status === "error" ? tts.message : ""}
                  </div>
                </>
              )}
              <div className={`card${flipped ? " flipped" : ""}`}>
                <div
                  className="face card-front"
                  tabIndex={0}
                  role="button"
                  aria-label={t.cards.flipAria}
                  onClick={flip}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      flip();
                    }
                  }}
                >
                  <span className="tag">{t.targetLanguage}</span>
                  <div className={`word${long ? " long" : ""}`} lang={cfg.code}>
                    {word}
                  </div>
                  <span className="hint">{t.cards.hint}</span>
                </div>
                <div className="face card-back" ref={backRef} aria-live="polite">
                  <span className="tag">{t.cards.backTag}</span>
                  <div className="back-nl" lang={cfg.code}>
                    {word}
                  </div>
                  {backMode === "native" ? (
                    <BackShell t={t} state={backNl} onRetry={() => void loadInsight(true)} onSettings={() => showTab("settings")}>
                      {(d) => (
                        <>
                          <p className="uitleg" lang={cfg.code}>
                            {d.explanation}
                          </p>
                          {d.grammar?.length > 0 && (
                            <div className="sec">
                              <h3 lang={cfg.code}>{t.cards.grammar}</h3>
                              <ul className="gram" lang={cfg.code}>
                                {d.grammar.map((g) => (
                                  <li key={g.word}>
                                    <b lang={cfg.code}>{g.word}</b> <span>{g.kind}</span>
                                    {g.details && <span> · {g.details}</span>}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </>
                      )}
                    </BackShell>
                  ) : (
                    <BackShell t={t} state={back} onRetry={() => void loadInsight(true)} onSettings={() => showTab("settings")}>
                      {(d) => <EnglishBody d={d} t={t} code={cfg.code} />}
                    </BackShell>
                  )}
                </div>
              </div>
            </div>
            <div className="controls">
              <button className="btn" onClick={() => go(-1)} disabled={index === 0}>
                {t.cards.prev}
              </button>
              <button className="btn primary" onClick={flip}>
                {flipped ? t.cards.flipBack : t.cards.flip}
              </button>
              <button className="btn" onClick={() => go(1)} disabled={index === deck.length - 1}>
                {t.cards.next}
              </button>
            </div>
            <div className="kbd">{t.cards.keys}</div>
          </div>
        ) : (
          <div className="empty">
            <h2>{t.cards.emptyTitle}</h2>
            <p>{t.cards.emptyBody}</p>
            <button className="btn primary" onClick={() => showTab("words")}>
              {t.cards.openWords}
            </button>
          </div>
        )}
      </section>

      <section className="panel settings" id="panel-words" role="tabpanel" aria-labelledby="tab-words" hidden={tab !== "words"}>
        <label className="title" htmlFor="words">
          {t.words.title}
        </label>
        <p className="help">{t.words.help}</p>
        <textarea
          id="words"
          className="add"
          ref={textareaRef}
          spellCheck={false}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={savedWords.length ? t.words.placeholderMore : t.words.placeholderFirst}
        />
        <div className="row">
          <span className="count">{t.words.count(count)}</span>
          <span className="spacer" />
          {draftCount > 0 && (
            <button
              className="btn ghost"
              onClick={() => {
                setDraft("");
                textareaRef.current?.focus();
              }}
            >
              {t.words.clearNew}
            </button>
          )}
          <button className="btn primary save-words" onClick={saveWords}>
            {t.words.save}
          </button>
        </div>
        {savedWords.length > 0 && (
          <>
            <div className="legend" role="group" aria-label={t.words.legendAria}>
              <span><i className="dot done" aria-hidden="true" /> {t.words.legendExplained}</span>
              <span><i className="dot" aria-hidden="true" /> {t.words.legendPending}</span>
            </div>
            <ul className="pills" aria-label={t.words.savedAria}>
              {savedWords.map((w) => (
                <li key={w} className={`pill${hasExplanation(w) ? " done" : ""}`}>
                  <span lang={cfg.code}>{w}</span>
                  <button type="button" aria-label={t.words.removeAria(w)} onClick={() => setPendingDelete(w)}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="panel settings" id="panel-settings" role="tabpanel" aria-labelledby="tab-settings" hidden={tab !== "settings"}>
        <div className="row backlang" role="radiogroup" aria-label={t.settings.studyLanguage}>
          <span className="title">{t.settings.studyLanguage}</span>
          {LANGUAGE_CODES.map((code) => (
            <label className="check" key={code}>
              <input type="radio" name="studylang" checked={langCode === code} onChange={() => switchLanguage(code)} />{" "}
              {CONFIGS[code].endonym}
            </label>
          ))}
        </div>
        <p className="help">{t.settings.studyLanguageHelp}</p>

        {session && !session.required && <p className="help">{t.settings.accessNotRequired}</p>}
        {session?.required && (
          <>
            <label className="title access" htmlFor="access">
              {t.settings.accessCode}
            </label>
            {session.unlocked ? (
              <div className="row">
                <span className="count">{t.settings.unlocked}</span>
                <span className="spacer" />
                <button
                  className="btn ghost"
                  onClick={() => {
                    setSessionMsg("");
                    lock().then(setSession, (e: Error) => setSessionMsg(e.message));
                  }}
                >
                  {t.settings.lock}
                </button>
              </div>
            ) : (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  setSessionMsg("");
                  unlock(codeInput).then(
                    (s) => {
                      setCodeInput("");
                      setSession(s);
                    },
                    (err: Error) => setSessionMsg(err.message),
                  );
                }}
              >
                <input
                  id="access"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value)}
                  placeholder={t.settings.accessPlaceholder}
                />
                <button className="btn primary" type="submit" disabled={!codeInput}>
                  {t.settings.unlock}
                </button>
              </form>
            )}
            {sessionMsg && <p className="help" role="alert">{sessionMsg}</p>}
          </>
        )}
        <div className="row backlang" role="radiogroup" aria-label={t.settings.language}>
          <span className="title">{t.settings.language}</span>
          <label className="check">
            <input
              type="radio"
              name="backlang"
              checked={pendingMode === "en"}
              onChange={() => {
                setPendingMode("en");
                setSettingsSaved(false);
              }}
            />{" "}
            {t.settings.optionEn}
          </label>
          <label className="check">
            <input
              type="radio"
              name="backlang"
              checked={pendingMode === "native"}
              onChange={() => {
                setPendingMode("native");
                setSettingsSaved(false);
              }}
            />{" "}
            {t.settings.optionNative}
          </label>
        </div>
        <p className="help">{t.settings.languageHelp}</p>
        <div className="row">
          <label className="check">
            <input
              type="checkbox"
              checked={pendingShuffle}
              onChange={(e) => {
                setPendingShuffle(e.target.checked);
                setSettingsSaved(false);
              }}
            />{" "}
            {t.settings.shuffle}
          </label>
          <span className="spacer" />
          {settingsSaved && (
            <span className="count" role="status">
              {t.settings.saved}
            </span>
          )}
          <button className="btn primary" onClick={saveSettings}>
            {t.settings.save}
          </button>
        </div>
      </section>

      <dialog ref={dialogRef} className="confirm" onClose={() => setPendingDelete(null)}>
        <p>
          {pendingDelete && t.words.confirmRemove(pendingDelete)}
        </p>
        <div className="row">
          <span className="spacer" />
          <button className="btn ghost" autoFocus onClick={() => setPendingDelete(null)}>
            {t.words.cancel}
          </button>
          <button className="btn primary" onClick={confirmDelete}>
            {t.words.remove}
          </button>
        </div>
      </dialog>

      <section className="panel" id="panel-usage" role="tabpanel" aria-labelledby="tab-usage" hidden={tab !== "usage"}>
        <UsagePanel
          t={t}
          usage={usage}
          onReset={() => {
            const e = emptyUsage();
            setUsage(e);
            setItem(KEYS.usage, e);
          }}
        />
      </section>
    </div>
  );
}

/** Case- and accent-insensitive form used for typeahead matching. */
function foldForSearch(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function fmtCost(n: number) {
  return n > 0 && n < 0.0001 ? "<$0.0001" : `$${n.toFixed(n < 1 ? 4 : 2)}`;
}

function UsagePanel({ t, usage, onReset }: { t: Messages; usage: UsageTotals; onReset: () => void }) {
  const models = Object.entries(usage.byModel);
  const published = BUILD.time ? new Date(BUILD.time).toLocaleString(t.locale, { dateStyle: "medium", timeStyle: "short" }) : t.usage.unknown;
  const version = [BUILD.ref, BUILD.sha && BUILD.sha !== BUILD.ref ? `(${BUILD.sha})` : ""].filter(Boolean).join(" ") || t.usage.unknown;
  return (
    <div className="usage">
      <dl className="build">
        <div><dt>{t.usage.version}</dt><dd>{version}</dd></div>
        <div><dt>{t.usage.published}</dt><dd>{published}</dd></div>
      </dl>
      <p className="help">{t.usage.help}</p>
      <div className="stats">
        <div><b>{usage.calls}</b><span>{t.usage.calls}</span></div>
        <div><b>{usage.inputTokens.toLocaleString()}</b><span>{t.usage.inputTokens}</span></div>
        <div><b>{usage.outputTokens.toLocaleString()}</b><span>{t.usage.outputTokens}</span></div>
        <div><b>{fmtCost(usage.costUSD)}</b><span>{t.usage.estCost(usage.unpriced > 0)}</span></div>
      </div>
      {usage.errors > 0 && <p className="help">{t.usage.failed(usage.errors)}</p>}
      {models.length > 0 && (
        <table className="usage-table">
          <thead>
            <tr><th>{t.usage.model}</th><th>{t.usage.callsShort}</th><th>{t.usage.in}</th><th>{t.usage.out}</th><th>{t.usage.cost}</th></tr>
          </thead>
          <tbody>
            {models.map(([m, v]) => (
              <tr key={m}>
                <td>{m}</td><td>{v.calls}</td><td>{v.inputTokens.toLocaleString()}</td><td>{v.outputTokens.toLocaleString()}</td><td>{fmtCost(v.costUSD)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row">
        <span className="count">{t.usage.since(new Date(usage.since).toLocaleDateString(t.locale))}</span>
        <span className="spacer" />
        <button className="btn ghost" onClick={onReset}>{t.usage.reset}</button>
      </div>
    </div>
  );
}

function BackShell<T>({
  t,
  state,
  onRetry,
  onSettings,
  children,
}: {
  t: Messages;
  state: BackState<T>;
  onRetry: () => void;
  onSettings: () => void;
  children: (data: T) => React.ReactNode;
}) {
  if (state.status === "loading")
    return (
      <div className="loading">
        <div className="spin" />
        <span>{t.cards.loading}</span>
      </div>
    );
  if (state.status === "error")
    return (
      <div className="err">
        {state.message}
        <br />
        {state.needsAccess && (
          <button className="btn small" onClick={onSettings}>
            {t.cards.openWords}
          </button>
        )}{" "}
        <button className="btn small" onClick={onRetry}>
          {t.cards.retry}
        </button>
      </div>
    );
  if (state.status !== "ok") return null;
  return <>{children(state.data)}</>;
}

function EnglishBody({ d, t, code }: { d: Insight; t: Messages; code: LanguageCode }) {
  return (
    <>
      <div className="back-en">{d.english[0] || "—"}</div>
      {d.english.length > 1 && <div className="alts">{t.cards.alsoLabel} {d.english.slice(1).join(" · ")}</div>}
      {(d.pos || d.forms || d.pronunciation) && (
        <div className="chips">
          {d.pos && <span className="chip hi">{d.pos}</span>}
          {d.forms && <span className="chip">{d.forms}</span>}
          {d.pronunciation && <span className="chip">🔊 {d.pronunciation}</span>}
        </div>
      )}
      {d.examples.length > 0 && (
        <div className="sec">
          <h3>{t.cards.inUse}</h3>
          {d.examples.map((x, i) => (
            <div className="ex" key={i}>
              <div className="nl" lang={code}>{x.text}</div>
              <div className="en">{x.en}</div>
            </div>
          ))}
        </div>
      )}
      {d.notes && (
        <div className="sec">
          <h3>{t.cards.goodToKnow}</h3>
          <p>{d.notes}</p>
        </div>
      )}
      {d.related.length > 0 && (
        <div className="sec">
          <h3>{t.cards.related}</h3>
          <div className="rel">
            {d.related.map((r, i) => (
              <Fragment key={i}>
                <b lang={code}>{r.text}</b>
                <span>{r.en}</span>
              </Fragment>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
