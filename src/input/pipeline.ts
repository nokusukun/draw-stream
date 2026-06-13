// Turns decoded wire samples into injected pen samples:
//   • drops out-of-order packets (keep newest seq)
//   • maps normalized 0..1 -> screen pixels (absolute) or applies deltas (relative)
//   • shapes pressure (linear / gamma) into the 0..1024 range
//   • resolves the pen phase (down/update/hover/up/away)
//   • injects immediately + in order (lowest latency; never blocks for long since
//     each FFI call is microseconds and batches are capped at 48 samples)
import type { InputSample } from "../protocol/binary";
import { FLAG_BARREL, FLAG_CONTACT, FLAG_DOWN, FLAG_ERASER, FLAG_INRANGE, FLAG_UP } from "../protocol/binary";
import type { InputBackend, PenPhase, PenSample } from "./types";
import type { DisplayInfo } from "./display";
import type { Stats } from "../stats";

export type MappingMode = "absolute" | "relative";
export type PressureCurve = "linear" | "gamma";
// Playout/jitter buffer depth: a fixed ms delay, 0/off for immediate injection,
// or "auto" to size the buffer to the link's observed jitter.
export type JitterSetting = number | "auto";

export interface PipelineSettings {
  mode: MappingMode;
  displayId: number;
  relativeSpeed: number; // multiplier for relative-mode deltas (1 ≈ 1:1 over the display)
  pressureCurve: PressureCurve;
  pressureGamma: number; // exponent when pressureCurve === "gamma"
}

export const DEFAULT_SETTINGS: PipelineSettings = {
  mode: "absolute",
  displayId: 0,
  relativeSpeed: 1.5,
  pressureCurve: "linear",
  pressureGamma: 1.8,
};

export class Pipeline {
  private settings: PipelineSettings = { ...DEFAULT_SETTINGS };
  private displays: DisplayInfo[];

  private lastSeq = -1; // highest accepted seq; everything <= is stale
  private prevNX = 0; // previous normalized x (relative mode)
  private prevNY = 0;
  private havePrev = false;
  private curX: number; // current cursor pixel position (relative mode)
  private curY: number;

  private lastArrival = -1; // ms of the previous datagram (for stall detection)

  // ── Playout (jitter) buffer ───────────────────────────────────────────────
  private jitter: JitterSetting = "auto";
  private queue: { s: PenSample; clientT: number; recv: number }[] = [];
  private clockOffset = 0; // serverTime ≈ clientT + clockOffset
  private needBaseline = true; // re-anchor the playout clock after any drain-to-empty
  private rollingGap = 0; // decaying max inter-arrival gap (ms), for auto sizing
  private curTargetMs = 0; // last computed buffer depth (for stats/UI)

  constructor(
    private readonly backend: InputBackend,
    displays: DisplayInfo[],
    private readonly stats: Stats,
    private readonly now: () => number,
    /** Fired on a forward sequence gap (a visible jump): gap size + arrival time. */
    private readonly onLoss?: (gap: number, atMs: number) => void,
  ) {
    this.displays = displays;
    const d = this.activeDisplay();
    this.curX = d.x + d.width / 2;
    this.curY = d.y + d.height / 2;
  }

  getSettings(): PipelineSettings {
    return { ...this.settings };
  }

  setSettings(partial: Partial<PipelineSettings>): PipelineSettings {
    this.settings = { ...this.settings, ...partial };
    if (partial.mode === "relative" || partial.displayId !== undefined) {
      // Re-seat the relative cursor inside the (possibly new) display.
      const d = this.activeDisplay();
      this.curX = clamp(this.curX, d.x, d.x + d.width);
      this.curY = clamp(this.curY, d.y, d.y + d.height);
    }
    return this.getSettings();
  }

  setDisplays(displays: DisplayInfo[]): void {
    this.displays = displays;
  }

  getDisplays(): DisplayInfo[] {
    return this.displays;
  }

  private activeDisplay(): DisplayInfo {
    return (
      this.displays.find((d) => d.id === this.settings.displayId) ??
      this.displays.find((d) => d.primary) ??
      this.displays[0]
    );
  }

  /** Reset the dropped-packet sequence gate (call on a fresh connection). */
  resetSequence(): void {
    this.lastSeq = -1;
    this.havePrev = false;
    this.lastArrival = -1;
    this.queue.length = 0;
    this.needBaseline = true;
    this.clockOffset = 0;
    this.rollingGap = 0;
  }

  setJitter(j: JitterSetting): void {
    this.jitter = j;
    this.queue.length = 0;
    this.needBaseline = true;
  }

  /** The configured jitter setting ("auto" | 0=off | fixed ms), for UI sync. */
  getJitter(): JitterSetting {
    return this.jitter;
  }

  /** Current buffer depth in ms (0 when smoothing is off). For stats/UI. */
  getJitterMs(): number {
    return this.jitterActive() ? this.curTargetMs || this.currentTargetMs() : 0;
  }

  private jitterActive(): boolean {
    return this.jitter === "auto" || (typeof this.jitter === "number" && this.jitter > 0);
  }

  private currentTargetMs(): number {
    if (this.jitter === "auto") {
      const t = this.rollingGap * 1.2 + 4; // cover the worst recent gap + margin
      return t < 6 ? 6 : t > 140 ? 140 : t;
    }
    return this.jitter as number;
  }

