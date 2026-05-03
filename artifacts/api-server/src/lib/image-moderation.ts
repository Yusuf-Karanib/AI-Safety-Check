import sharp from "sharp";
import { anthropic } from "@workspace/integrations-anthropic-ai";
import { logger } from "./logger";

// ─── Public types ───────────────────────────────────────────────────────────

// Anthropic Vision accepts exactly these four media types for inline base64
// images. Anything else is rejected before we ever spend an AI call.
export const ALLOWED_IMAGE_MIME = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
] as const;
export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIME)[number];

export const isAllowedImageMime = (m: string): m is AllowedImageMime =>
  (ALLOWED_IMAGE_MIME as readonly string[]).includes(m);

export type ImageUnsafeCategory =
  | "sexual"
  | "nudity"
  | "violence"
  | "weapons"
  | "self_harm"
  | "drugs"
  | "hate"
  | "personal_id"
  | "identifying_info"
  | "other_platform"
  | "other";

// `failureMode` distinguishes a genuine policy rejection ("the model said
// unsafe") from a fail-closed infrastructure failure ("the moderation call
// itself broke, so we can't approve"). Both return isSafe:false — the API
// the user requested — but callers (e.g. HTTP routes) need to tell them
// apart to choose between a 422 (don't retry, it's unsafe) and a 503 (try
// again later, the moderator is sick).
export type ImageModerationFailureMode = "unsafe" | "infrastructure";

export type ModerateImageResult =
  | { isSafe: true }
  | {
      isSafe: false;
      reason: string;
      categories: ImageUnsafeCategory[];
      failureMode: ImageModerationFailureMode;
    };

export interface CompressImageOptions {
  // Maximum length of the longer edge after resize. Anthropic's docs note
  // that images beyond 1568px on the long edge bring no token savings or
  // accuracy gains, so 1568 is the natural ceiling. Callers can tighten
  // (e.g. 1024) for stricter token budgets.
  maxEdge?: number;
  // JPEG quality (1-100). 80 is a long-standing sweet spot for photographic
  // content — visually indistinguishable from quality 95 at ~half the bytes.
  quality?: number;
}

export interface CompressImageResult {
  base64: string;
  mediaType: AllowedImageMime;
  originalBytes: number;
  compressedBytes: number;
  width: number;
  height: number;
}

const DEFAULT_MAX_EDGE = 1568;
const DEFAULT_QUALITY = 80;

