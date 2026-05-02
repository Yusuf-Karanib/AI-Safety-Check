import { Router, type IRouter } from "express";
import healthRouter from "./health";
import checkMessageRouter from "./check-message";
import messagesRouter from "./messages";
import relationshipSummaryRouter from "./relationship-summary";
import processMessageRouter from "./process-message";
import sentimentRouter from "./sentiment";
import coachRouter from "./coach";
import vibeCheckRouter from "./vibe-check";
import usageLimitsRouter from "./usage-limits";
import karmaRouter from "./karma";
import parentContactsRouter from "./parent-contacts";
import alertsRouter from "./alerts";
import { createMessageRateLimiter } from "../middleware/rate-limiter";

const router: IRouter = Router();

// ─── Unrate-limited routes (mounted FIRST, before the limiter) ──────────
// Health probes, parent admin reads, and alert hooks must always be
// reachable. They never touch Anthropic.
router.use(healthRouter);
router.use(usageLimitsRouter);
router.use(karmaRouter);
router.use(parentContactsRouter);
router.use(alertsRouter);

// ─── Rate-limited routes (15 messages / minute / user) ──────────────────
//
// IMPORTANT — DO NOT WRAP EACH ROUTER WITH A SUB-ROUTER + LIMITER.
//
// Express routers without a path filter are evaluated in order until one
// matches. If we mount each subRouter inside its own wrapper router that
// also `.use(messageLimiter)`, the limiter fires once for every wrapper
// Express considers — multiplicatively burning N tokens per request where
// N is the position of the matching router in the list. This was tried
// once and broke the 15/min spec (only ~3 requests succeeded). The
// `router.use(messageLimiter)` line below mounts the limiter as a single
// middleware that runs exactly once per request after the routing barrier,
// so the bucket increments correctly.
//
// IF YOU ADD A NEW MODERATION ROUTE: mount it BELOW this line. Anything
// mounted above bypasses the rate limit and may call Anthropic without
// throttling.
const messageLimiter = createMessageRateLimiter();
router.use(messageLimiter);

router.use(checkMessageRouter);
router.use(messagesRouter);
router.use(relationshipSummaryRouter);
router.use(processMessageRouter);
router.use(sentimentRouter);
router.use(coachRouter);
router.use(vibeCheckRouter);

export default router;
