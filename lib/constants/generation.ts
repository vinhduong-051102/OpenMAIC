/**
 * Constants for PDF content generation
 * Shared between client and server code
 */

// PDF content truncation limit (characters)
export const MAX_PDF_CONTENT_CHARS = 50000;

/**
 * Most words of material text one course is made of: longer materials are
 * split into consecutive courses of at most this many words each (see
 * `lib/document/split.ts`). A word is a run of non-whitespace characters
 * (split on \s+), so a Vietnamese syllable counts as one word.
 *
 * 7000 words keep a part inside the 50000-character budget above with room
 * to spare: about 85% of it (42500 characters) at 6 characters a word
 * (English, the space included), and about 32000-35000 characters at the
 * 4.5-5 characters of a Vietnamese syllable.
 */
export const MAX_WORDS_PER_COURSE = 7000;

// Maximum number of images to send as vision content parts
export const MAX_VISION_IMAGES = 20;

// Providers cap the base64 payload, which is about 4/3 the decoded byte length.
export const MAX_VISION_IMAGE_BASE64_BYTES = 1024 * 1024;
export const MAX_VISION_IMAGE_DIMENSION = 2048;

// Size cap for one course material document (bytes), enforced by the extract
// route on both the multipart and asset-id forms and by the vision-image
// resolution (`resolveVisionImagesForPrompt`) so an oversized asset is
// rejected at `identify` — before any bytes are materialized.
export const MAX_EXTRACT_DOCUMENT_FILE_SIZE_BYTES = 50 * 1024 * 1024;
