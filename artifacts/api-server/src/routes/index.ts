import { Router, type IRouter } from "express";
import healthRouter from "./health";
import checkMessageRouter from "./check-message";
import messagesRouter from "./messages";
import relationshipSummaryRouter from "./relationship-summary";
import processMessageRouter from "./process-message";
import sentimentRouter from "./sentiment";
import coachRouter from "./coach";
import vibeCheckRouter from "./vibe-check";
import imageModerationRouter from "./image-moderation";
import reportMessageRouter from "./report-message";
import usageLimitsRouter from "./usage-limits";
import karmaRouter from "./karma";
import parentContactsRouter from "./parent-contacts";
import alertsRouter from "./alerts";
import { createMessageRateLimiter } from "../middleware/rate-limiter";
import { accountStatusMiddleware } from "../middleware/account-status";

const router: IRouter = Router();

// ─── Unrate-limited routes (mounted FIRST, before any gating) ───────────
// Health probes, parent admin reads, and alert hooks must always be
// reachable. They never touch Anthropic and they're often used by parents
// or by ops, so account-status freezing for the child does not gate them.
router.use(healthRouter);
router.use(usageLimitsRouter);
router.use(karmaRouter);
router.use(parentContactsRouter);
router.use(alertsRouter);

// Report-message is intentionally mounted ABOVE the account-status gate.
// A frozen child must still be able to file a safety report on a message
// they received — freezing them out of the report channel would silence
// the very voices the freeze is meant to protect. We DO want rate-limiting
// (to stop a malicious actor from spamming reports), so the limiter is
// applied directly to this router rather than via the global gate below.
router.use(createMessageRateLimiter(), reportMessageRouter);

// ─── Gated routes (account status → rate limit → moderation) ────────────
//
// Order matters and is intentional:
//   1. accountStatusMiddleware  → frozen users are 403'd immediately, so a
//      frozen user pays NO Anthropic cost, consumes NO rate-limit budget,
//      and writes NO fragmented-bullying buffer entries.
//   2. messageLimiter           → active users are throttled to 15 req/min.
//   3. <route handlers>         → only reached if both gates pass.
//
// IF YOU ADD A NEW MODERATION ROUTE: mount it BELOW these two `router.use`
// calls. Anything mounted above bypasses both gates.
//
// (See rate-limiter.ts for why we don't wrap each subRouter individually —
// shared limiter instances mounted per-router cause multiplicative token
// consumption.)
router.use(accountStatusMiddleware());
router.use(createMessageRateLimiter());

router.use(checkMessageRouter);
router.use(messagesRouter);
router.use(relationshipSummaryRouter);
router.use(processMessageRouter);
router.use(sentimentRouter);
router.use(coachRouter);
router.use(vibeCheckRouter);
router.use(imageModerationRouter);

export default router;
