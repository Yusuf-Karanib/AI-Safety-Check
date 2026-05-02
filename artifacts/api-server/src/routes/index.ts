import { Router, type IRouter } from "express";
import healthRouter from "./health";
import checkMessageRouter from "./check-message";

const router: IRouter = Router();

router.use(healthRouter);
router.use(checkMessageRouter);

export default router;