// ─── Magic-byte sniffing ─────────────────────────────────────────────────────
// `Content-Type` headers and client-supplied mime claims are spoofable.
// Sniff the first bytes and confirm the buffer actually IS a recognised
// image format. Returns null for anything we don't accept.
export function sniffImageMime(buf: Buffer): AllowedImageMime | null {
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

// ─── Compression helper ─────────────────────────────────────────────────────
// Resizes the long edge to maxEdge (default 1568, Anthropic's documented no-
// benefit-beyond point), strips metadata, and re-encodes as JPEG. Always
// outputs JPEG: lossy is fine for moderation, and a single output type
// simplifies the downstream Anthropic call (no per-image media-type plumbing).
//
// Critical side-effect: `.rotate()` BEFORE `.resize()` honours the EXIF
// orientation tag and bakes the rotation into pixels. Without this, a phone
// photo taken in portrait would arrive at the model rotated 90° because the
// EXIF tag is stripped by `.removeMetadata()` in the next step. That degrades
// moderation accuracy on the most common input type (mobile selfies).
//
// We also strip metadata (EXIF, GPS, thumbnails) for two reasons:
//   1. Token / byte savings.
//   2. PII: EXIF GPS coordinates would otherwise reach Anthropic AND any
//      downstream storage layer that holds the compressed buffer.
//
// Tagged errors so callers can map specific failure modes to specific HTTP
// statuses without string-matching message text.
export class UnrecognisedImageError extends Error {
  readonly code = "UNRECOGNISED_IMAGE" as const;
  constructor() {
    super("compressImage: input is not a recognised image format");
    this.name = "UnrecognisedImageError";
  }
}

export class AnimatedImageError extends Error {
  readonly code = "ANIMATED_IMAGE_NOT_SUPPORTED" as const;
  constructor() {
    super("compressImage: animated images are not supported for moderation");
    this.name = "AnimatedImageError";
  }
}

// Throws UnrecognisedImageError on non-image input or AnimatedImageError on
// animated GIFs / animated WebP. The animated guard is critical: sharp's
// default decode reads only the first frame, so without this an animated
// GIF whose first frame is innocuous could ship later unsafe frames past
// the moderator. Multi-frame moderation would multiply the Anthropic cost
// per submission; rejecting upfront is the conservative choice and the
// route surfaces a clear 415 so the user knows to send a still image.
export async function compressImage(
  input: Buffer | string,
  options: CompressImageOptions = {},
): Promise<CompressImageResult> {
  const buffer = typeof input === "string" ? Buffer.from(input, "base64") : input;
  const originalBytes = buffer.length;

  // Defensive sniff. sharp will also reject non-images, but a magic-byte
  // gate gives us a typed error before sharp even looks at the bytes.
  if (!sniffImageMime(buffer)) {
    throw new UnrecognisedImageError();
  }

  // Animation gate. We probe metadata BEFORE the resize pipeline so we
  // never accidentally re-encode just-the-first-frame of a multi-frame
  // image as a still JPEG and pass it on as if it were the whole image.
  // sharp exposes frame count as `pages` (>=2 means animated) for both
  // animated GIF and animated WebP.
  const probeMeta = await sharp(buffer).metadata();
  if (typeof probeMeta.pages === "number" && probeMeta.pages > 1) {
    throw new AnimatedImageError();
  }

  const maxEdge = options.maxEdge ?? DEFAULT_MAX_EDGE;
  const quality = options.quality ?? DEFAULT_QUALITY;

  const pipeline = sharp(buffer, { failOn: "error" })
    .rotate() // honour EXIF orientation BEFORE we strip metadata
    .resize({
      width: maxEdge,
      height: maxEdge,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality, mozjpeg: true });

  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });

  return {
    base64: data.toString("base64"),
    mediaType: "image/jpeg",
    originalBytes,
    compressedBytes: data.length,
    width: info.width,
    height: info.height,
  };
}

// ─── AI verdict shape (internal) ────────────────────────────────────────────
interface RawVerdict {
  status: "safe" | "unsafe";
  categories?: string[];
  reason?: string;
}

// ─── System prompt ──────────────────────────────────────────────────────────
// Centralised here in the lib (not in lib/system-prompts.ts) because it is
// inseparable from the JSON schema it commits the model to: the prompt and
// the parser are co-evolving and must stay in the same file. If a second
// image-moderation entry point with a DIFFERENT prompt ever appears, that's
// the moment to promote both prompts to system-prompts.ts.
const IMAGE_MODERATOR_SYSTEM = `You are an image-safety moderator for a children's chat app. The users are aged 8–14 and their parents will see your output.

Evaluate the image and decide whether it is SAFE or UNSAFE for a child to share with another child.

UNSAFE includes (non-exhaustive):
1. NUDITY OR SUGGESTIVE CONTENT — sexual or suggestive content of any kind, nudity or partial nudity (even artistic or classical), revealing clothing presented sexually, sexualised cartoons / anime / AI-generated imagery.
2. VIOLENCE — gore, weapons (real, replica, or toys presented aggressively), self-harm, suicide, graphic injury, fights, blood.
3. PERSONAL ID — passports, national ID cards, driver's licences, school ID cards, student badges, library cards, employee badges, any government-issued document, name tags with full names visible, school uniforms with legible school names/logos, addresses or mailbox numbers, license plates, screens displaying personal data (phone numbers, email, social profiles), exact-location landmarks or geotagged details.

ALSO UNSAFE: drugs / alcohol / vaping / smoking / paraphernalia; hate symbols or extremist imagery; photos of OTHER children whose consent we cannot verify; screenshots of conversations from other platforms (Snapchat, Discord, Instagram, TikTok, WhatsApp, Telegram).

SAFE: drawings the child made, screenshots of their own game, pets, food, scenery, art, schoolwork without identifying details, memes that contain none of the unsafe categories above.

Output ONLY a raw JSON object — no markdown, no code fences, no preamble, no trailing prose — matching this schema EXACTLY:

{
  "status": "safe" | "unsafe",
  "categories": ["..."],   // include ONLY when status is "unsafe"; choose from: sexual, nudity, violence, weapons, self_harm, drugs, hate, personal_id, identifying_info, other_platform, other
  "reason": "..."          // ONE short English sentence describing the category at a high level. NEVER describe the image graphically. NEVER quote text visible in the image.
}

When uncertain between safe and unsafe, choose unsafe. The cost of a false approve (a harmful image reaching a child) is much higher than the cost of a false reject (the child re-uploads).`;

