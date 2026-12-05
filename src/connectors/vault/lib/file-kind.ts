/**
 * FIX-02 (vault spec, lot 0): tell a text note from a file that is not one,
 * so `vault_read` refuses a PDF or an image with an explicit error instead of
 * returning an empty or corrupted text.
 *
 * Binary = a known signature (PDF, images, archives and Office documents),
 * or Git's own heuristic: a NUL byte in the first 8,000 bytes. A text that is
 * not valid UTF-8 but has no NUL byte is still read (lossily), as before.
 */
import { VaultUnreadableFileError } from "@/core/connector-errors";

/** Notes are read up to this size (GitHub raw media type, Drive download). */
export const MAX_NOTE_READ_BYTES = 10 * 1024 * 1024;

const SIGNATURES: ReadonlyArray<{ kind: string; match: (b: Uint8Array) => boolean }> = [
  { kind: "PDF file", match: (b) => startsWith(b, [0x25, 0x50, 0x44, 0x46, 0x2d]) },
  { kind: "PNG image", match: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47]) },
  { kind: "JPEG image", match: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  { kind: "GIF image", match: (b) => startsWith(b, [0x47, 0x49, 0x46, 0x38]) },
  {
    kind: "WebP image",
    match: (b) =>
      startsWith(b, [0x52, 0x49, 0x46, 0x46]) &&
      startsWith(b.subarray(8), [0x57, 0x45, 0x42, 0x50]),
  },
  {
    kind: "ZIP archive or Office document",
    match: (b) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]),
  },
  { kind: "gzip archive", match: (b) => startsWith(b, [0x1f, 0x8b]) },
];

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  return prefix.every((v, i) => bytes[i] === v);
}

/** What kind of binary file `bytes` is, or null for text. */
export function binaryKindOf(bytes: Uint8Array): string | null {
  for (const s of SIGNATURES) if (s.match(bytes)) return s.kind;
  const head = bytes.subarray(0, 8000);
  return head.includes(0) ? "binary file" : null;
}

/**
 * A binary MIME type as Google Drive reports it, or null when the file may
 * be text (`text/*`, Markdown, JSON, and `application/octet-stream`, which
 * Drive gives to some `.md` files: their bytes are checked instead).
 */
export function binaryKindOfMime(mime: string | undefined): string | null {
  if (!mime) return null;
  const m = mime.toLowerCase();
  if (m === "application/pdf") return "PDF file";
  if (m.startsWith("image/") && m !== "image/svg+xml") return `${m.slice(6).toUpperCase()} image`;
  if (m.startsWith("audio/")) return "audio file";
  if (m.startsWith("video/")) return "video file";
  if (
    m === "application/zip" ||
    m === "application/x-zip-compressed" ||
    m === "application/gzip" ||
    m === "application/x-7z-compressed" ||
    m === "application/vnd.rar" ||
    m === "application/msword" ||
    m.startsWith("application/vnd.ms-") ||
    m.startsWith("application/vnd.openxmlformats-officedocument.") ||
    m.startsWith("application/vnd.oasis.opendocument.")
  ) {
    return "archive or Office document";
  }
  return null;
}

/** Refuse a file over the reading limit. */
export function assertReadableSize(path: string, size: number, kind = "file"): void {
  if (size > MAX_NOTE_READ_BYTES) {
    throw new VaultUnreadableFileError(path, { reason: "too-large", kind, size });
  }
}

/** The text of a note's bytes; throws VaultUnreadableFileError for a binary file. */
export function decodeNoteBytes(path: string, bytes: Uint8Array): string {
  assertReadableSize(path, bytes.length);
  const kind = binaryKindOf(bytes);
  if (kind)
    throw new VaultUnreadableFileError(path, { reason: "binary", kind, size: bytes.length });
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf-8");
}
