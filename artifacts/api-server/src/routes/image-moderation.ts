import { Router } from "express";
import multer, { type FileFilterCallback } from "multer";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import {
  ALLOWED_IMAGE_MIME,
  AnimatedImageError,
  compressImage,
  isAllowedImageMime,
  sniffImageMime,
  UnrecognisedImageError,
  type AllowedImageMime,
} from "../lib/image-moderation";
// Route the scan through the engine wrapper instead of calling
// moderateImage directly. The wrapper fires a critical-alert dispatch
// (reportHandler / alert-dispatcher) on a genuine "unsafe" rejection so
// the parent learns about the attempted unsafe upload — we don't want
// that hookup duplicated in every entry point that scans an image.
import { moderateImageWithAlert } from "../lib/process-message";

const router = Router();

// ── Upload limits ────────────────────────────────────────────────────────────
// Anthropic caps inline base64 image payloads at ~5 MB AFTER encoding.
// Base64 expands raw bytes by ~4/3, so we cap raw input at 3.5 MB, which
// produces ≤ ~4.7 MB encoded — comfortably under the API limit while still
// generous for chat photos. (After compressImage in the lib resizes to a
// max 1568px long edge, the bytes sent to Anthropic are typically far
// smaller; this limit is the upstream gate before sharp ever touches it.)
const MAX_BYTES = 3.5 * 1024 * 1024;

const SUPABASE_BUCKET = "chat-images";

// ── Multer config ───────────────────────────────────────────────────────────
// memoryStorage() keeps the file as a Buffer in RAM. We never write the
// untrusted upload to disk before moderation passes — that's deliberate: an
// unsafe image should never touch persistent storage, even briefly.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb: FileFilterCallback) => {
    if (!isAllowedImageMime(file.mimetype)) {
      // Tag the error so the wrapper can emit a precise 415 instead of 500.
      cb(new Error("UNSUPPORTED_MIME"));
      return;
    }
    cb(null, true);
  },
});

