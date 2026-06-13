// Backend-agnostic injection interface. Today only the Windows synthetic-pen
// backend implements this, but the server only ever talks to InputBackend so a
// macOS/Linux backend (or a no-op recorder) could be dropped in later.

/** Lifecycle/phase of a pen contact, already resolved by the pipeline. */
export type PenPhase =
  | "down" // contact starts this sample      -> DOWN | INRANGE | INCONTACT
  | "update" // moving while in contact        -> UPDATE | INRANGE | INCONTACT
  | "hover" // detected but not touching        -> UPDATE | INRANGE
  | "up" // lifts this sample, still in range   -> UP | INRANGE
  | "away"; // fully removed                     -> UP (INRANGE cleared)

/** A single ready-to-inject pen sample in physical screen-pixel space. */
export interface PenSample {
  xPx: number; // physical/virtual-desktop pixel X (LONG)
  yPx: number; // physical/virtual-desktop pixel Y (LONG)
  pressure: number; // 0..1024 (Windows pen pressure range)
  tiltX: number; // -90..90
  tiltY: number; // -90..90
  phase: PenPhase;
  eraser?: boolean;
  barrel?: boolean;
}

export interface InjectResult {
  ok: boolean;
  injected: number; // how many samples were accepted
  lastError?: number; // Win32 GetLastError of the first failure, if any
}

export interface InputBackend {
  readonly name: string;
  /** Create the underlying device. Throws if it cannot be created. */
  start(): void;
  /** Inject a batch of samples in order (one OS call per sample for a single pen). */
  inject(samples: PenSample[]): InjectResult;
  /** Force a clean release at the last known position (anti stuck-contact). */
  forceUp(): InjectResult;
  /** Destroy the device. Safe to call multiple times. */
  stop(): void;
  /** Re-read screen geometry after a display reconfigure (optional). */
  refreshGeometry?(): void;
  /** Toggle virtual-desktop-origin coordinate offsetting (optional). */
  setVirtualOriginOffset?(on: boolean): void;
  /** True while a device handle is alive. */
  readonly running: boolean;
}
