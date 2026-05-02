import { Router, type IRouter } from "express";
import healthRouter from "./health";
import checkMessageRouter from "./check-message";
import messagesRouter from "./messages";
import relationshipSummaryRouter from "./relationship-summary";
import processMessageRouter from "./process-message";

const router: IRouter = Router();

router.use(healthRouter);
router.use(checkMessageRouter);
router.use(messagesRouter);
router.use(relationshipSummaryRouter);
router.use(processMessageRouter);

export default router;