  /**
   * Process one decoded input datagram and inject. `receiptNow` is the server
   * monotonic time when the datagram arrived (for processing-latency stats).
   */
  onInput(samples: InputSample[], tBase: number, receiptNow: number): void {
    this.stats.packet(samples.length);
    // Stall detection + auto-buffer sizing: how long since the previous datagram?
    if (this.lastArrival >= 0) {
      const gap = receiptNow - this.lastArrival;
      this.stats.arrival(gap);
      this.rollingGap = Math.max(gap, this.rollingGap * 0.997); // ~2s decaying max
    }
    this.lastArrival = receiptNow;

    const buffered = this.jitterActive();
    const out: PenSample[] = [];
    for (const s of samples) {
      // Drop anything not strictly newer than what we've already accepted.
      if (s.seq <= this.lastSeq) {
        this.stats.dropped(1);
        continue;
      }
      // A forward jump means the in-between samples never arrived (real loss) —
      // this is what makes the pen visibly skip. Out-of-order arrivals that fill
      // the gap later are then counted as drops above (slight over-count, but the
      // gap is exactly the visible-jump signal we want).
      if (this.lastSeq >= 0 && s.seq > this.lastSeq + 1) {
        const gap = s.seq - this.lastSeq - 1;
        this.stats.lost(gap);
        this.onLoss?.(gap, receiptNow);
      }
      this.lastSeq = s.seq;
      const pen = this.toPenSample(s);
      if (buffered) {
        // tRel was written client-side as (sampleTime - tBase), so clientT is the
        // sample's true timestamp on the client clock — used to re-pace playout.
        this.queue.push({ s: pen, clientT: tBase + s.tRel, recv: receiptNow });
      } else {
        out.push(pen);
      }
    }
    if (out.length) {
      const result = this.backend.inject(out);
      this.stats.injected(result.injected, this.now() - receiptNow);
    }
  }

  /**
   * Release buffered samples paced to the client's original cadence, delayed by
   * the (adaptive) buffer depth. Called on a high-frequency tick. This turns a
   * bursty ~100ms arrival pattern (iOS Wi-Fi power-save) into a smooth stroke
   * instead of a periodic lurch. No-op when smoothing is off.
   */
  drain(now: number): void {
    if (!this.jitterActive()) return;
    if (this.queue.length === 0) {
      this.needBaseline = true;
      return;
    }
    const target = (this.curTargetMs = this.currentTargetMs());
    if (this.needBaseline) {
      // Anchor on the oldest queued sample: it plays out `target` ms from now, and
      // newer samples follow at their captured cadence. This self-tunes the playout
      // delay to whatever backlog the link's bursts create (so it stays paced, never
      // re-dumping). Re-baselining on every drain-to-empty bounds clock drift.
      this.clockOffset = now + target - this.queue[0].clientT;
      this.needBaseline = false;
    }
    let out: PenSample[] | null = null;
    let oldestRecv = 0;
    while (this.queue.length && this.queue[0].clientT + this.clockOffset <= now) {
      const e = this.queue.shift()!;
      if (out === null) {
        out = [];
        oldestRecv = e.recv;
      }
      out.push(e.s);
    }
    if (out) {
      const result = this.backend.inject(out);
      this.stats.injected(result.injected, now - oldestRecv);
    }
    // Re-anchor after any pause so client/server clock drift can't accumulate.
    if (this.queue.length === 0) this.needBaseline = true;
  }

  private toPenSample(s: InputSample): PenSample {
    const phase = resolvePhase(s.flags);
    const d = this.activeDisplay();

    let xPx: number;
    let yPx: number;

    if (this.settings.mode === "absolute") {
      const nx = clamp(s.x, 0, 1);
      const ny = clamp(s.y, 0, 1);
      xPx = Math.round(d.x + nx * d.width);
      yPx = Math.round(d.y + ny * d.height);
    } else {
      // Relative: accumulate deltas of the normalized position.
      if (phase === "down" || !this.havePrev) {
        // Anchor without jumping on a fresh contact.
        this.prevNX = s.x;
        this.prevNY = s.y;
        this.havePrev = true;
      }
      const dnx = s.x - this.prevNX;
      const dny = s.y - this.prevNY;
      this.prevNX = s.x;
      this.prevNY = s.y;
      this.curX += dnx * d.width * this.settings.relativeSpeed;
      this.curY += dny * d.height * this.settings.relativeSpeed;
      this.curX = clamp(this.curX, d.x, d.x + d.width);
      this.curY = clamp(this.curY, d.y, d.y + d.height);
      xPx = Math.round(this.curX);
      yPx = Math.round(this.curY);
    }

    return {
      xPx,
      yPx,
      pressure: this.shapePressure(s.pressure, phase),
      tiltX: s.tiltX,
      tiltY: s.tiltY,
      phase,
      eraser: (s.flags & FLAG_ERASER) !== 0,
      barrel: (s.flags & FLAG_BARREL) !== 0,
    };
  }

  private shapePressure(p01: number, phase: PenPhase): number {
    if (phase === "hover" || phase === "away" || phase === "up") return 0;
    let p = clamp(p01, 0, 1);
    if (this.settings.pressureCurve === "gamma") {
      p = Math.pow(p, this.settings.pressureGamma);
    }
    return Math.round(p * 1024);
  }

  forceUp(): void {
    this.queue.length = 0; // never replay stale buffered motion after a release
    this.needBaseline = true;
    this.backend.forceUp();
  }
}

function resolvePhase(flags: number): PenPhase {
  if (flags & FLAG_DOWN) return "down";
  if (flags & FLAG_UP) return flags & FLAG_INRANGE ? "up" : "away";
  if (flags & FLAG_CONTACT) return "update";
  if (flags & FLAG_INRANGE) return "hover";
  return "away";
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
