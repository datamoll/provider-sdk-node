/**
 * Dispute screenshots: built from a file's bytes and checked before a request.
 *
 * Datamoll takes up to 3 pictures per dispute, PNG, JPEG or WebP, at most
 * 2 MiB each, as standard base64. The type is read from the file itself, as
 * Datamoll does; the pixel size (each side at most 10000 px) is left to
 * Datamoll.
 */
import type { components } from "../generated/openapi.js";

export type DisputeEvidence = components["schemas"]["DisputeEvidence"];

export const MAX_EVIDENCE = 3;
export const MAX_EVIDENCE_BYTES = 2 * 1024 * 1024;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type DisputeImageType = (typeof IMAGE_TYPES)[number];

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The picture's type from its first bytes, or null for anything else. */
export function imageType(data: Uint8Array): DisputeImageType | null {
  const starts = (signature: readonly number[], offset = 0) =>
    data.length >= offset + signature.length && signature.every((byte, index) => data[offset + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (starts([0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (data.length >= 12 && starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  return null;
}

/**
 * One screenshot for `evidence`, from the picture file's bytes. Throws a
 * `TypeError` when the file is empty, larger than 2 MiB, or not a PNG, JPEG
 * or WebP picture.
 */
export function createDisputeEvidence(data: Uint8Array | ArrayBuffer): DisputeEvidence {
  if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) {
    throw new TypeError("createDisputeEvidence() takes the picture file's bytes (Uint8Array or ArrayBuffer).");
  }
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  checkPicture(bytes, "Screenshot");
  return { content_type: imageType(bytes) as DisputeImageType, data: encodeBase64(bytes) };
}

/** `evidence` as given, rejected with a `TypeError` before any request. */
export function checkEvidence(value: unknown): DisputeEvidence[] | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new TypeError("evidence must be an array of screenshots; build each with createDisputeEvidence().");
  }
  if (value.length > MAX_EVIDENCE) {
    throw new TypeError(`evidence takes at most ${MAX_EVIDENCE} screenshots.`);
  }

  return value.map((item: unknown, index): DisputeEvidence => {
    const name = `evidence[${index + 1}]`;
    if (
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item) ||
      Object.keys(item).sort().join(",") !== "content_type,data"
    ) {
      throw new TypeError(`${name} must hold exactly content_type and data; build it with createDisputeEvidence().`);
    }
    const { content_type: contentType, data } = item as Record<string, unknown>;
    // Informational for Datamoll, which reads the type from the file.
    if (typeof contentType !== "string" || contentType.length < 6 || contentType.length > 32) {
      throw new TypeError(`${name}.content_type must be a picture type such as image/png (6 to 32 characters).`);
    }
    if (typeof data !== "string" || !BASE64.test(data)) {
      throw new TypeError(`${name}.data must be standard base64, without a data: prefix or line breaks.`);
    }
    // Bigger than 2 MiB in base64: refused without decoding it.
    if (data.length > Math.ceil(MAX_EVIDENCE_BYTES / 3) * 4) {
      throw new TypeError(`${name} is larger than 2 MiB.`);
    }
    checkPicture(decodeBase64(data), name);
    return { content_type: contentType, data };
  });
}

function checkPicture(bytes: Uint8Array, name: string): void {
  if (bytes.length === 0) {
    throw new TypeError(`${name} is empty.`);
  }
  if (bytes.length > MAX_EVIDENCE_BYTES) {
    throw new TypeError(`${name} is larger than 2 MiB.`);
  }
  if (imageType(bytes) === null) {
    throw new TypeError(`${name} is not a PNG, JPEG or WebP picture.`);
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
