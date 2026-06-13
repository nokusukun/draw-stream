// Lightweight rolling counters for --debug output and the dashboard feed.
// Everything is plain integer accumulation; rates are computed on demand.

export interface StatsSnapshot {
  packetsPerSec: number; // input datagrams received / sec
  samplesPerSec: number; // input samples received / sec
  injectedPerSec: number; // samples successfully injected / sec
  droppedPerSec: number; // samples discarded as out-of-order / sec
  dropRate: number; // dropped / (received) over the window, 0..1
  lostPerSec: number; // samples that never arrived (seq gaps) / sec — these cause jumps
  lossRate: number; // lost / (received + lost) over the window, 0..1
  gapEventsPerSec: number; // number of distinct gap events / sec (a "jump" each)
  injectLatencyMs: number; // avg ms from packet receipt to injection over the window
  injectMaxMs: number; // worst-case ms in the window
  maxArrivalGapMs: number; // largest stall between consecutive datagrams in the window
  totalPackets: number;
  totalSamples: number;
  totalInjected: number;
  totalDropped: number;
  totalLost: number;
}

export class Stats {
  // Lifetime totals.
  private totalPackets = 0;
  private totalSamples = 0;
  private totalInjected = 0;
  private totalDropped = 0;
  private totalLost = 0;

  // Window accumulators (reset each snapshot).
  private wPackets = 0;
  private wSamples = 0;
  private wInjected = 0;
  private wDropped = 0;
  private wLost = 0;
  private wGapEvents = 0;
  private wLatencySum = 0;
  private wLatencyCount = 0;
  private wLatencyMax = 0;
  private wArrivalMax = 0;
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

  /** Samples inferred lost from a forward sequence gap (one visible "jump"). */
  lost(n: number): void {
    this.totalLost += n;
    this.wLost += n;
    this.wGapEvents++;
  }

  /** Record the inter-arrival gap between two consecutive datagrams. */
  arrival(gapMs: number): void {
    if (gapMs > this.wArrivalMax) this.wArrivalMax = gapMs;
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
      lostPerSec: this.wLost / dtSec,
      lossRate: this.wSamples + this.wLost > 0 ? this.wLost / (this.wSamples + this.wLost) : 0,
      gapEventsPerSec: this.wGapEvents / dtSec,
      injectLatencyMs: this.wLatencyCount > 0 ? this.wLatencySum / this.wLatencyCount : 0,
      injectMaxMs: this.wLatencyMax,
      maxArrivalGapMs: this.wArrivalMax,
      totalPackets: this.totalPackets,
      totalSamples: this.totalSamples,
      totalInjected: this.totalInjected,
      totalDropped: this.totalDropped,
      totalLost: this.totalLost,
    };
    this.wPackets = 0;
    this.wSamples = 0;
    this.wInjected = 0;
    this.wDropped = 0;
    this.wLost = 0;
    this.wGapEvents = 0;
    this.wLatencySum = 0;
    this.wLatencyCount = 0;
    this.wLatencyMax = 0;
    this.wArrivalMax = 0;
    this.windowStart = t;
    return snap;
  }
}
