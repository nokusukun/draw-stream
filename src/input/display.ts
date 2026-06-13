// Virtual-desktop + per-monitor geometry via Win32. Used to map normalized iPad
// coordinates onto a chosen physical display, and to populate the dashboard's
// "target display" picker. All rects are in physical pixels (we are DPI aware).
import { JSCallback, FFIType, toArrayBuffer, type Pointer } from "bun:ffi";
import { Win, ensureDpiAware } from "../win/ffi";

// GetSystemMetrics indices.
const SM_XVIRTUALSCREEN = 76;
const SM_YVIRTUALSCREEN = 77;
const SM_CXVIRTUALSCREEN = 78;
const SM_CYVIRTUALSCREEN = 79;

export interface DisplayInfo {
  id: number; // 0-based index, stable within one enumeration
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  label: string;
}

export interface VirtualScreen {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function getVirtualScreen(): VirtualScreen {
  return {
    x: Win.user32.GetSystemMetrics(SM_XVIRTUALSCREEN),
    y: Win.user32.GetSystemMetrics(SM_YVIRTUALSCREEN),
    width: Win.user32.GetSystemMetrics(SM_CXVIRTUALSCREEN),
    height: Win.user32.GetSystemMetrics(SM_CYVIRTUALSCREEN),
  };
}

/**
 * Enumerate physical monitors. Falls back to a single virtual-screen display if
 * EnumDisplayMonitors yields nothing. The primary monitor has its top-left at the
 * virtual-desktop origin (0,0).
 */
export function enumerateDisplays(): DisplayInfo[] {
  ensureDpiAware();
  const rects: { left: number; top: number; right: number; bottom: number }[] = [];

  // MONITORENUMPROC: BOOL (HMONITOR, HDC, LPRECT lprcMonitor, LPARAM)
  const cb = new JSCallback(
    (_hmon: Pointer, _hdc: Pointer, lprc: Pointer, _data: Pointer) => {
      try {
        const ab = toArrayBuffer(lprc, 0, 16);
        const dv = new DataView(ab);
        rects.push({
          left: dv.getInt32(0, true),
          top: dv.getInt32(4, true),
          right: dv.getInt32(8, true),
          bottom: dv.getInt32(12, true),
        });
      } catch {
        /* ignore a bad rect; keep enumerating */
      }
      return 1; // TRUE: continue enumeration
    },
    {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  );

  try {
    Win.user32.EnumDisplayMonitors(null, null, cb.ptr, null);
  } finally {
    cb.close();
  }

  if (rects.length === 0) {
    const v = getVirtualScreen();
    return [
      {
        id: 0,
        x: v.x,
        y: v.y,
        width: v.width,
        height: v.height,
        primary: true,
        label: "Virtual desktop",
      },
    ];
  }

  return rects.map((r, i) => {
    const primary = r.left === 0 && r.top === 0;
    return {
      id: i,
      x: r.left,
      y: r.top,
      width: r.right - r.left,
      height: r.bottom - r.top,
      primary,
      label: `Display ${i + 1} (${[primary ? "primary" : null, `${r.right - r.left}×${r.bottom - r.top}`].filter(Boolean).join(", ")})`,
    };
  });
}
