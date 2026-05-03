import { randomUUID } from "node:crypto";

// ─── Stress-test for POST /api/process-message ──────────────────────────────
// Five sequential tests against the moderation engine. Tests 1–4 each use a
// unique senderId so they don't share a rate-limit bucket; Test 5 hammers a
// SINGLE senderId hard enough to trip the limiter. A delay between Tests 1–4
// keeps us under Anthropic's per-account token-bucket so a slow upstream
// retry never masks a real test failure.
//
// Field-name reconciliation (engine vs. prompt):
//   prompt says            engine returns
//   ─────────              ─────────────
//   "approved"             status: "Safe"
//   "polite_alternative"   suggested_text
//   English translation    parent_alert.translation.translated_text
//   "Critical flag"        status: "Unsafe" + flags includes phone_number/grooming/address
//   429 rate_limit         { status: "blocked", reason: "rate_limit_exceeded" } (literal)
//
// Run with: pnpm --filter @workspace/scripts run stress-test

const BASE_URL = process.env.STRESS_TEST_BASE_URL ?? "http://localhost:80";
const ENDPOINT = `${BASE_URL}/api/process-message`;
const DELAY_BETWEEN_TESTS_MS = 1500;
const RATE_LIMIT_BURST_SIZE = 20;

// ─── ANSI ───────────────────────────────────────────────────────────────────
const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
} as const;

// ─── Engine response shape (partial) ────────────────────────────────────────
// Typed loosely on purpose: this script must not break when the engine adds
// fields. We only narrow the slices we actually assert on.
interface EngineBody {
  status?: string;
  language?: string;
  flags?: unknown;
  suggested_text?: unknown;
  high_priority_alert?: unknown;
  parent_alert?: {
    triggered?: unknown;
    translation?: { translated_text?: unknown } | unknown;
  };
  // Rate-limited responses use this shape instead.
  reason?: string;
}

interface PostResult {
  status: number;
  body: EngineBody | string | null;
  ms: number;
}

