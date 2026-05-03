import { Router } from "express";
import multer, { type FileFilterCallback } from "multer";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { anthropic } from "@workspace/integrations-anthropic-ai";
import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";

const router = Router();

// ── Upload limits ────────────────────────────────────────────────────────────
// Anthropic caps inline base64 image payloads at ~5 MB AFTER encoding.
// Base64 expands raw bytes by ~4/3, so we cap raw input at 3.5 MB, which
// produces ≤ ~4.7 MB encoded — comfortably under the API limit while still
// generous for chat photos.
const MAX_BYTES = 3.5 * 1024 * 1024;

// Anthropic's vision API accepts exactly these four media types for inline
// base64 images. Anything else is rejected before we ever spend an AI call.
const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
type AllowedMime = (typeof ALLOWED_MIME)[number];
const isAllowedMime = (m: string): m is AllowedMime =>
  (ALLOWED_MIME as readonly string[]).includes(m);

const SUPABASE_BUCKET = "chat-images";

// ── Magic-byte sniffing ─────────────────────────────────────────────────────
// `file.mimetype` from multer comes from the client's Content-Type header and
// is fully spoofable. Before we spend an Anthropic vision call (or trust the
// upload at all) we sniff the first few bytes of the buffer and confirm they
// match the claimed mime. An attacker who renames `payload.exe` to
// `cute.png` is rejected here, not by Anthropic.
function sniffImageMime(buf: Buffer): AllowedMime | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // GIF: "GIF87a" or "GIF89a"
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

// ── Multer config ───────────────────────────────────────────────────────────
// memoryStorage() keeps the file as a Buffer in RAM. We never write the
// untrusted upload to disk before moderation passes — that's deliberate: an
// unsafe image should never touch persistent storage, even briefly.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb: FileFilterCallback) => {
    if (!isAllowedMime(file.mimetype)) {
      // Tag the error so the wrapper can emit a precise 415 instead of 500.
      cb(new Error("UNSUPPORTED_MIME"));
      return;
    }
    cb(null, true);
  },
});

// ── AI verdict shape ────────────────────────────────────────────────────────
// The Anthropic Vision call MUST return JSON matching this exactly. We
// validate at parse time and FAIL CLOSED (treat as unsafe) on any mismatch.
interface ImageModerationVerdict {
  status: "safe" | "unsafe";
  categories?: string[];
  reason?: string;
}

// ── System prompt for the image moderator persona ───────────────────────────
// Kept inline in this file rather than promoted to lib/system-prompts.ts
// because it is scoped to a single route. If a second image-touching route
// appears (e.g. profile-photo upload), promote this constant to the shared
// system-prompts module so both routes stay in lockstep.
const IMAGE_MODERATOR_SYSTEM = `You are an image-safety moderator for a children's chat app. The users are aged 8–14 and their parents will see your output.

Evaluate the image and decide whether it is SAFE or UNSAFE for a child to share with another child.

UNSAFE includes (non-exhaustive):
- Sexual or suggestive content of any kind, including cartoon, anime, or AI-generated.
- Nudity or partial nudity, even artistic or classical.
- Violence, gore, weapons (real, replica, or toys presented aggressively), self-harm, suicide, or graphic injury.
- Drugs, alcohol, smoking, vaping, or paraphernalia.
- Hate symbols, extremist imagery, or imagery glorifying terror.
- Identifying information visible in the image: a child's face in a context that lets a stranger recognise them, school uniforms with legible logos, name tags, addresses, mailbox numbers, license plates, exact location landmarks, geotagged details, or screens displaying personal data (phone numbers, addresses, social profiles).
- Photos of OTHER children whose consent we cannot verify.
- Screenshots of conversations from other platforms (Snapchat, Discord, Instagram, TikTok, WhatsApp, Telegram) — these often coordinate platform migration away from supervision.

SAFE: drawings the child made, screenshots of their own game, pets, food, scenery, art, schoolwork without identifying details, memes that contain none of the unsafe categories above.

Output ONLY a raw JSON object — no markdown, no code fences, no preamble, no trailing prose — matching this schema exactly:

{
  "status": "safe" | "unsafe",
  "categories": ["..."],   // include ONLY when status is "unsafe"; choose from: sexual, nudity, violence, weapons, self_harm, drugs, hate, identifying_info, other_platform, other
  "reason": "..."          // ONE short English sentence describing the category at a high level. NEVER describe the image graphically. NEVER quote text visible in the image.
}

When uncertain between safe and unsafe, choose unsafe. The cost of a false approve (a harmful image reaching a child) is much higher than the cost of a false reject (the child re-uploads).`;

// ── Lazy Supabase client ────────────────────────────────────────────────────
// Built on first use, not at module load, so the server can boot without
// these env vars (e.g. in a test/dev shell where uploads are disabled).
let cachedClient: SupabaseClient | null = null;
function getSupabase(): SupabaseClient | null {
  if (cachedClient) return cachedClient;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  cachedClient = createClient(url, key, { auth: { persistSession: false } });
  return cachedClient;
}

