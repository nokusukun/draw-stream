// Windows synthetic-pen backend: builds a POINTER_TYPE_INFO (PT_PEN) by hand and
// feeds it to InjectSyntheticPointerInput. This is what makes pressure/tilt reach
// Windows Ink apps (a SendInput mouse cannot).
//
// ── Verified struct byte layout (x64, from winuser.h) ───────────────────────────
// POINTER_TYPE_INFO is { POINTER_INPUT_TYPE type; union { POINTER_TOUCH_INFO; POINTER_PEN_INFO } }.
// The union is 8-byte aligned, so penInfo starts at offset 8 (4 bytes type + 4 pad).
// The union's largest member is POINTER_TOUCH_INFO (144 bytes), so the whole struct
// is 152 bytes — we allocate 152 and only ever write the pen arm.
//
//   off  size  field
//   0    4     POINTER_TYPE_INFO.type                      = PT_PEN (3)
//   4    4     (padding)
//   8    4     penInfo.pointerInfo.pointerType             = PT_PEN (3)
//   12   4     penInfo.pointerInfo.pointerId
//   16   4     penInfo.pointerInfo.frameId                 = 0
//   20   4     penInfo.pointerInfo.pointerFlags            (POINTER_FLAG_*)
//   24   8     penInfo.pointerInfo.sourceDevice  (HANDLE)  = 0
//   32   8     penInfo.pointerInfo.hwndTarget    (HWND)    = 0
//   40   4     penInfo.pointerInfo.ptPixelLocation.x       (LONG)
//   44   4     penInfo.pointerInfo.ptPixelLocation.y       (LONG)
//   48   8     ptHimetricLocation                          = 0
//   56   8     ptPixelLocationRaw                          = 0
//   64   8     ptHimetricLocationRaw                       = 0
//   72   4     dwTime                                      = 0 (OS timestamps)
//   76   4     historyCount                                = 0
//   80   4     InputData                                   = 0
//   84   4     dwKeyStates                                 = 0
//   88   8     PerformanceCount (UINT64)                   = 0
//   96   4     ButtonChangeType (enum)                     = 0
//   100  4     (tail padding of POINTER_INFO; sizeof = 96 from off 8 => ends at 104)
//   104  4     penInfo.penFlags                            (PEN_FLAG_*)
//   108  4     penInfo.penMask                             (PEN_MASK_*)
//   112  4     penInfo.pressure         (0..1024)
//   116  4     penInfo.rotation                            = 0
//   120  4     penInfo.tiltX            (-90..90)
//   124  4     penInfo.tiltY            (-90..90)
//   128  ..    (struct padded out to 152)
import { ptr, type Pointer } from "bun:ffi";
import { Win, getLastError } from "../../win/ffi";
import type { InputBackend, InjectResult, PenSample } from "../types";

// POINTER_INPUT_TYPE
const PT_PEN = 3;
// POINTER_FEEDBACK_MODE
const POINTER_FEEDBACK_DEFAULT = 1;

// POINTER_FLAGS
const POINTER_FLAG_INRANGE = 0x00000002;
const POINTER_FLAG_INCONTACT = 0x00000004;
const POINTER_FLAG_DOWN = 0x00010000;
const POINTER_FLAG_UPDATE = 0x00020000;
const POINTER_FLAG_UP = 0x00040000;

// PEN_FLAGS
const PEN_FLAG_BARREL = 0x00000001;
const PEN_FLAG_INVERTED = 0x00000002;
const PEN_FLAG_ERASER = 0x00000004;

// PEN_MASK — we always provide pressure + both tilt axes.
const PEN_MASK_PRESSURE = 0x00000001;
const PEN_MASK_TILT_X = 0x00000004;
const PEN_MASK_TILT_Y = 0x00000008;
const PEN_MASK_ALL = PEN_MASK_PRESSURE | PEN_MASK_TILT_X | PEN_MASK_TILT_Y;

const STRUCT_SIZE = 152;

// GetSystemMetrics indices for the virtual-desktop origin + size.
const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;