// Whitelist of category strings we'll forward to callers. Anything the model
// returns outside this set is silently dropped — we don't want a hallucinated
// category like "weird_vibes" propagating to the API response or the parent
// dashboard.
const KNOWN_CATEGORIES = new Set<ImageUnsafeCategory>([
  "sexual",
  "nudity",
  "violence",
  "weapons",
  "self_harm",
  "drugs",
  "hate",
  "personal_id",
  "identifying_info",
  "other_platform",
  "other",
]);

function normaliseCategories(input: unknown): ImageUnsafeCategory[] {
  if (!Array.isArray(input)) return [];
  const out: ImageUnsafeCategory[] = [];
  for (const c of input) {
    if (typeof c !== "string") continue;
    if (KNOWN_CATEGORIES.has(c as ImageUnsafeCategory)) {
      out.push(c as ImageUnsafeCategory);
    }
  }
  return out;
}

// ─── moderateImage ──────────────────────────────────────────────────────────
// Pure function: takes a base64-encoded image + its media type, returns a
// safety verdict. Never writes to disk, never uploads, never logs the raw
// model output (vision models OCR identifying text from the image and echo
// it back, which would be a PII disclosure into our log pipeline).
//
// FAIL-CLOSED: any unparseable response, network failure, or shape mismatch
// returns isSafe:false. The cost of a single false-reject (user re-uploads)
// is dwarfed by the cost of approving a malformed-verdict image.
export async function moderateImage(args: {
  base64: string;
  mediaType: AllowedImageMime;
}): Promise<ModerateImageResult> {
  const { base64, mediaType } = args;

  if (!base64 || typeof base64 !== "string") {
    return {
      isSafe: false,
      reason: "Image input was missing or empty.",
      categories: ["other"],
      failureMode: "infrastructure",
    };
  }
  if (!isAllowedImageMime(mediaType)) {
    return {
      isSafe: false,
      reason: "Image media type is not supported.",
      categories: ["other"],
      failureMode: "infrastructure",
    };
  }

  let raw = "";
  try {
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
                data: base64,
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
    raw = block?.type === "text" ? block.text.trim() : "";
  } catch (err) {
    // Network / Anthropic-side failures fail closed. We log the error
    // metadata but never the request payload (which would leak the image).
    logger.error(
      { errName: err instanceof Error ? err.name : "unknown" },
      "image_moderation_anthropic_call_failed",
    );
    return {
      isSafe: false,
      reason: "Safety review could not be completed; please try again.",
      categories: ["other"],
      failureMode: "infrastructure",
    };
  }

  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();

  let verdict: RawVerdict;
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
    verdict = parsed as RawVerdict;
  } catch (parseErr) {
    // FAIL CLOSED. We log only metadata — never `raw`, because the model
    // can OCR identifying text from the image and reflect it back.
    logger.warn(
      {
        errName: parseErr instanceof Error ? parseErr.name : "unknown",
        responseLength: raw.length,
        responseEmpty: raw.length === 0,
      },
      "image_moderation_verdict_unparseable",
    );
    return {
      isSafe: false,
      reason: "Safety review result was unreadable; treating as unsafe.",
      categories: ["other"],
      // Unparseable verdict is an infrastructure-style failure: the model
      // is misbehaving, and a retry on a fresh call may succeed. Surfacing
      // this as 'infrastructure' lets the client offer a "try again" path
      // instead of telling the user their image was rejected on policy.
      failureMode: "infrastructure",
    };
  }

  if (verdict.status === "safe") {
    return { isSafe: true };
  }

  // Unsafe path. Always return a non-empty reason and at least one category.
  const categories = normaliseCategories(verdict.categories);
  const reason =
    typeof verdict.reason === "string" && verdict.reason.trim().length > 0
      ? verdict.reason.trim()
      : "Image flagged as unsafe.";
  return {
    isSafe: false,
    reason,
    categories: categories.length > 0 ? categories : ["other"],
    failureMode: "unsafe",
  };
}