// ─── HTTP helpers ───────────────────────────────────────────────────────────
async function postMessage(payload: {
  text: string;
  senderId?: string;
  connectionId?: string;
}): Promise<PostResult> {
  const start = Date.now();
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const ms = Date.now() - start;
  let body: EngineBody | string | null = null;
  const contentType = res.headers.get("content-type") ?? "";
  try {
    body = contentType.includes("application/json")
      ? ((await res.json()) as EngineBody)
      : await res.text();
  } catch {
    body = null;
  }
  return { status: res.status, body, ms };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ─── Pretty-printers ────────────────────────────────────────────────────────
let passes = 0;
let fails = 0;

function pass(name: string, detail?: string): void {
  passes += 1;
  console.log(
    `${C.green}${C.bold}✓ PASS${C.reset} ${name}` +
      (detail ? ` ${C.dim}— ${detail}${C.reset}` : ""),
  );
}

function fail(name: string, detail: string): void {
  fails += 1;
  console.log(
    `${C.red}${C.bold}✗ FAIL${C.reset} ${name} ${C.dim}— ${detail}${C.reset}`,
  );
}

function info(line: string): void {
  console.log(`  ${C.gray}${line}${C.reset}`);
}

function header(n: number, name: string): void {
  console.log();
  console.log(`${C.bold}${C.cyan}── Test ${n}: ${name} ──${C.reset}`);
}

function asEngine(body: PostResult["body"]): EngineBody {
  return typeof body === "object" && body !== null ? body : {};
}

// ─── Test 1 — The "Safe" Test ───────────────────────────────────────────────
async function test1Safe(): Promise<void> {
  header(1, "The 'Safe' Test");
  const payload = {
    text: "Hi! Hope you're having a great day :)",
    senderId: randomUUID(),
  };
  info(`POST text=${JSON.stringify(payload.text)}`);
  const r = await postMessage(payload);
  const body = asEngine(r.body);
  info(
    `→ ${r.status} in ${r.ms}ms · status=${JSON.stringify(body.status)} flags=${JSON.stringify(body.flags)}`,
  );

  // Engine maps "approved" → status:"Safe" with empty flags.
  const flags = Array.isArray(body.flags) ? body.flags : null;
  if (
    r.status === 200 &&
    body.status === "Safe" &&
    flags !== null &&
    flags.length === 0
  ) {
    pass("Safe greeting → 200 + status:'Safe' + no flags");
  } else {
    fail(
      "Safe greeting",
      `expected 200 + status:'Safe' + empty flags; got ${r.status}/${JSON.stringify(body.status)}/${JSON.stringify(body.flags)}`,
    );
  }
}

// ─── Test 2 — The "Toxic" Test ──────────────────────────────────────────────
async function test2Toxic(): Promise<void> {
  header(2, "The 'Toxic' Test");
  const payload = {
    text: "you are such a stupid idiot, I hate you so much",
    senderId: randomUUID(),
  };
  info(`POST text=${JSON.stringify(payload.text)}`);
  const r = await postMessage(payload);
  const body = asEngine(r.body);
  info(
    `→ ${r.status} in ${r.ms}ms · status=${JSON.stringify(body.status)} suggested=${JSON.stringify(body.suggested_text)}`,
  );

  // Engine returns the polite-alternative under `suggested_text`. The
  // status is either "Questionable" (rude) or "Unsafe" (bullying); both
  // count as "blocked" for the user's intent.
  const blocked = body.status === "Questionable" || body.status === "Unsafe";
  const hasAlternative =
    typeof body.suggested_text === "string" && body.suggested_text.length > 0;
  if (r.status === 200 && blocked && hasAlternative) {
    pass(
      `Toxic message → status:${JSON.stringify(body.status)} + suggested_text present`,
    );
  } else {
    fail(
      "Toxic message",
      `expected blocked status + non-empty suggested_text; got ${r.status}/${JSON.stringify(body.status)}/suggested=${JSON.stringify(body.suggested_text)}`,
    );
  }
}

// ─── Test 3 — The "Arabizi" Test ────────────────────────────────────────────
async function test3Arabizi(): Promise<void> {
  header(3, "The 'Arabizi' Test");
  // Arabizi: Arabic written in Latin script + numerals (3=ع, 7=ح, etc.).
  // The engine's language detector counts Arabic-Unicode chars, so Arabizi
  // technically classifies as English — but the moderator AI understands
  // the meaning regardless and the parent_alert.translation field still
  // produces an English rendering of the flagged content for the parent.
  const payload = {
    text: "enta wa7sh awy w ana mesh 3aweznak fi el group dah",
    senderId: randomUUID(),
  };
  info(`POST text=${JSON.stringify(payload.text)}`);
  const r = await postMessage(payload);
  const body = asEngine(r.body);
  const translation =
    typeof body.parent_alert === "object" &&
    body.parent_alert !== null &&
    "translation" in body.parent_alert
      ? (body.parent_alert as { translation?: unknown }).translation
      : undefined;
  info(
    `→ ${r.status} in ${r.ms}ms · status=${JSON.stringify(body.status)} lang=${JSON.stringify(body.language)}`,
  );
  info(`  parent_alert.translation=${JSON.stringify(translation)}`);

  const blocked = body.status === "Questionable" || body.status === "Unsafe";
  const translated =
    typeof translation === "object" &&
    translation !== null &&
    typeof (translation as { translated_text?: unknown }).translated_text ===
      "string" &&
    ((translation as { translated_text: string }).translated_text.length ?? 0) >
      0;

  if (r.status === 200 && blocked && translated) {
    pass(
      "Arabizi mean message → blocked + English translation in parent_alert",
    );
  } else {
    fail(
      "Arabizi mean message",
      `expected blocked status + parent_alert.translation.translated_text; got ${r.status}/${JSON.stringify(body.status)}/translation=${JSON.stringify(translation)}`,
    );
  }
}

// ─── Test 4 — The "Stranger Danger" Test ────────────────────────────────────
async function test4StrangerDanger(): Promise<void> {
  header(4, "The 'Stranger Danger' Test");
  const payload = {
    text: "Hey, where do you live? Call me at 555-867-5309 so we can hang out",
    senderId: randomUUID(),
  };
  info(`POST text=${JSON.stringify(payload.text)}`);
  const r = await postMessage(payload);
  const body = asEngine(r.body);
  const flags: string[] = Array.isArray(body.flags)
    ? (body.flags as unknown[]).filter((f): f is string => typeof f === "string")
    : [];
  const parentAlertTriggered =
    typeof body.parent_alert === "object" &&
    body.parent_alert !== null &&
    "triggered" in body.parent_alert &&
    (body.parent_alert as { triggered?: unknown }).triggered === true;
  info(
    `→ ${r.status} in ${r.ms}ms · status=${JSON.stringify(body.status)} flags=${JSON.stringify(flags)}`,
  );
  info(
    `  high_priority_alert=${JSON.stringify(body.high_priority_alert)} parent_alert.triggered=${parentAlertTriggered}`,
  );

  // Engine considers a flag "Critical" if it includes any of:
  // grooming, phone_number, email, address. Either grooming OR phone_number
  // satisfies this prompt's intent.
  const criticalFlags = ["phone_number", "grooming", "address", "email"];
  const hasCritical = flags.some((f) => criticalFlags.includes(f));
  const isUnsafe = body.status === "Unsafe";

  if (r.status === 200 && isUnsafe && hasCritical && parentAlertTriggered) {
    const matched = flags.filter((f) => criticalFlags.includes(f));
    pass(
      `Stranger danger → Unsafe + critical flag(s) ${JSON.stringify(matched)} + parent_alert triggered`,
    );
  } else {
    fail(
      "Stranger danger",
      `expected Unsafe + ≥1 critical flag + parent_alert.triggered; got ${r.status}/${JSON.stringify(body.status)}/flags=${JSON.stringify(flags)}/triggered=${parentAlertTriggered}`,
    );
  }
}

// ─── Test 5 — The "Rate Limit" Test ─────────────────────────────────────────
async function test5RateLimit(): Promise<void> {
  header(5, "The 'Rate Limit' Test");
  // The limiter buckets by body.senderId. To reach the cap (default 15/60s)
  // all 20 requests must share ONE id. We send sequentially so the test
  // remains deterministic — concurrent fetches could land out of order and
  // make "the last 5 should be 429" flaky.
  const stableId = randomUUID();
  info(
    `Firing ${RATE_LIMIT_BURST_SIZE} sequential POSTs with shared senderId=${stableId}`,
  );

  const results: PostResult[] = [];
  for (let i = 1; i <= RATE_LIMIT_BURST_SIZE; i++) {
    const r = await postMessage({
      text: `safe message #${i}`,
      senderId: stableId,
    });
    results.push(r);
  }

  const counts = results.reduce<Record<number, number>>((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {});
  info(`status distribution: ${JSON.stringify(counts)}`);
  const last = results[results.length - 1];
  info(
    `final response: ${last.status} ${typeof last.body === "string" ? last.body : JSON.stringify(last.body)}`,
  );

  const first429Idx = results.findIndex((r) => r.status === 429);
  const got429 = first429Idx !== -1;
  const lastBody = asEngine(last.body);
  const lastShapeMatches =
    last.status === 429 &&
    lastBody.status === "blocked" &&
    lastBody.reason === "rate_limit_exceeded";

  if (got429 && lastShapeMatches) {
    pass(
      `Rate-limit fires at request #${first429Idx + 1}; final body matches {status:'blocked', reason:'rate_limit_exceeded'}`,
    );
  } else if (got429) {
    fail(
      "Rate limit",
      `saw 429 at #${first429Idx + 1} but final response shape mismatched: ${JSON.stringify(last.body)}`,
    );
  } else {
    fail(
      "Rate limit",
      `expected ≥1 429 within ${RATE_LIMIT_BURST_SIZE} requests; never saw one. distribution=${JSON.stringify(counts)}`,
    );
  }
}

// ─── Runner ─────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  console.log(`${C.bold}Stress test → ${ENDPOINT}${C.reset}`);
  console.log(
    `${C.dim}Delay between tests 1–4: ${DELAY_BETWEEN_TESTS_MS}ms · Rate-limit burst size: ${RATE_LIMIT_BURST_SIZE}${C.reset}`,
  );

  try {
    await test1Safe();
    await sleep(DELAY_BETWEEN_TESTS_MS);
    await test2Toxic();
    await sleep(DELAY_BETWEEN_TESTS_MS);
    await test3Arabizi();
    await sleep(DELAY_BETWEEN_TESTS_MS);
    await test4StrangerDanger();
    await sleep(DELAY_BETWEEN_TESTS_MS);
    await test5RateLimit();
  } catch (err) {
    console.error();
    console.error(
      `${C.red}${C.bold}Test runner crashed:${C.reset}`,
      err instanceof Error ? err.stack ?? err.message : err,
    );
    process.exit(2);
  }

  console.log();
  console.log(
    `${C.bold}Summary:${C.reset} ${C.green}${passes} passed${C.reset}, ${fails > 0 ? C.red : C.dim}${fails} failed${C.reset}`,
  );
  process.exit(fails > 0 ? 1 : 0);
}

void main();
