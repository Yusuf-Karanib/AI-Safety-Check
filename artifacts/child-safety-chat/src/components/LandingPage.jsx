import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";

// ─── LandingPage ───────────────────────────────────────────────────────────
// Public marketing surface for Family Chat. Rendered by App.jsx at "/" when
// the visitor is NOT authenticated; signed-in users skip past this and get
// role-redirected to /parent or /child.
//
// Sections (top → bottom):
//   1. Hero            — headline + subhead + primary "Get Started" CTA
//   2. How It Works    — three cards: bilingual moderation, instant parent
//                        alerts, image scanning
//   3. Closing CTA     — second "Get Started" button so users who scroll
//                        to the bottom don't have to scroll back up
//
// All "Get Started" buttons are <Link to="/login">, matching the user's
// spec. Using Link (not <a href>) keeps client-side routing intact and
// avoids a full page reload.
//
// i18n + RTL:
//   - All copy is sourced from the `landing.*` keys defined in src/i18n.js.
//     The Arabic dictionary is a real translation, not a transliteration.
//   - Tailwind classes use direction-neutral utilities (mx-auto, inset-0,
//     gap-*, px-*, py-*) and logical equivalents (ms-* for the trailing
//     arrow) so the layout mirrors cleanly when LanguageSwitcher flips
//     <html dir="rtl">. There are no ml-/mr-/text-left/text-right
//     utilities anywhere in this file by design.
//
// Project policy reminder (replit.md): no payment/subscription/premium
// copy anywhere on this page — no "Pro", no "Upgrade", no pricing CTAs.

export default function LandingPage() {
  return (
    <div className="bg-slate-100">
      <Hero />
      <HowItWorks />
      <ClosingCTA />
    </div>
  );
}

// ─── Hero ──────────────────────────────────────────────────────────────────

function Hero() {
  const { t } = useTranslation();
  return (
    <section className="relative overflow-hidden">
      {/* Soft gradient backdrop. Pure CSS — no image asset required. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-gradient-to-b from-indigo-50 via-white to-slate-100"
      />
      <div className="relative mx-auto max-w-5xl px-6 py-20 sm:py-28 lg:py-32">
        <div className="text-center">
          <span className="inline-flex items-center gap-2 rounded-full border border-indigo-200 bg-white/70 px-3 py-1 text-xs font-medium uppercase tracking-wide text-indigo-700 shadow-sm backdrop-blur">
            <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" />
            {t("landing.badge")}
          </span>

          {/*
            The headline is composed from three keys so each language can
            place the highlighted word in the natural spot:
              en: "Conversations that keep kids [safe] — in any language."
              ar: "محادثات تحافظ على سلامة الأطفال [آمنة] — بأي لغة."
            Joining with explicit spaces keeps word breaks correct in both
            scripts. The {" "} between the title and the highlight prevents
            the highlight from touching the preceding word.
          */}
          <h1 className="mt-6 text-4xl font-bold tracking-tight text-slate-900 sm:text-5xl lg:text-6xl">
            {t("landing.hero.title")}{" "}
            <span className="text-indigo-600">
              {t("landing.hero.titleHighlight")}
            </span>{" "}
            {t("landing.hero.titleSuffix")}
          </h1>

          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-slate-600 sm:text-xl">
            {t("landing.hero.description")}
          </p>

          <div className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link
              to="/login"
              className="inline-flex items-center justify-center rounded-xl bg-indigo-600 px-6 py-3 text-base font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:ring-offset-2"
            >
              {t("landing.hero.ctaPrimary")}
              {/*
                ms-2 = margin-inline-start, so the arrow sits AFTER the
                label in both LTR and RTL. The "→" glyph itself is not in
                the Bidi_Mirrored class so it keeps pointing right even in
                RTL — that's a known cosmetic and is out of scope here.
              */}
              <span aria-hidden="true" className="ms-2">→</span>
            </Link>
            <a
              href="#how-it-works"
              className="inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white px-6 py-3 text-base font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-200"
            >
              {t("landing.hero.ctaSecondary")}
            </a>
          </div>

          <p className="mt-6 text-xs text-slate-500">
            {t("landing.hero.footnote")}
          </p>
        </div>
      </div>
    </section>
  );
}

