import { DEFAULT_GUARD, GatewayError } from "./guard.js";
import type { ImageMediaType, RunImage } from "../sdk/protocol.js";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_METADATA = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);

function invalidImage(): never {
  throw new GatewayError(400, "INVALID_IMAGE", "Invalid image data for the specified media type.");
}

export function stripImageMetadata(mediaType: ImageMediaType, image: Buffer): Buffer {
  switch (mediaType) {
    case "image/png": return stripPng(image);
    case "image/jpeg": return stripJpeg(image);
    case "image/webp": return stripWebP(image);
  }
}

export function decodeRunImage(img: RunImage, maxBytes = DEFAULT_GUARD.maxImageBytes): Buffer {
  const encoded = img.dataBase64;
  const size = Math.floor(encoded.length * 3 / 4) - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
  if (size > maxBytes) {
    throw new GatewayError(413, "IMAGE_TOO_LARGE", "An image exceeds the configured decoded size limit.");
  }
  if (!encoded || encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) ||
      (encoded.endsWith("=") && encoded.length % 4 !== 0)) invalidImage();
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length !== size) invalidImage();
  return stripImageMetadata(img.mediaType, decoded);
}

function stripPng(image: Buffer): Buffer {
  if (!image.subarray(0, 8).equals(PNG_SIGNATURE)) invalidImage();
  const chunks = [image.subarray(0, 8)];
  let hasPixels = false;
  for (let off = 8; off + 12 <= image.length;) {
    const len = image.readUInt32BE(off);
    const end = off + 12 + len;
    const type = image.toString("ascii", off + 4, off + 8);
    if (end > image.length || (off === 8 && (type !== "IHDR" || len !== 13))) invalidImage();
    if (!PNG_METADATA.has(type)) chunks.push(image.subarray(off, end));
    if (type === "IDAT") hasPixels = true;
    if (type === "IEND") {
      if (len !== 0 || end !== image.length || !hasPixels) invalidImage();
      return Buffer.concat(chunks);
    }
    off = end;
  }
  return invalidImage();
}

function stripJpeg(image: Buffer): Buffer {
  if (image[0] !== 0xff || image[1] !== 0xd8) invalidImage();
  const segments = [image.subarray(0, 2)];
  let seenScan = false;
  let inScan = false;
  let off = 2;
  while (off < image.length) {
    if (inScan) {
      const scan = off;
      while (off < image.length) {
        if (image[off++] !== 0xff) continue;
        const markerStart = off - 1;
        while (image[off] === 0xff) off++;
        const marker = image[off] ?? -1;
        if (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) {
          off++;
          continue;
        }
        segments.push(image.subarray(scan, markerStart));
        off = markerStart;
        break;
      }
      inScan = false;
    }
    const start = off;
    if (image[off++] !== 0xff) invalidImage();
    while (image[off] === 0xff) off++;
    const marker = image[off++];
    if (marker === 0xd9) {
      if (!seenScan || off !== image.length) invalidImage();
      segments.push(image.subarray(start, off));
      return Buffer.concat(segments);
    }
    if (marker === 0x01) {
      segments.push(image.subarray(start, off));
      continue;
    }
    if (marker === undefined || marker === 0 || marker === 0xd8 ||
        (marker >= 0xd0 && marker <= 0xd7) || off + 2 > image.length) invalidImage();
    const len = image.readUInt16BE(off);
    off += len;
    if (len < 2 || off > image.length) invalidImage();
    if (!(marker >= 0xe1 && marker <= 0xef) && marker !== 0xfe) {
      segments.push(image.subarray(start, off));
    }
    if (marker === 0xda) seenScan = inScan = true;
  }
  return invalidImage();
}

function stripWebP(image: Buffer): Buffer {
  if (image.length < 12 || image.toString("ascii", 0, 4) !== "RIFF" ||
      image.toString("ascii", 8, 12) !== "WEBP" || image.readUInt32LE(4) !== image.length - 8) invalidImage();
  const chunks = [image.subarray(0, 12)];
  let hasPixels = false;
  let off = 12;
  while (off + 8 <= image.length) {
    const type = image.toString("ascii", off, off + 4);
    const len = image.readUInt32LE(off + 4);
    const end = off + 8 + len + len % 2;
    if (end > image.length) invalidImage();
    if (type === "VP8 " || type === "VP8L" || type === "ANMF") hasPixels = true;
    if (type === "VP8X") {
      if (len !== 10) invalidImage();
      const chunk = Buffer.from(image.subarray(off, end));
      chunk[8] = (chunk[8] ?? 0) & ~0x0c;
      chunks.push(chunk);
    } else if (type !== "EXIF" && type !== "XMP ") {
      chunks.push(image.subarray(off, end));
    }
    off = end;
  }
  if (off !== image.length || !hasPixels) invalidImage();
  const output = Buffer.concat(chunks);
  output.writeUInt32LE(output.length - 8, 4);
  return output;
}
