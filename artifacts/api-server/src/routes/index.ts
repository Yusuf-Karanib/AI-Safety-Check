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

const router: IRouter = Router();

router.use(healthRouter);
router.use(checkMessageRouter);
router.use(messagesRouter);
router.use(relationshipSummaryRouter);
router.use(processMessageRouter);
router.use(sentimentRouter);
router.use(coachRouter);
router.use(vibeCheckRouter);
router.use(usageLimitsRouter);
router.use(karmaRouter);
router.use(parentContactsRouter);
router.use(alertsRouter);

export default router;
