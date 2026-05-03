import { Link } from "react-router-dom";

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
            AI safety engine for kids' chats
          </span>

          <h1 className="mt-6 text-4xl font-bold tracking-tight text-slate-900 sm:text-5xl lg:text-6xl">
            Conversations that keep kids{" "}
            <span className="text-indigo-600">safe</span> — in any language.
          </h1>

          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-slate-600 sm:text-xl">
            Family Chat moderates every message in real time across English,
            Arabic, and Arabizi. Bullying, grooming, and personal-info leaks
            are flagged before they ever reach the other side.
          </p>

          <div className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Link
              to="/login"
              className="inline-flex items-center justify-center rounded-xl bg-indigo-600 px-6 py-3 text-base font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:ring-offset-2"
            >
              Get Started
              <span aria-hidden="true" className="ml-2">→</span>
            </Link>
            <a
              href="#how-it-works"
              className="inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white px-6 py-3 text-base font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-200"
            >
              How it works
            </a>
          </div>

          <p className="mt-6 text-xs text-slate-500">
            No app to install. Works in any modern browser.
          </p>
        </div>
      </div>
    </section>
  );
}

// ─── How It Works ──────────────────────────────────────────────────────────

function HowItWorks() {
  // Each card: { step, title, body, icon }. Icons are inline SVGs so we
  // don't pull a new icon dependency for three glyphs.
  const steps = [
    {
      step: "01",
      title: "Bilingual moderation",
      body: "Every message is scanned in English, Arabic, and Arabizi (Latin-script Arabic). Slang and code-switching are understood — not just keyword-matched.",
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
      title: "Instant parent alerts",
      body: "When the AI flags something serious — grooming, threats, shared phone numbers or addresses — the parent dashboard lights up the same second, with an English translation attached.",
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
      title: "Image scanning, too",
      body: "Photos are run through a vision moderator before they ever land in the chat. Anything unsafe never reaches the other child — and a parent alert fires automatically.",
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
            How it works
          </h2>
          <p className="mx-auto mt-4 max-w-2xl text-base text-slate-600">
            One pipeline, three layers of protection — running before any
            message or image is delivered.
          </p>
        </div>

        <ol className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {steps.map(({ step, title, body, icon }) => (
            <li
              key={step}
              className="relative rounded-2xl border border-slate-200 bg-slate-50 p-6 shadow-sm transition hover:-translate-y-0.5 hover:shadow-md"
            >
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-100 text-indigo-600">
                  {icon}
                </span>
                <span className="text-xs font-semibold uppercase tracking-wider text-indigo-600">
                  Step {step}
                </span>
              </div>
              <h3 className="mt-4 text-lg font-semibold text-slate-900">
                {title}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600">
                {body}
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
  return (
    <section className="border-t border-slate-200 bg-slate-100">
      <div className="mx-auto max-w-3xl px-6 py-16 text-center sm:py-20">
        <h2 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
          Ready to start a safer conversation?
        </h2>
        <p className="mx-auto mt-3 max-w-xl text-base text-slate-600">
          Sign in as a parent to review alerts, or as a child to start
          chatting. No setup, no install.
        </p>
        <div className="mt-8">
          <Link
            to="/login"
            className="inline-flex items-center justify-center rounded-xl bg-indigo-600 px-6 py-3 text-base font-semibold text-white shadow-sm transition hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-300 focus:ring-offset-2"
          >
            Get Started
            <span aria-hidden="true" className="ml-2">→</span>
          </Link>
        </div>
      </div>
    </section>
  );
}
