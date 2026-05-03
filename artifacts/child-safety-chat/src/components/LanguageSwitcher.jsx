import { useEffect } from "react";
import { useTranslation } from "react-i18next";

// ─── LanguageSwitcher ──────────────────────────────────────────────────────
// Two-pill toggle that flips the app between English and Arabic.
//
// Side-effects on language change (run for BOTH directions, not just on
// the ar flip — we have to switch back to ltr/en when returning to
// English, otherwise the html root stays stuck in rtl):
//   1. i18n.changeLanguage(code)         — react-i18next re-renders all
//                                          useTranslation() consumers.
//   2. document.documentElement.dir      — "rtl" for ar, "ltr" for en.
//                                          Tailwind's logical utilities
//                                          (start/end, ms-/me-) already
//                                          react to this; standard
//                                          left/right utilities will
//                                          mirror visually under most
//                                          modern browsers' bidi flow.
//   3. document.documentElement.lang     — semantic correctness, helps
//                                          screen readers + browser
//                                          spellcheck.
//
// On mount we also reconcile the DOM with whatever i18n.language already
// is, so a future persistence layer (or a deep-link with ?lng=ar) that
// initializes i18n on a non-English language still gets a correctly
// flipped <html dir> on first paint.
//
// Subscription: we listen to i18next's "languageChanged" event so that if
// some OTHER part of the app (a future menu, a deep-link handler, etc.)
// changes the language, this component's pressed state and the <html>
// attributes stay in sync.

const LANGUAGES = [
  { code: "en", label: "EN", aria: "English" },
  { code: "ar", label: "العربية", aria: "Arabic" },
];

function applyDirection(lang) {
  if (typeof document === "undefined") return;
  const html = document.documentElement;
  html.dir = lang === "ar" ? "rtl" : "ltr";
  html.lang = lang;
}

export default function LanguageSwitcher() {
  const { i18n } = useTranslation();
  // i18n.resolvedLanguage falls back through the resolution chain (e.g.
  // "ar-EG" → "ar"); if it's somehow unset, default to "en" so the UI
  // doesn't show neither pill as active.
  const current = i18n.resolvedLanguage || i18n.language || "en";

  // Sync the DOM on mount AND on any language change fired from elsewhere.
  useEffect(() => {
    applyDirection(current);
    const handler = (lng) => applyDirection(lng);
    i18n.on("languageChanged", handler);
    return () => {
      i18n.off("languageChanged", handler);
    };
    // We intentionally exclude `current` from deps — the languageChanged
    // listener already covers re-syncs, and including `current` would
    // cause subscribe/unsubscribe churn on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i18n]);

  const handleSelect = (code) => {
    if (code === current) return;
    i18n.changeLanguage(code);
    // applyDirection() also runs via the languageChanged listener, but we
    // call it eagerly here so the visual flip happens in the same paint
    // as the i18n state update (no perceptible flash of un-flipped UI).
    applyDirection(code);
  };

  return (
    <div
      role="group"
      aria-label="Language"
      className="inline-flex items-center rounded-full border border-slate-300 bg-white p-0.5 text-xs font-semibold shadow-sm"
    >
      {LANGUAGES.map(({ code, label, aria }) => {
        const active = code === current;
        return (
          <button
            key={code}
            type="button"
            onClick={() => handleSelect(code)}
            aria-pressed={active}
            aria-label={aria}
            lang={code}
            className={
              "rounded-full px-3 py-1 transition focus:outline-none focus:ring-2 focus:ring-indigo-300 " +
              (active
                ? "bg-indigo-600 text-white shadow-sm"
                : "text-slate-600 hover:text-slate-900")
            }
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