// ─── How It Works ──────────────────────────────────────────────────────────

function HowItWorks() {
  const { t } = useTranslation();

  // Each card pairs a static visual (the inline SVG, kept inline so we
  // don't pull a new icon dependency for three glyphs) with a translation
  // key prefix. Resolving title/body via t() at render time means the
  // cards re-render automatically when the user flips languages — no
  // local state, no force-update needed.
  const steps = [
    {
      step: "01",
      keyBase: "landing.howItWorks.steps.bilingual",
      icon: (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-6 w-6"
          aria-hidden="true"
        >
          <path d="M12 3v18" />
          <path d="M3 7.5h7" />
          <path d="M3 12h7" />
          <path d="M14 21l4-10 4 10" />
          <path d="M15 18h6" />
        </svg>
      ),
    },
    {
      step: "02",
      keyBase: "landing.howItWorks.steps.alerts",
      icon: (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-6 w-6"
          aria-hidden="true"
        >
          <path d="M6 8a6 6 0 1 1 12 0c0 4.5 1.5 6 2 6.5H4c.5-.5 2-2 2-6.5z" />
          <path d="M10 18a2 2 0 0 0 4 0" />
        </svg>
      ),
    },
    {
      step: "03",
      keyBase: "landing.howItWorks.steps.images",
      icon: (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-6 w-6"
          aria-hidden="true"
        >
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="9" cy="10" r="2" />
          <path d="M21 16l-5-5-9 9" />
        </svg>
      ),
    },
  ];

  return (
    <section
      id="how-it-works"
      className="border-t border-slate-200 bg-white"
    >
      <div className="mx-auto max-w-5xl px-6 py-20 sm:py-24">
        <div className="text-center">
          <h2 className="text-3xl font-bold tracking-tight text-slate-900 sm:text-4xl">
            {t("landing.howItWorks.sectionTitle")}
          </h2>
          <p className="mx-auto mt-4 max-w-2xl text-base text-slate-600">
            {t("landing.howItWorks.sectionSubtitle")}
          </p>
        </div>

        <ol className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {steps.map(({ step, keyBase, icon }) => (
            <li
              key={step}
              className="relative rounded-2xl border border-slate-200 bg-slate-50 p-6 shadow-sm transition hover:-translate-y-0.5 hover:shadow-md"
            >
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-100 text-indigo-600">
                  {icon}
                </span>
                <span className="text-xs font-semibold uppercase tracking-wider text-indigo-600">
                  {t("landing.howItWorks.stepLabel")} {step}
                </span>
              </div>
              <h3 className="mt-4 text-lg font-semibold text-slate-900">
                {t(`${keyBase}.title`)}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                {t(`${keyBase}.body`)}
              </p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

// ─── Closing CTA ───────────────────────────────────────────────────────────

function ClosingCTA() {
  const { t } = useTranslation();
  return (
    <section className="border-t border-slate-200 bg-slate-100">
      <div className="mx-auto max-w-3xl px-6 py-16 text-center sm:py-20">
        <h2 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
          {t("landing.closing.title")}
        </h2>
        <p className="mx-auto mt-3 max-w-xl text-base text-slate-600">
          {t("landing.closing.description")}
        </p>
        <div className="mt-8">
          <Link
            to="/login"
            className="inline-flex items-center justify-center rounded-xl bg-indigo-600 px-6 py-3 text-base font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:ring-offset-2"
          >
            {t("landing.closing.cta")}
            <span aria-hidden="true" className="ms-2">→</span>
          </Link>
        </div>
      </div>
    </section>
  );
}
