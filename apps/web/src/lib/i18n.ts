"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import messages from "./zh-CN.json";

export type Locale = "en" | "zh-CN";
const preference = "argus-language";
const event = "argus-language-change";
let inMemory: Locale | undefined;
const translations: Record<string, string> = messages;

function browserLocale(): Locale {
  return navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function snapshot(): Locale {
  if (inMemory) return inMemory;
  try {
    const value = localStorage.getItem(preference);
    if (value === "en" || value === "zh-CN") return value;
  } catch {}
  return browserLocale();
}

function subscribe(update: () => void) {
  function onStorage(e: StorageEvent) {
    if (e.key && e.key !== preference) return;
    inMemory = undefined;
    update();
  }
  window.addEventListener(event, update);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(event, update);
    window.removeEventListener("storage", onStorage);
  };
}

export function setLocale(locale: Locale) {
  inMemory = locale;
  try { localStorage.setItem(preference, locale); } catch {}
  window.dispatchEvent(new Event(event));
}

export const LanguageContext = createContext<Locale>("en");

export function useLocalePreference(): Locale {
  return useSyncExternalStore<Locale>(subscribe, snapshot, () => "en");
}

export function useLocale(): Locale {
  return useContext(LanguageContext);
}

type Slot = string | number;
export type Translate = (key: string, ...values: Slot[]) => string;

function translator(locale: Locale): Translate {
  return (key, ...values) => {
    const text = locale === "zh-CN" && Object.hasOwn(translations, key) ? translations[key] : key;
    if (!values.length) return text;
    return text.replace(/\{(\d+)\}/g, (original, index) => String(values[Number(index)] ?? original));
  };
}

const translators = { en: translator("en"), "zh-CN": translator("zh-CN") };

export function searchKeywords(label: string) {
  return [label, translators["zh-CN"](label)];
}

export function useT(): Translate {
  return translators[useLocale()];
}

export function currentLocale(): Locale {
  return typeof window === "undefined" ? "en" : snapshot();
}

export function translateNow(key: string, ...values: Slot[]) {
  return translators[currentLocale()](key, ...values);
}
