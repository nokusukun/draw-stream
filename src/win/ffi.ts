// Single place that opens the Win32 DLLs we need via bun:ffi.
// Loaded once per process; user32/kernel32/shell32 are already mapped into every
// process so dlopen here is just resolving export addresses.
import { dlopen, FFIType, suffix } from "bun:ffi";

// We only ever target Windows. Guard so importing this on another OS fails loudly
// instead of with a confusing dlopen error.
if (process.platform !== "win32") {
  throw new Error(
    `draw-stream's Windows pen backend requires win32; running on ${process.platform}.`,
  );
}

const { symbols: user32 } = dlopen(`user32.${suffix}`, {
  // Synthetic pointer injection (Windows 10 1809+).
  CreateSyntheticPointerDevice: {
    // (POINTER_INPUT_TYPE type, ULONG maxCount, POINTER_FEEDBACK_MODE mode) -> HSYNTHETICPOINTERDEVICE
    args: [FFIType.u32, FFIType.u32, FFIType.u32],
    returns: FFIType.ptr,
  },
  InjectSyntheticPointerInput: {
    // (HSYNTHETICPOINTERDEVICE device, const POINTER_TYPE_INFO* info, UINT32 count) -> BOOL
    args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
    returns: FFIType.i32,
  },
  DestroySyntheticPointerDevice: {
    // (HSYNTHETICPOINTERDEVICE device) -> void
    args: [FFIType.ptr],
    returns: FFIType.void,
  },
  // Virtual-desktop + per-monitor geometry.
  GetSystemMetrics: { args: [FFIType.i32], returns: FFIType.i32 },
  EnumDisplayMonitors: {
    // (HDC, LPCRECT clip, MONITORENUMPROC, LPARAM) -> BOOL
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  // DPI awareness so our pixel math lines up with physical screen pixels.
  SetProcessDpiAwarenessContext: { args: [FFIType.i64], returns: FFIType.i32 },
  SetProcessDPIAware: { args: [], returns: FFIType.i32 },
});

const { symbols: kernel32 } = dlopen(`kernel32.${suffix}`, {
  GetLastError: { args: [], returns: FFIType.u32 },
});

let shell32: { IsUserAnAdmin: () => number } | null = null;
try {
  shell32 = dlopen(`shell32.${suffix}`, {
    IsUserAnAdmin: { args: [], returns: FFIType.i32 },
  }).symbols;
} catch {
  shell32 = null; // non-fatal; only used for an informational elevation hint
}

// winmm.timeBeginPeriod raises the system timer resolution so setInterval can
// fire at a few ms (default Windows granularity is ~15.6ms). Used by the playout
// drain tick. Best-effort.
let winmm: { timeBeginPeriod: (ms: number) => number; timeEndPeriod: (ms: number) => number } | null = null;
try {
  winmm = dlopen(`winmm.${suffix}`, {
    timeBeginPeriod: { args: [FFIType.u32], returns: FFIType.u32 },
    timeEndPeriod: { args: [FFIType.u32], returns: FFIType.u32 },
  }).symbols;
} catch {
  winmm = null;
}
let timerRaised = false;

export const Win = { user32, kernel32, shell32 };

export function raiseTimerResolution(): void {
  try {
    if (winmm && !timerRaised) {
      winmm.timeBeginPeriod(1);
      timerRaised = true;
    }
  } catch {
    /* ignore */
  }
}

export function restoreTimerResolution(): void {
  try {
    if (winmm && timerRaised) {
      winmm.timeEndPeriod(1);
      timerRaised = false;
    }
  } catch {
    /* ignore */
  }
}

export function getLastError(): number {
  return kernel32.GetLastError();
}

/** True if the process is running with an elevated (admin) token. */
export function isElevated(): boolean {
  try {
    return !!shell32 && shell32.IsUserAnAdmin() !== 0;
  } catch {
    return false;
  }
}

// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 is the pseudo-handle (DPI_AWARENESS_CONTEXT)(-4).
const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4n;

/**
 * Make the process DPI aware so GetSystemMetrics/monitor rects and the pixel
 * coordinates we inject are all in real physical pixels. Best-effort: prefers
 * per-monitor-v2 (Win10 1703+), falls back to legacy system-DPI awareness.
 */
export function ensureDpiAware(): void {
  try {
    if (user32.SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) !== 0) {
      return;
    }
  } catch {
    /* symbol missing on very old Windows; fall through */
  }
  try {
    user32.SetProcessDPIAware();
  } catch {
    /* ignore */
  }
}
