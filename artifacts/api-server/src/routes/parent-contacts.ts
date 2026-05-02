import { Router } from "express";
import { eq } from "drizzle-orm";
import { db, parentContactsTable } from "@workspace/db";

const router = Router();

router.get("/parent-contacts/:childId", async (req, res) => {
  const [row] = await db
    .select()
    .from(parentContactsTable)
    .where(eq(parentContactsTable.childId, req.params.childId))
    .limit(1);

  if (!row) {
    res.json({
      child_id: req.params.childId,
      parent_email: null,
      parent_phone: null,
      alert_email_enabled: true,
      alert_sms_enabled: true,
      configured: false,
    });
    return;
  }

  res.json({
    child_id: row.childId,
    parent_email: row.parentEmail,
    parent_phone: row.parentPhone,
    alert_email_enabled: row.alertEmailEnabled,
    alert_sms_enabled: row.alertSmsEnabled,
    updated_at: row.updatedAt,
    configured: true,
  });
});

// PUT acts as PATCH (merge semantics): omitted fields keep their existing
// value, explicit null clears the field. This avoids the trap of a partial
// admin call (e.g. "just toggle the SMS opt-in") accidentally wiping the
// parent's email.
router.put("/parent-contacts/:childId", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);

  if (has("parent_email") && body.parent_email !== null && typeof body.parent_email !== "string") {
    res.status(400).json({ error: "'parent_email' must be a string or null." });
    return;
  }
  if (has("parent_phone") && body.parent_phone !== null && typeof body.parent_phone !== "string") {
    res.status(400).json({ error: "'parent_phone' must be a string or null." });
    return;
  }
  if (has("alert_email_enabled") && typeof body.alert_email_enabled !== "boolean") {
    res.status(400).json({ error: "'alert_email_enabled' must be a boolean." });
    return;
  }
  if (has("alert_sms_enabled") && typeof body.alert_sms_enabled !== "boolean") {
    res.status(400).json({ error: "'alert_sms_enabled' must be a boolean." });
    return;
  }

  const [existing] = await db
    .select()
    .from(parentContactsTable)
    .where(eq(parentContactsTable.childId, req.params.childId))
    .limit(1);

  const values = {
    childId: req.params.childId,
    parentEmail: has("parent_email")
      ? (body.parent_email as string | null)
      : (existing?.parentEmail ?? null),
    parentPhone: has("parent_phone")
      ? (body.parent_phone as string | null)
      : (existing?.parentPhone ?? null),
    alertEmailEnabled: has("alert_email_enabled")
      ? (body.alert_email_enabled as boolean)
      : (existing?.alertEmailEnabled ?? true),
    alertSmsEnabled: has("alert_sms_enabled")
      ? (body.alert_sms_enabled as boolean)
      : (existing?.alertSmsEnabled ?? true),
    updatedAt: new Date(),
  };

  await db
    .insert(parentContactsTable)
    .values(values)
    .onConflictDoUpdate({
      target: parentContactsTable.childId,
      set: {
        parentEmail: values.parentEmail,
        parentPhone: values.parentPhone,
        alertEmailEnabled: values.alertEmailEnabled,
        alertSmsEnabled: values.alertSmsEnabled,
        updatedAt: values.updatedAt,
      },
    });

  res.json({ child_id: req.params.childId, updated: true });
});

router.delete("/parent-contacts/:childId", async (req, res) => {
  await db
    .delete(parentContactsTable)
    .where(eq(parentContactsTable.childId, req.params.childId));
  res.json({ child_id: req.params.childId, deleted: true });
});

export default router;
