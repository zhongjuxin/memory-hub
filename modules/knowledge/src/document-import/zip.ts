import { inflateRawSync } from "node:zlib";
import { LIMITS, requireBound, utf8 } from "./contract.js";

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n; for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0;
});
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff; for (const b of data) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0;
}
/** Central-directory validation happens BEFORE inflation. No filesystem extraction, links, ZIP64 or encryption. */
export function readBoundedZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireBound(b.length >= 22 && b.length <= LIMITS.inputBytes, "ZIP_SIZE", 413);
  let end = -1;
  for (let p = b.length - 22; p >= Math.max(0, b.length - 65557); p--) {
    if (b.readUInt32LE(p) === 0x06054b50 && p + 22 + b.readUInt16LE(p + 20) === b.length) { end = p; break; }
  }
  requireBound(end >= 0, "ZIP_END_MISSING");
  const entries = b.readUInt16LE(end + 10), cdSize = b.readUInt32LE(end + 12), cd = b.readUInt32LE(end + 16);
  requireBound(b.readUInt16LE(end + 4) === 0 && b.readUInt16LE(end + 6) === 0 && b.readUInt16LE(end + 8) === entries,
    "ZIP_MULTIDISK_REJECTED");
  requireBound(entries !== 65535 && cd !== 0xffffffff && cdSize !== 0xffffffff &&
    !(end >= 20 && b.readUInt32LE(end - 20) === 0x07064b50), "ZIP64_REJECTED");
  requireBound(entries > 0 && entries <= LIMITS.entries, "ZIP_ENTRY_LIMIT", 413);
  requireBound(cd + cdSize === end && cd >= 0, "ZIP_DIRECTORY_INVALID");
  const plans: Array<{ name: string; offset: number; size: number; compressed: number; method: number; crc: number }> = [];
  const names = new Set<string>(); let p = cd, total = 0; const ranges: Array<[number, number]> = [];
  const extra = (start: number, length: number) => {
    const stop = start + length;
    while (start < stop) {
      requireBound(start + 4 <= stop, "ZIP_EXTRA_INVALID");
      const id = b.readUInt16LE(start), len = b.readUInt16LE(start + 2);
      requireBound(![0x0001, 0x9901, 0x0017].includes(id), "ZIP64_OR_ENCRYPTION_REJECTED");
      start += 4 + len; requireBound(start <= stop, "ZIP_EXTRA_INVALID");
    }
  };
  for (let i = 0; i < entries; i++) {
    requireBound(p + 46 <= end && b.readUInt32LE(p) === 0x02014b50, "ZIP_DIRECTORY_INVALID");
    const flags = b.readUInt16LE(p + 8), method = b.readUInt16LE(p + 10), crc = b.readUInt32LE(p + 16),
      compressed = b.readUInt32LE(p + 20), size = b.readUInt32LE(p + 24), nl = b.readUInt16LE(p + 28),
      el = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32), offset = b.readUInt32LE(p + 42);
    requireBound((flags & ~0x808) === 0, "ZIP_ENCRYPTION_OR_FLAGS_REJECTED");
    requireBound(method === 0 || method === 8, "ZIP_METHOD_REJECTED");
    requireBound(p + 46 + nl + el + cl <= end && nl > 0 && nl <= 512, "ZIP_NAME_INVALID");
    const name = utf8(b.subarray(p + 46, p + 46 + nl));
    requireBound(!/[\\\x00-\x1f\x7f:%]/.test(name) && !name.startsWith("/") &&
      name.split("/").every((s, j, a) => s !== ".." && s !== "." && (s !== "" || j === a.length - 1)), "ZIP_PATH_TRAVERSAL");
    requireBound(!names.has(name.toLowerCase()), "ZIP_DUPLICATE_ENTRY"); names.add(name.toLowerCase());
    requireBound((b.readUInt32LE(p + 38) >>> 16 & 0xf000) !== 0xa000 && b.readUInt16LE(p + 34) === 0,
      "ZIP_LINK_OR_DISK_REJECTED");
    requireBound(size !== 0xffffffff && compressed !== 0xffffffff && offset !== 0xffffffff, "ZIP64_REJECTED");
    total += size;
    requireBound(size <= LIMITS.entryBytes && total <= LIMITS.expandedBytes &&
      (size === 0 || compressed > 0 && size / compressed <= LIMITS.ratio), "ZIP_EXPANSION_LIMIT", 413);
    extra(p + 46 + nl, el);
    requireBound(offset + 30 <= cd && b.readUInt32LE(offset) === 0x04034b50, "ZIP_LOCAL_INVALID");
    const lnl = b.readUInt16LE(offset + 26), lel = b.readUInt16LE(offset + 28), data = offset + 30 + lnl + lel;
    requireBound(data + compressed <= cd && b.readUInt16LE(offset + 6) === flags && b.readUInt16LE(offset + 8) === method &&
      b.subarray(offset + 30, offset + 30 + lnl).equals(b.subarray(p + 46, p + 46 + nl)), "ZIP_LOCAL_MISMATCH");
    extra(offset + 30 + lnl, lel);
    if (!(flags & 8)) requireBound(b.readUInt32LE(offset + 14) === crc && b.readUInt32LE(offset + 18) === compressed &&
      b.readUInt32LE(offset + 22) === size, "ZIP_LOCAL_MISMATCH");
    requireBound(ranges.every(([a, z]) => data + compressed <= a || offset >= z), "ZIP_OVERLAPPING_ENTRY");
    ranges.push([offset, data + compressed]); plans.push({ name, offset: data, size, compressed, method, crc });
    p += 46 + nl + el + cl;
  }
  requireBound(p === end, "ZIP_DIRECTORY_INVALID");
  const out = new Map<string, Uint8Array>();
  for (const e of plans) {
    const raw = b.subarray(e.offset, e.offset + e.compressed);
    const data = e.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, e.size) });
    requireBound(data.length === e.size && crc32(data) === e.crc, "ZIP_CRC_OR_SIZE_MISMATCH");
    out.set(e.name, data);
  }
  return out;
}
