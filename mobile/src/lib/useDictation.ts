// Dictation with the phone's own speech recognition: the words show as they're recognised.

import { ExpoSpeechRecognitionModule as Speech, useSpeechRecognitionEvent } from "expo-speech-recognition";
import { useEffect, useRef, useState } from "react";
import { INTL_LOCALE } from "@web/i18n";
import { useSettings } from "./settings";

// What the phones' recognisers call Latin American Spanish.
const SPOKEN = { en: INTL_LOCALE.en, es: "es-MX" };

export function useDictation(onText: (said: string) => void, onProblem: (text: string) => void) {
  const { t, locale } = useSettings();
  const [listening, setListening] = useState(false);
  const mine = useRef(false); // events reach every screen: only the one that started listens
  const heard = useRef("");

  useSpeechRecognitionEvent("result", (event) => {
    if (!mine.current) return;
    const words = event.results[0]?.transcript ?? "";
    onText((heard.current + words).trim());
    if (event.isFinal) heard.current += `${words} `;
  });
  useSpeechRecognitionEvent("end", () => {
    mine.current = false;
    setListening(false);
  });
  useSpeechRecognitionEvent("error", (event) => {
    if (!mine.current) return;
    if (event.error === "not-allowed") onProblem(t.app.dictationDenied);
    else if (event.error === "no-speech" || event.error === "speech-timeout") onProblem(t.dictationNothing);
    else if (event.error !== "aborted" && event.error !== "interrupted") onProblem(t.app.dictationUnavailable);
  });
  useEffect(
    () => () => {
      if (mine.current) Speech.abort();
    },
    [],
  );

  async function toggle() {
    if (listening) return Speech.stop(); // keeps what was heard
    if (!Speech.isRecognitionAvailable()) return onProblem(t.app.dictationUnavailable);
    if (!(await Speech.requestPermissionsAsync()).granted) return onProblem(t.app.dictationDenied);
    heard.current = "";
    mine.current = true;
    setListening(true);
    Speech.start({ lang: SPOKEN[locale], interimResults: true, addsPunctuation: true });
  }

  /** No more words into the box, once the question is on its way. */
  function cancel() {
    if (!mine.current) return;
    mine.current = false;
    Speech.abort();
    setListening(false);
  }

  return { listening, toggle, cancel };
}
