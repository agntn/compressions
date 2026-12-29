/**
 * The .xz container, after The .xz File Format 1.2.1: streams of blocks, each with filters, LZMA2
 * data and a check, then an index and a footer.
 */
import { crc32, crc64 } from "@agntn/hashes/crc";
import { sha256 } from "@agntn/hashes/sha2";
import { concat, equalBytes, Output } from "./bytes.ts";
import { ChecksumError, DecompressError, LimitError, UnsupportedError } from "./errors.ts";
import type { LzmaEncoder } from "./lzma-encoder.ts";
import { decodeLzma2, encodeLzma2, lzma2DictionaryByte } from "./lzma2.ts";
import type { Details } from "./types.ts";

/** The checks an xz block can carry, by the names `xz --check` takes. */
export const XZ_CHECKS = ["none", "crc32", "crc64", "sha256"] as const;

/** An xz check. */
export type XzCheck = (typeof XZ_CHECKS)[number];

const MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] as const;
const CHECK_IDS: Readonly<Record<XzCheck, number>> = { none: 0, crc32: 1, crc64: 4, sha256: 10 };
/** Bytes of the check for each of the sixteen check ids. */
const CHECK_SIZES = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64] as const;
const LZMA2 = 0x21;
const DELTA = 3;
const X86 = 4;
/** Filter names by id, for errors about the ones this package does not undo. */
const FILTER_NAMES: Readonly<Record<number, string>> = {
  5: "PowerPC",
  6: "IA-64",
  7: "ARM",
  8: "ARM-Thumb",
  9: "SPARC",
  10: "ARM64",
  11: "RISC-V",
};

/**
 * Reads a 32-bit little-endian integer.
 *
 * @param data - The bytes.
 * @param offset - Where it starts.
 * @returns {number} The unsigned value.
 */
function u32le(data: Uint8Array, offset: number): number {
  return (
    (data[offset]! |
      (data[offset + 1]! << 8) |
      (data[offset + 2]! << 16) |
      (data[offset + 3]! << 24)) >>>
    0
  );
}

/**
 * Writes a 32-bit little-endian integer.
 *
 * @param value - The unsigned value.
 * @returns {number[]} Four bytes.
 */
function le32(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24];
}

/**
 * The CRC-32 of bytes as an unsigned integer, as xz stores it little-endian.
 *
 * @param bytes - The bytes.
 * @returns {number} The CRC.
 */
