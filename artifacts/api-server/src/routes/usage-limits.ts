import { Router } from "express";
import { eq } from "drizzle-orm";
import { db, usageLimitsTable } from "@workspace/db";

const router = Router();

// GET /api/usage-limits/:childId — read the parent-defined limits for a child
router.get("/usage-limits/:childId", async (req, res) => {
  const [row] = await db
    .select()
    .from(usageLimitsTable)
    .where(eq(usageLimitsTable.childId, req.params.childId))
    .limit(1);

  if (!row) {
    res.json({
      child_id: req.params.childId,
      bedtime_start: null,
      bedtime_end: null,
      daily_message_limit: null,
    });
    return;
  }

  res.json({
    child_id: row.childId,
    bedtime_start: row.bedtimeStart,
    bedtime_end: row.bedtimeEnd,
    daily_message_limit: row.dailyMessageLimit,
    updated_at: row.updatedAt,
  });
});

// PUT /api/usage-limits/:childId — set/update limits. Times are UAE local
// "HH:MM" strings (UTC+4). Pass null for any field to clear that limit.
router.put("/usage-limits/:childId", async (req, res) => {
  const { childId } = req.params;
  const {
    bedtime_start = null,
    bedtime_end = null,
    daily_message_limit = null,
  } = (req.body ?? {}) as {
    bedtime_start?: string | null;
    bedtime_end?: string | null;
    daily_message_limit?: number | null;
  };

  const [row] = await db
    .insert(usageLimitsTable)
    .values({
      childId,
      bedtimeStart: bedtime_start,
      bedtimeEnd: bedtime_end,
      dailyMessageLimit: daily_message_limit,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: usageLimitsTable.childId,
      set: {
        bedtimeStart: bedtime_start,
        bedtimeEnd: bedtime_end,
        dailyMessageLimit: daily_message_limit,
        updatedAt: new Date(),
      },
    })
    .returning();

  res.json({
    child_id: row.childId,
    bedtime_start: row.bedtimeStart,
    bedtime_end: row.bedtimeEnd,
    daily_message_limit: row.dailyMessageLimit,
    updated_at: row.updatedAt,
  });
});

// DELETE /api/usage-limits/:childId — clear all limits for a child
router.delete("/usage-limits/:childId", async (req, res) => {
  await db
    .delete(usageLimitsTable)
    .where(eq(usageLimitsTable.childId, req.params.childId));
  res.json({ child_id: req.params.childId, cleared: true });
});

export default router;