// Byte offsets into the POINTER_TYPE_INFO struct (see header block above).
const OFF = {
  type: 0,
  pointerType: 8,
  pointerId: 12,
  pointerFlags: 20,
  ptX: 40,
  ptY: 44,
  penFlags: 104,
  penMask: 108,
  pressure: 112,
  tiltX: 120,
  tiltY: 124,
} as const;

const ERROR_ACCESS_DENIED = 5;

function flagsForPhase(phase: PenSample["phase"]): number {
  switch (phase) {
    case "down":
      return POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT;
    case "update":
      return POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT;
    case "hover":
      return POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE;
    case "up":
      return POINTER_FLAG_UP | POINTER_FLAG_INRANGE;
    case "away":
      return POINTER_FLAG_UP;
  }
}

export class WindowsPenBackend implements InputBackend {
  readonly name = "windows-synthetic-pen";

  private device: Pointer | null = null;
  private readonly buf = new Uint8Array(STRUCT_SIZE);
  private readonly dv = new DataView(this.buf.buffer);
  private readonly bufPtr = ptr(this.buf);
  private warnedAccessDenied = false;

  // Last position so a forced release lands where the pen actually was.
  private lastX = 0;
  private lastY = 0;
  private lastTiltX = 0;
  private lastTiltY = 0;
  private contact = false; // are we currently in a DOWN/UPDATE contact?
  private inRange = false; // is the pen currently detected (hover or contact)?
  private everInjected = false; // gates forceUp so we never emit a stray UP at (0,0)

  // InjectSyntheticPointerInput interprets ptPixelLocation relative to the
  // VIRTUAL-DESKTOP origin, not as raw screen coordinates. On a single monitor (or
  // a primary-at-top-left layout) the origin is (0,0) and this is a no-op; it only
  // matters when monitors sit left of / above the primary (negative origin). We
  // store the origin + size and convert screen pixels → origin-relative per sample.
  private virtualX = 0;
  private virtualY = 0;
  private virtualW = 0;
  private virtualH = 0;
  private offsetOrigin = true; // disable via --raw-coords if a machine differs

  get running(): boolean {
    return this.device !== null;
  }

  /** Re-read the virtual-desktop geometry (call after a display reconfigure/rescan). */
  refreshGeometry(): void {
    this.virtualX = Win.user32.GetSystemMetrics(SM_XVIRTUALSCREEN);
    this.virtualY = Win.user32.GetSystemMetrics(SM_YVIRTUALSCREEN);
    this.virtualW = Win.user32.GetSystemMetrics(SM_CXVIRTUALSCREEN);
    this.virtualH = Win.user32.GetSystemMetrics(SM_CYVIRTUALSCREEN);
  }

  /** Toggle the virtual-origin offset (default on). `--raw-coords` turns it off. */
  setVirtualOriginOffset(on: boolean): void {
    this.offsetOrigin = on;
  }

  start(): void {
    if (this.device !== null) return;
    const dev = Win.user32.CreateSyntheticPointerDevice(
      PT_PEN,
      1,
      POINTER_FEEDBACK_DEFAULT,
    );
    if (!dev) {
      throw new Error(
        `CreateSyntheticPointerDevice failed (GetLastError=${getLastError()}). ` +
          `Synthetic pen injection needs Windows 10 1809+ / Windows 11.`,
      );
    }
    this.device = dev;
    this.refreshGeometry();
    // Constant fields written once; per-sample writes only touch the rest.
    this.dv.setUint32(OFF.type, PT_PEN, true);
    this.dv.setUint32(OFF.pointerType, PT_PEN, true);
    this.dv.setUint32(OFF.pointerId, 1, true);
    this.dv.setUint32(OFF.penMask, PEN_MASK_ALL, true);
  }