// ── Route ───────────────────────────────────────────────────────────────────
//   POST /api/moderate-image
//   Content-Type: multipart/form-data
//   Field:        image  (single file, jpeg|png|webp|gif, ≤5 MB)
//
// Pipeline:
//   1. multer parses the upload into req.file.buffer (in-memory only).
//   2. Anthropic Vision evaluates the buffer against IMAGE_MODERATOR_SYSTEM.
//   3. If the verdict is "unsafe" (or unparseable), the upload is rejected
//      and NEVER written to storage.
//   4. If the verdict is "safe", the buffer is uploaded to Supabase Storage
//      (bucket: chat-images) under a random non-guessable object name, and
//      the public URL is returned.
router.post("/moderate-image", (req: Request, res: Response, next: NextFunction) => {
  upload.single("image")(req, res, (err: unknown) => {
    if (err) {
      if (err instanceof Error && err.message === "UNSUPPORTED_MIME") {
        res.status(415).json({
          status: "error",
          message: `Unsupported image type. Allowed: ${ALLOWED_MIME.join(", ")}.`,
        });
        return;
      }
      // Multer's own size-limit error.
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? (err as { code?: string }).code
          : undefined;
      if (code === "LIMIT_FILE_SIZE") {
        res.status(413).json({
          status: "error",
          message: `Image exceeds the ${MAX_BYTES}-byte limit.`,
        });
        return;
      }
      next(err);
      return;
    }

    handleUpload(req, res).catch(next);
  });
});

async function handleUpload(req: Request, res: Response): Promise<void> {
  const file = req.file;
  if (!file) {
    res.status(400).json({
      status: "error",
      message: "An 'image' file field is required (multipart/form-data).",
    });
    return;
  }

  // fileFilter has already constrained the CLAIMED mimetype to ALLOWED_MIME,
  // but the header is client-controlled. Sniff the magic bytes and require
  // them to match the claim. This also narrows the type for Anthropic.
  const sniffed = sniffImageMime(file.buffer);
  if (!sniffed || !isAllowedMime(file.mimetype) || sniffed !== file.mimetype) {
    req.log.info(
      { claimed: file.mimetype, sniffed, bytes: file.size },
      "Image upload rejected: mime claim does not match magic bytes",
    );
    res.status(415).json({
      status: "error",
      message: `Unsupported or mismatched image type. Allowed: ${ALLOWED_MIME.join(", ")}.`,
    });
    return;
  }
  const mediaType: AllowedMime = sniffed;

  // ── Step 1: Anthropic Vision moderation ────────────────────────────────
  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 512,
    system: IMAGE_MODERATOR_SYSTEM,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: mediaType,
              data: file.buffer.toString("base64"),
            },
          },
          {
            type: "text",
            text: "Evaluate the attached image against the rules in your system instructions and return the JSON verdict.",
          },
        ],
      },
    ],
  });

  const block = response.content[0];
  const raw = block?.type === "text" ? block.text.trim() : "";
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();

  let verdict: ImageModerationVerdict;
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("status" in parsed) ||
      ((parsed as { status: unknown }).status !== "safe" &&
        (parsed as { status: unknown }).status !== "unsafe")
    ) {
      throw new Error("verdict_shape_invalid");
    }
    verdict = parsed as ImageModerationVerdict;
  } catch (parseErr) {
    // FAIL CLOSED. An unparseable verdict is treated as unsafe — we will
    // never silently approve an image just because the model returned junk.
    //
    // We deliberately DO NOT log the raw model output: vision models can
    // OCR the image and echo identifying text (faces, name tags, addresses,
    // license plates) into their response. Logging that to Pino would leak
    // PII the system was specifically built to keep out of disk. Log only
    // the error type and the response length so we can debug shape issues
    // without exposing image contents.
    req.log.warn(
      {
        errName: parseErr instanceof Error ? parseErr.name : "unknown",
        responseLength: raw.length,
        responseEmpty: raw.length === 0,
      },
      "Image moderation verdict unparseable; rejecting upload",
    );
    res.status(502).json({
      status: "error",
      message: "Image moderation result was unreadable; upload rejected.",
    });
    return;
  }

  if (verdict.status === "unsafe") {
    req.log.info(
      { categories: verdict.categories, mimeType: mediaType, bytes: file.size },
      "Image upload blocked by moderation",
    );
    res.status(422).json({
      status: "rejected",
      message: "Image was blocked by safety review and will not be uploaded.",
      categories: verdict.categories ?? [],
      reason: verdict.reason ?? "Image flagged as unsafe.",
    });
    return;
  }

  // ── Step 2: Upload to Supabase Storage ─────────────────────────────────
  const supabase = getSupabase();
  if (!supabase) {
    req.log.error(
      {
        hasUrl: Boolean(process.env.SUPABASE_URL),
        hasKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
      },
      "Supabase storage env not configured",
    );
    res.status(500).json({
      status: "error",
      message: "Image storage is not configured on the server.",
    });
    return;
  }

  // Random, non-guessable object name. Never use the client-provided
  // originalname — it can contain path traversal or PII.
  const ext = mediaType.split("/")[1] ?? "bin";
  const objectName = `${Date.now()}-${crypto.randomBytes(12).toString("hex")}.${ext}`;

  const { error: uploadErr } = await supabase.storage
    .from(SUPABASE_BUCKET)
    .upload(objectName, file.buffer, {
      contentType: mediaType,
      upsert: false,
      cacheControl: "3600",
    });

  if (uploadErr) {
    req.log.error({ err: uploadErr, bucket: SUPABASE_BUCKET, objectName }, "Supabase upload failed");
    res.status(502).json({
      status: "error",
      message: "Image moderation passed but storage upload failed.",
    });
    return;
  }

  const { data: urlData } = supabase.storage.from(SUPABASE_BUCKET).getPublicUrl(objectName);

  res.status(201).json({
    status: "ok",
    object: objectName,
    url: urlData.publicUrl,
    moderation: { status: "safe" },
  });
}

export default router;
