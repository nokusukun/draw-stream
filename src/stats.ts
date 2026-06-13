// Lightweight rolling counters for --debug output and the dashboard feed.
// Everything is plain integer accumulation; rates are computed on demand.

export interface StatsSnapshot {
  packetsPerSec: number; // input datagrams received / sec
  samplesPerSec: number; // input samples received / sec
  injectedPerSec: number; // samples successfully injected / sec
  droppedPerSec: number; // samples discarded as out-of-order / sec
  dropRate: number; // dropped / (received) over the window, 0..1
  injectLatencyMs: number; // avg ms from packet receipt to injection over the window
  injectMaxMs: number; // worst-case ms in the window
  totalPackets: number;
  totalSamples: number;
  totalInjected: number;
  totalDropped: number;
}

export class Stats {
  // Lifetime totals.
  private totalPackets = 0;
  private totalSamples = 0;
  private totalInjected = 0;
  private totalDropped = 0;

  // Window accumulators (reset each snapshot).
  private wPackets = 0;
  private wSamples = 0;
  private wInjected = 0;
  private wDropped = 0;
  private wLatencySum = 0;
  private wLatencyCount = 0;
  private wLatencyMax = 0;
  private windowStart: number;

  constructor(private readonly now: () => number) {
    this.windowStart = now();
  }

  packet(sampleCount: number): void {
    this.totalPackets++;
    this.wPackets++;
    this.totalSamples += sampleCount;
    this.wSamples += sampleCount;
  }

  dropped(n = 1): void {
    this.totalDropped += n;
    this.wDropped += n;
  }

  injected(n: number, latencyMs: number): void {
    this.totalInjected += n;
    this.wInjected += n;
    if (latencyMs >= 0) {
      this.wLatencySum += latencyMs;
      this.wLatencyCount++;
      if (latencyMs > this.wLatencyMax) this.wLatencyMax = latencyMs;
    }
  }

  /** Snapshot the window, then reset the window accumulators. */
  snapshot(): StatsSnapshot {
    const t = this.now();
    const dtSec = Math.max((t - this.windowStart) / 1000, 1e-6);
    const received = this.wSamples + this.wDropped;
    const snap: StatsSnapshot = {
      packetsPerSec: this.wPackets / dtSec,
      samplesPerSec: this.wSamples / dtSec,
      injectedPerSec: this.wInjected / dtSec,
      droppedPerSec: this.wDropped / dtSec,
      dropRate: received > 0 ? this.wDropped / received : 0,
      injectLatencyMs: this.wLatencyCount > 0 ? this.wLatencySum / this.wLatencyCount : 0,
      injectMaxMs: this.wLatencyMax,
      totalPackets: this.totalPackets,
      totalSamples: this.totalSamples,
      totalInjected: this.totalInjected,
      totalDropped: this.totalDropped,
    };
    this.wPackets = 0;
    this.wSamples = 0;
    this.wInjected = 0;
    this.wDropped = 0;
    this.wLatencySum = 0;
    this.wLatencyCount = 0;
    this.wLatencyMax = 0;
    this.windowStart = t;
    return snap;
  }
}