  private writeSample(s: PenSample): void {
    let penFlags = 0;
    if (s.eraser) penFlags |= PEN_FLAG_INVERTED | PEN_FLAG_ERASER;
    if (s.barrel) penFlags |= PEN_FLAG_BARREL;

    this.dv.setUint32(OFF.pointerFlags, flagsForPhase(s.phase), true);
    // Screen pixels → virtual-desktop-relative pixels (see virtualX/Y note above).
    let rx = (s.xPx | 0) - (this.offsetOrigin ? this.virtualX : 0);
    let ry = (s.yPx | 0) - (this.offsetOrigin ? this.virtualY : 0);
    if (this.offsetOrigin && this.virtualW > 0) {
      // Guard against off-desktop values wrapping to the wrong edge.
      rx = rx < 0 ? 0 : rx > this.virtualW - 1 ? this.virtualW - 1 : rx;
      ry = ry < 0 ? 0 : ry > this.virtualH - 1 ? this.virtualH - 1 : ry;
    }
    this.dv.setInt32(OFF.ptX, rx, true);
    this.dv.setInt32(OFF.ptY, ry, true);
    this.dv.setUint32(OFF.penFlags, penFlags, true);
    // Clamp pressure to the valid 0..1024 range.
    const p = s.pressure < 0 ? 0 : s.pressure > 1024 ? 1024 : s.pressure | 0;
    this.dv.setUint32(OFF.pressure, p, true);
    this.dv.setInt32(OFF.tiltX, clampTilt(s.tiltX), true);
    this.dv.setInt32(OFF.tiltY, clampTilt(s.tiltY), true);
  }

  private injectOne(s: PenSample): boolean {
    this.writeSample(s);
    const ok = Win.user32.InjectSyntheticPointerInput(this.device!, this.bufPtr, 1);
    if (ok) {
      this.everInjected = true;
      this.lastX = s.xPx | 0;
      this.lastY = s.yPx | 0;
      this.lastTiltX = clampTilt(s.tiltX);
      this.lastTiltY = clampTilt(s.tiltY);
      this.contact = s.phase === "down" || s.phase === "update";
      this.inRange = s.phase !== "away";
      return true;
    }
    return false;
  }

  inject(samples: PenSample[]): InjectResult {
    if (this.device === null) return { ok: false, injected: 0 };
    let injected = 0;
    let lastError: number | undefined;
    // A single pen = one OS call per moment in time; replay the batch in order.
    for (const s of samples) {
      // Make the pen "arrive" (hover) before a fresh press so ink stacks begin a
      // proper pressured stroke instead of a pressureless tap.
      if (s.phase === "down" && !this.inRange) {
        this.injectOne({ ...s, phase: "hover", pressure: 0 });
      }
      if (this.injectOne(s)) {
        injected++;
      } else {
        lastError = getLastError();
        if (lastError === ERROR_ACCESS_DENIED && !this.warnedAccessDenied) {
          this.warnedAccessDenied = true;
          console.warn(
            "\n[draw-stream] InjectSyntheticPointerInput was denied (ERROR_ACCESS_DENIED).\n" +
              "  The target window is running at a higher integrity level than this server.\n" +
              "  Run the server elevated (Administrator) to inject into elevated apps.\n",
          );
        }
        break; // stop the batch on first failure; next tick retries
      }
    }
    return { ok: injected === samples.length, injected, lastError };
  }

  forceUp(): InjectResult {
    if (this.device === null) return { ok: false, injected: 0 };
    if (!this.everInjected) return { ok: true, injected: 0 }; // nothing to release yet
    // Two-step clean release: lift while in range, then leave range entirely.
    const base = {
      xPx: this.lastX,
      yPx: this.lastY,
      pressure: 0,
      tiltX: this.lastTiltX,
      tiltY: this.lastTiltY,
    };
    const result = this.inject([
      { ...base, phase: "up" },
      { ...base, phase: "away" },
    ]);
    this.contact = false;
    return result;
  }

  stop(): void {
    if (this.device === null) return;
    // Never leave a contact stuck down.
    if (this.contact) {
      try {
        this.forceUp();
      } catch {
        /* best effort */
      }
    }
    try {
      Win.user32.DestroySyntheticPointerDevice(this.device);
    } finally {
      this.device = null;
    }
  }
}

function clampTilt(t: number): number {
  const v = t | 0;
  return v < -90 ? -90 : v > 90 ? 90 : v;
}