// ── Lazy Supabase client ────────────────────────────────────────────────────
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
//   Field:        image  (single file, jpeg|png|webp|gif, ≤3.5 MB raw)
//
// Pipeline:
//   1. multer parses the upload into req.file.buffer (in-memory only).
//   2. magic-byte sniff confirms the bytes match the claimed mimetype.
//   3. lib.compressImage() resizes to 1568px max edge, strips EXIF/GPS, and
//      re-encodes as JPEG (token-cost reduction + PII strip).
//   4. lib.moderateImage() runs Anthropic Vision against the COMPRESSED
//      bytes; fail-closed on any unparseable / failed call.
//   5. If unsafe (or fail-closed), the upload is rejected and NEVER written
//      to storage.
//   6. If safe, the COMPRESSED JPEG is uploaded to Supabase Storage under a
//      random non-guessable object name; the public URL is returned.
//      Storing the compressed copy (not the original) keeps the storage
//      footprint small AND ensures stored images carry no EXIF GPS.
router.post("/moderate-image", (req: Request, res: Response, next: NextFunction) => {
  upload.single("image")(req, res, (err: unknown) => {
    if (err) {
      if (err instanceof Error && err.message === "UNSUPPORTED_MIME") {
        res.status(415).json({
          status: "error",
          message: `Unsupported image type. Allowed: ${ALLOWED_IMAGE_MIME.join(", ")}.`,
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
  // them to match the claim — an attacker who renames `payload.exe` to
  // `cute.png` is rejected here, BEFORE we hand bytes to sharp or Anthropic.
  const sniffed = sniffImageMime(file.buffer);
  if (!sniffed || !isAllowedImageMime(file.mimetype) || sniffed !== file.mimetype) {
    req.log.info(
      { claimed: file.mimetype, sniffed, bytes: file.size },
      "Image upload rejected: mime claim does not match magic bytes",
    );
    res.status(415).json({
      status: "error",
      message: `Unsupported or mismatched image type. Allowed: ${ALLOWED_IMAGE_MIME.join(", ")}.`,
    });
    return;
  }

  // ── Step 1: compress (token-cost reduction + EXIF/GPS strip) ───────────
  // Animated GIFs / animated WebP are rejected here, NOT moderated frame-1
  // and waved through. See AnimatedImageError in the lib for the rationale.
  let compressed;
  try {
    compressed = await compressImage(file.buffer);
  } catch (err) {
    if (err instanceof AnimatedImageError) {
      req.log.info(
        { bytes: file.size, mediaType: sniffed },
        "Animated image rejected before moderation",
      );
      res.status(415).json({
        status: "error",
        message: "Animated images are not supported. Please send a still photo.",
      });
      return;
    }
    if (err instanceof UnrecognisedImageError) {
      req.log.info(
        { bytes: file.size },
        "Unrecognised image format rejected at compression",
      );
      res.status(415).json({
        status: "error",
        message: `Unsupported image type. Allowed: ${ALLOWED_IMAGE_MIME.join(", ")}.`,
      });
      return;
    }
    // Anything else is an unexpected server-side failure inside sharp/libvips
    // (e.g. native crash, OOM, libvips version drift). 5xx, not 4xx — the
    // client did nothing wrong, and a retry on a fresh worker may succeed.
    req.log.error(
      { errName: err instanceof Error ? err.name : "unknown", bytes: file.size },
      "Image compression unexpected server failure",
    );
    res.status(503).json({
      status: "error",
      message: "Image could not be processed; please try again.",
      retryable: true,
    });
    return;
  }
  req.log.info(
    {
      originalBytes: compressed.originalBytes,
      compressedBytes: compressed.compressedBytes,
      width: compressed.width,
      height: compressed.height,
    },
    "Image compressed for moderation",
  );

  // ── Step 2: moderate (Anthropic Vision) ────────────────────────────────
  // senderId / connectionId arrive as multipart form fields alongside the
  // file. When present, the engine wrapper will fire a parent alert if
  // the scan returns a genuine "unsafe" verdict; when absent (e.g. an
  // admin-side scan or a dev probe), the alert is skipped.
  const body = (req.body ?? {}) as {
    senderId?: unknown;
    connectionId?: unknown;
  };
  const senderId =
    typeof body.senderId === "string" && body.senderId.length > 0
      ? body.senderId
      : undefined;
  const connectionId =
    typeof body.connectionId === "string" && body.connectionId.length > 0
      ? body.connectionId
      : undefined;

  const verdict = await moderateImageWithAlert({
    base64: compressed.base64,
    mediaType: compressed.mediaType,
    senderId,
    connectionId,
  });

  if (!verdict.isSafe) {
    // Distinguish a genuine policy rejection (422 — don't retry, content
    // is the problem) from an infrastructure failure (503 — moderator is
    // sick, retry may succeed). Without this split clients have no way to
    // offer the right next-step UX (apologise vs. retry).
    if (verdict.failureMode === "infrastructure") {
      req.log.warn(
        { reason: verdict.reason, mediaType: compressed.mediaType },
        "Image moderation infrastructure failure; client should retry",
      );
      res.status(503).json({
        status: "error",
        message: verdict.reason,
        retryable: true,
      });
      return;
    }
    req.log.info(
      { categories: verdict.categories, mediaType: compressed.mediaType, bytes: compressed.compressedBytes },
      "Image upload blocked by moderation",
    );
    res.status(422).json({
      status: "rejected",
      message: "Image was blocked by safety review and will not be uploaded.",
      categories: verdict.categories,
      reason: verdict.reason,
    });
    return;
  }

  // ── Step 3: Upload the COMPRESSED JPEG to Supabase Storage ─────────────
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

  const compressedBuffer = Buffer.from(compressed.base64, "base64");
  // Random, non-guessable object name. Never use the client-provided
  // originalname — it can contain path traversal or PII. Always .jpg now
  // because compressImage re-encodes everything as JPEG.
  const objectName = `${Date.now()}-${crypto.randomBytes(12).toString("hex")}.jpg`;
  const storedMediaType: AllowedImageMime = compressed.mediaType;

  const { error: uploadErr } = await supabase.storage
    .from(SUPABASE_BUCKET)
    .upload(objectName, compressedBuffer, {
      contentType: storedMediaType,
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
    bytes: {
      original: compressed.originalBytes,
      stored: compressed.compressedBytes,
    },
  });
}

export default router;
