// Wire format for the WebRTC data channel. Little-endian, fixed-size records.
// The iPad client (public/client.html) packs the exact same layout by hand —
// keep the two in sync. This module is the canonical definition + the server decoder.
//
// Datagram = 1-byte kind, then a kind-specific body.
//
//   KIND_INPUT (0x01)  input sample batch
//     offset  type  field
//     0       u8    kind = 1
//     1       u8    count            (number of samples, 1..MAX_SAMPLES_PER_DATAGRAM)
//     2       f64   tBase            (client performance.now() ms when the batch was sent)
//     10      ...    count * SAMPLE_SIZE sample records
//
//   sample record (SAMPLE_SIZE = 24 bytes)
//     0       u32   seq              (monotonic, per-sample, wraps at 2^32)
//     4       f32   x                (0..1, normalized to capture area)
//     8       f32   y                (0..1)
//     12      f32   pressure         (0..1)
//     16      i8    tiltX            (-90..90 deg)
//     17      i8    tiltY            (-90..90 deg)
//     18      u8    flags            (see FLAG_*)
//     19      u8    buttons          (raw PointerEvent.buttons bitmask)
//     20      f32   tRel             (ms relative to tBase for this sample)
//
//   KIND_PING (0x02) / KIND_PONG (0x03)   latency probe
//     0       u8    kind
//     1       (pad to keep f64 aligned for readers that care; we use DataView so it is optional)
//     ...     f64   clientTime       (echoed verbatim in the PONG so the client measures RTT)

export const KIND_INPUT = 0x01;
export const KIND_PING = 0x02;
export const KIND_PONG = 0x03;

export const HEADER_SIZE = 10;
export const SAMPLE_SIZE = 24;

// Keep datagrams comfortably under the 1200-byte safe payload ceiling.
// floor((1200 - HEADER_SIZE) / SAMPLE_SIZE) = 49; cap at 48 for headroom.
export const MAX_SAMPLES_PER_DATAGRAM = 48;

// Sample flag bits.
export const FLAG_CONTACT = 1 << 0; // pen/finger is touching the surface
export const FLAG_INRANGE = 1 << 1; // pointer detected (hover or contact)
export const FLAG_DOWN = 1 << 2; // this sample is the contact-start transition
export const FLAG_UP = 1 << 3; // this sample is the lift transition
export const FLAG_PEN = 1 << 4; // pointerType === "pen" (else touch/mouse)
export const FLAG_ERASER = 1 << 5; // pen reported inverted/eraser
export const FLAG_BARREL = 1 << 6; // barrel button held

export interface InputSample {
  seq: number;
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  flags: number;
  buttons: number;
  tRel: number;
}

export type DecodedDatagram =
  | { kind: typeof KIND_INPUT; tBase: number; samples: InputSample[] }
  | { kind: typeof KIND_PING; clientTime: number }
  | { kind: typeof KIND_PONG; clientTime: number };

/** Build a PONG reply echoing the client's timestamp. Returns a Buffer for werift. */
export function encodePong(clientTime: number): Buffer {
  const buf = Buffer.allocUnsafe(1 + 8);
  buf.writeUInt8(KIND_PONG, 0);
  buf.writeDoubleLE(clientTime, 1);
  return buf;
}

/**
 * Decode an incoming datagram. `data` is whatever werift hands us (Buffer or string).
 * Returns null for malformed/oversized/unknown packets (we never throw on bad input).
 */
export function decodeDatagram(data: Buffer | string): DecodedDatagram | null {
  if (typeof data === "string") return null;
  if (data.length < 1) return null;
  // DataView over the exact slice werift owns (respect byteOffset).
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const kind = dv.getUint8(0);

  if (kind === KIND_PING) {
    if (data.byteLength < 9) return null;
    return { kind: KIND_PING, clientTime: dv.getFloat64(1, true) };
  }
  if (kind === KIND_PONG) {
    if (data.byteLength < 9) return null;
    return { kind: KIND_PONG, clientTime: dv.getFloat64(1, true) };
  }
  if (kind === KIND_INPUT) {
    if (data.byteLength < HEADER_SIZE) return null;
    const count = dv.getUint8(1);
    if (count < 1 || count > MAX_SAMPLES_PER_DATAGRAM) return null;
    const needed = HEADER_SIZE + count * SAMPLE_SIZE;
    if (data.byteLength < needed) return null;
    const tBase = dv.getFloat64(2, true);
    const samples: InputSample[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const o = HEADER_SIZE + i * SAMPLE_SIZE;
      samples[i] = {
        seq: dv.getUint32(o, true),
        x: dv.getFloat32(o + 4, true),
        y: dv.getFloat32(o + 8, true),
        pressure: dv.getFloat32(o + 12, true),
        tiltX: dv.getInt8(o + 16),
        tiltY: dv.getInt8(o + 17),
        flags: dv.getUint8(o + 18),
        buttons: dv.getUint8(o + 19),
        tRel: dv.getFloat32(o + 20, true),
      };
    }
    return { kind: KIND_INPUT, tBase, samples };
  }
  return null;
}