function crcOf(bytes: Uint8Array): number {
  const digest = crc32(bytes);
  return ((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0;
}

/** Input and output shared by the streams in an xz file. */
interface XzInput {
  data: Uint8Array;
  out: Output;
}

/** The fields protected by one CRC-32. */
interface CrcFields {
  covered: Uint8Array;
  what: string;
}

/**
 * Checks the stored CRC-32 of a stream structure.
 *
 * @param input - The xz file and its output.
 * @param at - Offset of the stored CRC.
 * @param fields - The covered bytes and the structure's name.
 */
function checkCrc(input: Readonly<XzInput>, at: number, fields: Readonly<CrcFields>): void {
  const { data, out } = input;
  const { covered, what } = fields;
  if (at + 4 > data.length) throw out.fail("unexpected end of data");
  if (u32le(data, at) !== crcOf(covered)) {
    throw new ChecksumError("lzma", `xz ${what} CRC-32 does not match`, {
      offset: at,
      partial: out.take(),
    });
  }
}

/** Only the header or index can supply these fields. */
interface Fields extends XzInput {
  end: number;
}

/**
 * Reads a variable-length integer, seven bits per byte, lowest first.
 *
 * @param fields - The header or index.
 * @param offset - Where the integer starts.
 * @returns {[number, number]} The value and the offset after it.
 */
function vli(fields: Readonly<Fields>, offset: number): [number, number] {
  const { data, end, out } = fields;
  let value = 0;
  for (let i = 0; i < 9 && offset + i < end; i++) {
    const byte = data[offset + i]!;
    value += (byte & 0x7f) * 2 ** (7 * i);
    if (byte & 0x80) continue;
    if (i > 0 && byte === 0) throw out.fail("integer with a needless zero byte", offset + i);
    return [value, offset + i + 1];
  }
  throw out.fail("integer runs past its field", offset);
}

/**
 * Writes a variable-length integer.
 *
 * @param value - Non-negative integer.
 * @returns {number[]} Its bytes.
 */
function vliBytes(value: number): number[] {
  const bytes: number[] = [];
  for (; value >= 0x80; value = Math.floor(value / 0x80)) bytes.push((value % 0x80) | 0x80);
  bytes.push(value);
  return bytes;
}

/**
 * Undoes the delta filter in place.
 *
 * @param bytes - The block's output.
 * @param distance - Delta distance, 1 to 256.
 */
function undoDelta(bytes: Uint8Array, distance: number): void {
  for (let i = distance; i < bytes.length; i++)
    bytes[i] = (bytes[i]! + bytes[i - distance]!) & 0xff;
}

/** Which byte of the target to test next, by the mask of recent opcodes, as xz 5.8 has it. */
const X86_BIT_NUMBER = [0, 1, 2, 2, 3] as const;

/**
 * Whether a byte is 0x00 or 0xff, the top byte of a near call or jump target.
 *
 * @param byte - The byte.
 * @returns {boolean} Whether it is.
 */
function test86(byte: number): boolean {
  return byte === 0 || byte === 0xff;
}

/** The bytes and starting address of one x86 filter pass. */
interface X86Block {
  bytes: Uint8Array;
  start: number;
}

/**
 * Restores the relative target of an x86 call or jump.
 *
 * @param i - Offset of the E8 or E9 opcode.
 * @param mask - The filter's mask of recent opcodes.
 * @param block - The bytes and their starting address.
 */
function convertX86(i: number, mask: number, block: Readonly<X86Block>): void {
  const { bytes, start } = block;
  const position = start + i;
  let source =
    (bytes[i + 1]! | (bytes[i + 2]! << 8) | (bytes[i + 3]! << 16) | (bytes[i + 4]! << 24)) >>> 0;
  let destination = (source - (position + 5)) >>> 0;
  while (mask !== 0) {
    const shift = 24 - X86_BIT_NUMBER[mask >>> 1]! * 8;
    if (!test86((destination >>> shift) & 0xff)) break;
    source = (destination ^ (2 ** (shift + 8) - 1)) >>> 0;
    destination = (source - (position + 5)) >>> 0;
  }
  const top = destination & 0x01000000 ? 0xff : 0;
  bytes[i + 1] = destination & 0xff;
  bytes[i + 2] = (destination >>> 8) & 0xff;
  bytes[i + 3] = (destination >>> 16) & 0xff;
  bytes[i + 4] = top;
}

/**
 * Ages the mask of recent opcodes by the bytes since the last one.
 *
 * @param mask - The mask.
 * @param gap - Bytes since the last E8 or E9.
 * @returns {number} The new mask.
 */
function ageMask(mask: number, gap: number): number {
  if (gap > 5) return 0;
  for (let i = 0; i < gap; i++) mask = (mask & 0x77) << 1;
  return mask;
}

/**
 * Undoes the x86 branch filter in place, as xz's `simple/x86.c` decodes it.
 *
 * @param bytes - The block's output.
 * @param start - The filter's start offset, usually 0.
 */
function undoX86(bytes: Uint8Array, start: number): void {
  const block = { bytes, start };
  let mask = 0;
  let previous = -5;
  for (let i = 0; i + 5 <= bytes.length; i++) {
    if (bytes[i] !== 0xe8 && bytes[i] !== 0xe9) continue;
    mask = ageMask(mask, i - previous);
    previous = i;
    const top = bytes[i + 4]!;
    if (test86(top) && mask >>> 1 <= 4 && mask >>> 1 !== 3) {
      convertX86(i, mask, block);
      i += 4;
      mask = 0;
    } else {
      mask |= test86(top) ? 0x11 : 1;
    }
  }
}

/** A filter of an xz block before LZMA2. */
interface Filter {
  id: number;
  properties: Uint8Array;
}

/** What a block header says. */
interface BlockHeader {
  /** Offset of the compressed data. */
  dataStart: number;
  compressedSize: number;
  uncompressedSize: number;
  filters: ReadonlyArray<Readonly<Filter>>;
}

/**
 * The name of a filter for messages.
 *
 * @param id - Filter id.
 * @returns {string} Such as `ARM`, or the id in hex.
 */
function filterName(id: number): string {
  if (id === LZMA2) return "LZMA2";
  return FILTER_NAMES[id] ?? `0x${id.toString(16)}`;
}

/**
 * LZMA2 must come last. Delta and x86 can only precede it.
 *
 * @param id - Filter id.
 * @param last - Whether it ends the chain.
 * @returns {string | undefined} What this reader cannot undo, if anything.
 */
function unsupportedFilter(id: number, last: boolean): string | undefined {
  const supported = last ? id === LZMA2 : id === DELTA || id === X86;
  if (supported) return undefined;
  const where =
    last === (id === LZMA2) ? "" : last ? " as the last filter" : " before the last filter";
  return `xz ${filterName(id)} filter${where}`;
}

/**
 * Reads one filter and checks its place in the chain.
 *
 * @param offset - Where its entry starts.
 * @param last - Whether this filter must be LZMA2.
 * @param fields - The block header.
 * @returns {[Filter, number]} The filter and the offset after it.
 */
function readFilter(offset: number, last: boolean, fields: Readonly<Fields>): [Filter, number] {
  const { data, end, out } = fields;
  const [id, at] = vli(fields, offset);
  const [length, from] = vli(fields, at);
  if (from + length > end) throw out.fail("filter properties run past the header", from);
  const problem = unsupportedFilter(id, last);
  if (problem) throw new UnsupportedError("lzma", problem, { offset, partial: out.take() });
  const properties = data.subarray(from, from + length);
  if (last) {
    if (length !== 1 || properties[0]! > 40)
      throw out.fail("LZMA2 filter properties out of range", from);
  } else if (id === DELTA ? length !== 1 : length !== 0 && length !== 4) {
    throw out.fail(`filter 0x${id.toString(16)} properties out of range`);
  }
  return [{ id, properties }, from + length];
}

/**
 * Reads and checks a block header.
 *
 * @param input - The xz file and its output.
 * @param start - Offset of its size byte.
 * @returns {BlockHeader} What it says.
 */
function readBlockHeader(input: Readonly<XzInput>, start: number): BlockHeader {
  const { data, out } = input;
  const size = (data[start]! + 1) * 4;
  const end = start + size - 4;
  if (start + size > data.length) throw out.fail("unexpected end of data");
  checkCrc(input, end, { covered: data.subarray(start, end), what: "block header" });
  const flags = data[start + 1]!;
  if (flags & 0x3c)
    throw new UnsupportedError("lzma", "reserved xz block flags are set", { offset: start + 1 });
  const fields = { data, out, end };
  let offset = start + 2;
  let compressedSize = -1;
  let uncompressedSize = -1;
  if (flags & 0x40) [compressedSize, offset] = vli(fields, offset);
  if (flags & 0x80) [uncompressedSize, offset] = vli(fields, offset);
  const filters: Filter[] = [];
  for (let i = 0; i <= (flags & 3); i++) {
    let filter: Filter;
    [filter, offset] = readFilter(offset, i === (flags & 3), fields);
    filters.push(filter);
  }
  if (data.subarray(offset, end).some(Boolean))
    throw out.fail("xz block header padding is not zero", offset);
  return {
    dataStart: start + size,
    compressedSize,
    uncompressedSize,
    filters: filters.slice(0, -1),
  };
}

/**
 * Undoes a block's filters, last applied first.
 *
 * @param block - The block's output, changed in place.
 * @param filters - The filters before LZMA2.
 */
function undoFilters(block: Uint8Array, filters: ReadonlyArray<Readonly<Filter>>): void {
  for (let i = filters.length - 1; i >= 0; i--) {
    const { id, properties } = filters[i]!;
    if (id === DELTA) undoDelta(block, properties[0]! + 1);
    else undoX86(block, properties.length === 4 ? u32le(properties, 0) : 0);
  }
}

/**
 * The check of a block's output in the stream's check type, as the stream stores it.
 *
 * @param check - Check id.
 * @param block - The block's output.
 * @returns {Uint8Array | undefined} The check, or nothing for one this package does not compute.
 */
function blockCheck(check: number, block: Uint8Array): Uint8Array | undefined {
  if (check === CHECK_IDS.crc32) return crc32(block).toReversed();
  if (check === CHECK_IDS.crc64) return crc64(block).toReversed();
  if (check === CHECK_IDS.sha256) return sha256(block);
  return check === CHECK_IDS.none ? new Uint8Array(0) : undefined;
}

/**
 * Decodes a block's LZMA2 data and checks its sizes against the header.
 *
 * @param input - The xz file and its output.
 * @param header - The block header.
 * @returns {number} Offset after the compressed data.
 */
function readBlockData(input: Readonly<XzInput>, header: Readonly<BlockHeader>): number {
  const { data, out } = input;
  const from = out.length;
  const known = header.compressedSize >= 0;
  const limit = known ? header.dataStart + header.compressedSize : data.length;
  if (limit > data.length) throw out.fail("unexpected end of data");
  const end = decodeLzma2(data, out, { start: header.dataStart, end: limit });
  if (known && end !== limit) throw out.fail("xz block compressed size does not match", end);
  if (header.uncompressedSize >= 0 && out.length - from !== header.uncompressedSize) {
    throw out.fail("xz block uncompressed size does not match", end);
  }
  return end;
}

/**
 * An x86 call can straddle the limit by four bytes.
 *
 * @param out - The file's output.
 * @param header - The block header.
 * @returns {Output} The same buffer with room for each x86 pass.
 */
function blockOutput(out: Output, header: Readonly<BlockHeader>): Output {
  let limit = out.limit;
  for (const filter of header.filters) {
    if (filter.id === X86) limit += 4;
  }
  if (limit === out.limit) return out;
  const block = new Output(out.format, limit);
  block.bytes = out.bytes;
  block.length = out.length;
  return block;
}

/**
 * Partial reads need the same filters as complete blocks.
 *
 * @param input - The xz file and its output.
 * @param header - The block header.
 * @returns {number} Offset after the compressed data.
 */
function decodeBlock(input: Readonly<XzInput>, header: Readonly<BlockHeader>): number {
  const { data, out } = input;
  if (!header.filters.length) return readBlockData(input, header);
  const from = out.length;
  const block = blockOutput(out, header);
  let result: number | DecompressError;
  try {
    result = readBlockData({ data, out: block }, header);
  } catch (error) {
    if (!(error instanceof DecompressError)) throw error;
    result = error;
  }
  const bytes = typeof result === "number" ? block.bytes : result.partial;
  undoFilters(bytes.subarray(from, block.length), header.filters);
  if (block.length > out.limit)
    throw new LimitError(out.format, out.limit, { partial: bytes.slice(0, out.limit) });
  if (typeof result !== "number") throw result;
  out.bytes = block.bytes;
  out.length = block.length;
  return result;
}

/** Header flags and observed block sizes for one stream. */
interface XzStream extends XzInput {
  flags: Uint8Array;
  check: number;
  records: ReadonlyArray<readonly [number, number]>;
}

/**
 * Verifies the block check against the decoded bytes.
 *
 * @param at - Offset of the check.
 * @param block - The block's output.
 * @param stream - The stream and its check type.
 * @returns {number} Offset after the check.
 */
function checkBlock(at: number, block: Uint8Array, stream: Readonly<XzStream>): number {
  const { data, out, check } = stream;
  const size = CHECK_SIZES[check]!;
  if (at + size > data.length) throw out.fail("unexpected end of data");
  const expected = blockCheck(check, block);
  if (expected && !equalBytes(data.subarray(at, at + size), expected)) {
    throw new ChecksumError("lzma", "xz block check does not match", {
      offset: at,
      partial: out.take(),
    });
  }
  return at + size;
}

/**
 * Reads one block: header, LZMA2 data, padding and check.
 *
 * @param stream - The stream and its check type.
 * @param start - Offset of the block header.
 * @returns {[number, number, number]} Offset after the block, its unpadded size and its output size.
 */
function readBlock(stream: Readonly<XzStream>, start: number): [number, number, number] {
  const { data, out, check } = stream;
  const header = readBlockHeader(stream, start);
  const from = out.length;
  const dataEnd = decodeBlock(stream, header);
  const block = out.bytes.subarray(from, out.length);
  const padded = dataEnd + ((4 - ((dataEnd - start) % 4)) % 4);
  if (data.subarray(dataEnd, padded).some(Boolean))
    throw out.fail("xz block padding is not zero", dataEnd);
  const end = checkBlock(padded, block, stream);
  return [end, dataEnd - start + CHECK_SIZES[check]!, block.length];
}

/**
 * Reads the index after the blocks and checks it against them.
 *
 * @param stream - The stream and the sizes of its decoded blocks.
 * @param start - Offset of its zero byte.
 * @returns {number} Offset after the index.
 */
function readIndex(stream: Readonly<XzStream>, start: number): number {
  const { data, out, records } = stream;
  const fields = { data, out, end: data.length };
  let [count, offset] = vli(fields, start + 1);
  if (count !== records.length) throw out.fail("xz index lists another number of blocks", offset);
  for (const [unpadded, size] of records) {
    let a: number;
    let b: number;
    [a, offset] = vli(fields, offset);
    [b, offset] = vli(fields, offset);
    if (a !== unpadded || b !== size) throw out.fail("xz index does not match the blocks", offset);
  }
  const padded = offset + ((4 - ((offset - start) % 4)) % 4);
  if (data.subarray(offset, padded).some(Boolean))
    throw out.fail("xz index padding is not zero", offset);
  checkCrc(stream, padded, { covered: data.subarray(start, padded), what: "index" });
  return padded + 4;
}

/**
 * Reads and checks a stream footer.
 *
 * @param offset - Offset of the footer.
 * @param indexSize - Bytes of the index, CRC included.
 * @param stream - The stream and its header flags.
 */
function readFooter(offset: number, indexSize: number, stream: Readonly<XzStream>): void {
  const { data, flags, out } = stream;
  if (offset + 12 > data.length) throw out.fail("unexpected end of data");
  checkCrc(stream, offset, {
    covered: data.subarray(offset + 4, offset + 10),
    what: "stream footer",
  });
  if ((u32le(data, offset + 4) + 1) * 4 !== indexSize)
    throw out.fail("xz backward size does not match the index", offset + 4);
  if (!equalBytes(data.subarray(offset + 8, offset + 10), flags))
    throw out.fail("xz footer flags differ from the header", offset + 8);
  if (data[offset + 10] !== 0x59 || data[offset + 11] !== 0x5a)
    throw out.fail("xz footer magic is missing", offset + 10);
}

/**
 * Reads and checks a stream header.
 *
 * @param input - The xz file and its output.
 * @param start - Offset of the stream.
 * @returns {Uint8Array} The two stream flag bytes.
 */
function readStreamHeader(input: Readonly<XzInput>, start: number): Uint8Array {
  const { data, out } = input;
  if (data.length - start < 24) throw out.fail("too short for an xz stream", start);
  if (!MAGIC.every((byte, i) => data[start + i] === byte))
    throw out.fail("not an xz stream", start);
  const flags = data.subarray(start + 6, start + 8);
  checkCrc(input, start + 8, { covered: flags, what: "stream header" });
  if (flags[0] !== 0 || flags[1]! > 15)
    throw new UnsupportedError("lzma", "reserved xz stream flags are set", { offset: start + 6 });
  return flags;
}

/**
 * Reads one stream: header, blocks, index and footer.
 *
 * @param input - The xz file, its output and the details collected so far.
 * @param start - Offset of the stream.
 * @returns {number} Offset after the stream.
 */
function readStream(input: Readonly<XzInput & { details: Details }>, start: number): number {
  const { data, out, details } = input;
  const flags = readStreamHeader(input, start);
  const check = flags[1]!;
  details["check"] ??=
    Object.entries(CHECK_IDS).find(([, id]) => id === check)?.[0] ?? `id ${check}`;
  const records: Array<[number, number]> = [];
  const stream = { data, out, flags, check, records };
  let offset = start + 12;
  while (offset < data.length && data[offset] !== 0) {
    const [end, unpadded, size] = readBlock(stream, offset);
    records.push([unpadded, size]);
    offset = end;
  }
  if (offset >= data.length) throw out.fail("unexpected end of data");
  const end = readIndex(stream, offset);
  readFooter(end, end - offset, stream);
  details["blocks"] = Number(details["blocks"] ?? 0) + records.length;
  return end + 12;
}

/**
 * Finds the next stream after zero padding in groups of four, or nothing.
 *
 * @param data - The input.
 * @param offset - Offset after a stream.
 * @returns {number} Offset of the padding's end.
 */
function skipPadding(data: Uint8Array, offset: number): number {
  let next = offset;
  while (next < data.length && data[next] === 0) next++;
  return (next - offset) % 4 === 0 ? next : offset;
}

/**
 * Reads every xz stream in a row with the zero padding between them.
 *
 * @param data - The input.
 * @param out - Receives the bytes.
 * @returns {Details} The check, block and stream counts, trailing bytes.
 */
export function decodeXz(data: Uint8Array, out: Output): Details {
  const details: Details = {};
  const input = { data, out, details };
  let streams = 0;
  let offset = 0;
  do {
    offset = skipPadding(data, readStream(input, offset));
    streams++;
  } while (offset < data.length && MAGIC.every((byte, i) => data[offset + i] === byte));
  if (streams > 1) details["streams"] = streams;
  if (offset < data.length) details["trailing"] = data.length - offset;
  return details;
}

/**
 * Writes an xz stream with one block, or none for empty input.
 *
 * @param input - The bytes.
 * @param encoder - The LZMA encoder over the input.
 * @param options - The block check.
 * @returns {Uint8Array} The stream.
 */
export function encodeXz(
  input: Uint8Array,
  encoder: LzmaEncoder,
  options: Readonly<{ check: XzCheck }>,
): Uint8Array {
  const id = CHECK_IDS[options.check];
  const flags = new Uint8Array([0, id]);
  const parts: Uint8Array[] = [new Uint8Array([...MAGIC, 0, id, ...le32(crcOf(flags))])];
  const records: number[] = [];
  if (input.length > 0) {
    const dictionary = lzma2DictionaryByte(encoder.dictionarySize);
    const header = new Uint8Array([2, 0, LZMA2, 1, dictionary, 0, 0, 0]);
    const chunks = encodeLzma2(input, encoder);
    const padding = new Uint8Array((4 - (chunks.length % 4)) % 4);
    const digest = blockCheck(id, input)!;
    parts.push(header, new Uint8Array(le32(crcOf(header))), chunks, padding, digest);
    records.push(header.length + 4 + chunks.length + digest.length, input.length);
  }
  const index = [0, ...vliBytes(records.length / 2), ...records.flatMap(vliBytes)];
  while (index.length % 4 !== 0) index.push(0);
  const indexBytes = new Uint8Array(index);
  const backward = new Uint8Array([...le32((indexBytes.length + 4) / 4 - 1), 0, id]);
  parts.push(
    indexBytes,
    new Uint8Array(le32(crcOf(indexBytes))),
    new Uint8Array(le32(crcOf(backward))),
    backward,
    new Uint8Array([0x59, 0x5a]),
  );
  return concat(parts);
}
