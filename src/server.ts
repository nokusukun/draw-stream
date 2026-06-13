// Orchestrator: HTTP (serves both web pages) + two WebSocket roles (WebRTC
// signaling for the iPad, control feed for the dashboard) + the injection
// pipeline. One process, one active pen client at a time.
import type { Server, ServerWebSocket } from "bun";
import QRCode from "qrcode";
import { createInputBackend } from "./input/backends";
import { Pipeline, DEFAULT_SETTINGS } from "./input/pipeline";
import type { PipelineSettings } from "./input/pipeline";
import { enumerateDisplays } from "./input/display";
import type { DisplayInfo } from "./input/display";
import { ensureDpiAware, isElevated, raiseTimerResolution, restoreTimerResolution } from "./win/ffi";
import { Stats } from "./stats";
import type { StatsSnapshot } from "./stats";
import { WebRtcSession } from "./net/webrtc";
import type { ConnState, SignalMessage } from "./net/webrtc";
import type { Config } from "./config";

type WsRole = "signal" | "control";
interface WsData {
  role: WsRole;
}

const now = () => Bun.nanoseconds() / 1e6; // monotonic ms

export class DrawStreamServer {
  private backend = createInputBackend();
  private stats = new Stats(now);
  private displays: DisplayInfo[];
  private pipeline: Pipeline;
  private server: Server<WsData> | null = null;

  private signalWs: ServerWebSocket<WsData> | null = null;
  private session: WebRtcSession | null = null;
  private controlClients = new Set<ServerWebSocket<WsData>>();

  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private tick = 0;
  private connState: ConnState = "new";
  private channelOpen = false;
  private lastRtt: number | null = null;
  private lastSendGap: number | null = null; // client-reported max send gap (ms)
  private lastLossAt = -1;

  private clientHtml = "";
  private dashboardHtml = "";
  private qrSvg = "";

  constructor(private readonly cfg: Config) {
    ensureDpiAware();
    this.backend.start();
    this.backend.setVirtualOriginOffset?.(!cfg.rawCoords);
    this.displays = enumerateDisplays();
    this.stats = new Stats(now);
    this.pipeline = new Pipeline(this.backend, this.displays, this.stats, now, (gap, atMs) =>
      this.onLoss(gap, atMs),
    );
    this.pipeline.setSettings({
      mode: cfg.mode,
      displayId: clampDisplayId(cfg.displayId, this.displays),
    });
    this.pipeline.setJitter(cfg.jitter);
  }

  get elevated(): boolean {
    return isElevated();
  }

  getDisplays(): DisplayInfo[] {
    return this.displays;
  }

  /** The URL the iPad opens: scheme://host:port/?token=… */
  connectUrl(): string {
    const scheme = this.cfg.https ? "https" : "http";
    const host = this.cfg.host ?? "localhost";
    return `${scheme}://${host}:${this.cfg.port}/?token=${this.cfg.token}`;
  }

  private connObject() {
    return {
      state: this.connState,
      channelOpen: this.channelOpen,
      rtt: this.lastRtt,
      sendGap: this.lastSendGap,
    };
  }

  async start(): Promise<void> {
    await this.loadPages();
    this.qrSvg = await QRCode.toString(this.connectUrl(), {
      type: "svg",
      margin: 1,
      color: { dark: "#0b0d0c", light: "#ffffff" },
    });

    const tls =
      this.cfg.https && this.cfg.certPath && this.cfg.keyPath
        ? { cert: Bun.file(this.cfg.certPath), key: Bun.file(this.cfg.keyPath) }
        : undefined;

    this.server = Bun.serve<WsData>({
      port: this.cfg.port,
      hostname: this.cfg.bind,
      tls,
      fetch: (req, server) => this.handleFetch(req, server),
      websocket: {
        open: (ws) => this.onWsOpen(ws),
        message: (ws, msg) => this.onWsMessage(ws, msg),
        close: (ws) => this.onWsClose(ws),
        maxPayloadLength: 1 << 20,
      },
    });

    this.statsTimer = setInterval(() => this.onStatsTick(), 1000);

    // Raise timer resolution so the playout drain tick actually fires every few ms
    // (default Windows granularity is ~15.6ms). Drain paces buffered samples out.
    raiseTimerResolution();
    this.drainTimer = setInterval(() => this.pipeline.drain(now()), 5);
  }

  async stop(): Promise<void> {
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.drainTimer) clearInterval(this.drainTimer);
    this.statsTimer = null;
    this.drainTimer = null;
    restoreTimerResolution();
    await this.teardownSession("server shutdown");
    this.backend.stop();
    this.server?.stop(true);
    this.server = null;
  }

  /** Best-effort synchronous teardown for process-exit handlers: release the pen
   *  and destroy the device immediately, without awaiting async session close. */
  disposeSync(): void {
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.drainTimer) clearInterval(this.drainTimer);
    this.statsTimer = null;
    this.drainTimer = null;
    restoreTimerResolution();
    try {
      this.pipeline.forceUp();
    } catch {
      /* ignore */
    }
    this.backend.stop(); // synchronous: forces UP if needed, then destroys the device
    try {
      this.server?.stop(true);
    } catch {
      /* ignore */
    }
    this.server = null;
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────

  private async loadPages(): Promise<void> {
    // Resolve public/ across run modes: `bun run src/index.ts` (cwd = project root),
    // and the bundled Electrobun app (assets copied next to the main).
    const candidates = [
      new URL("../public/", import.meta.url),
      new URL("./public/", import.meta.url),
      new URL("../../public/", import.meta.url),
      Bun.pathToFileURL(`${process.cwd()}/public/`),
    ];
    for (const dir of candidates) {
      const client = Bun.file(new URL("client.html", dir));
      if (await client.exists()) {
        this.clientHtml = await client.text();
        this.dashboardHtml = await Bun.file(new URL("dashboard.html", dir)).text();
        return;
      }
    }
    throw new Error("could not locate public/ (client.html, dashboard.html)");
  }

  private handleFetch(req: Request, server: Server<WsData>): Response | undefined {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/signal" || path === "/control") {
      const token = url.searchParams.get("token");
      if (token !== this.cfg.token) {
        return new Response("invalid token", { status: 401 });
      }
      const role: WsRole = path === "/signal" ? "signal" : "control";
      if (server.upgrade(req, { data: { role } })) return undefined;
      return new Response("upgrade failed", { status: 400 });
    }

    if (path === "/" || path === "/client.html") {
      return html(this.clientHtml);
    }
    if (path === "/dashboard" || path === "/dashboard.html") {
      return html(this.dashboardHtml);
    }
    if (path === "/qr.svg") {
      if (url.searchParams.get("token") !== this.cfg.token) {
        return new Response("invalid token", { status: 401 });
      }
      return new Response(this.qrSvg, {
        headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (path === "/health") {
      return Response.json({ ok: true, ...this.connObject() });
    }
    return new Response("not found", { status: 404 });
  }

  // ── WebSocket plumbing ────────────────────────────────────────────────────────

  private onWsOpen(ws: ServerWebSocket<WsData>): void {
    if (ws.data.role === "control") {
      this.controlClients.add(ws);
      this.sendState(ws);
      return;
    }
    // role === "signal": a new pen client. Replace any existing one.
    if (this.signalWs) {
      try {
        this.signalWs.close(1000, "replaced by new client");
      } catch {
        /* ignore */
      }
    }
    this.signalWs = ws;
    void this.beginSession(ws);
  }

  private onWsMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): void {
    let msg: any;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }
    if (ws.data.role === "control") this.handleControlMessage(msg);
    else this.handleSignalMessage(ws, msg);
  }

  private onWsClose(ws: ServerWebSocket<WsData>): void {
    if (ws.data.role === "control") {
      this.controlClients.delete(ws);
      return;
    }
    if (ws === this.signalWs) {
      void this.teardownSession("signaling socket closed");
      this.signalWs = null;
    }
  }

  // ── WebRTC session lifecycle ──────────────────────────────────────────────────

  private async beginSession(ws: ServerWebSocket<WsData>): Promise<void> {
    await this.teardownSession("new session starting");
    this.pipeline.resetSequence();

    // Tell the client about displays + current settings before the offer.
    this.sendSignal(ws, {
      t: "welcome",
      displays: this.displays,
      settings: this.settingsPayload(),
    } as any);

    const session = new WebRtcSession({
      now,
      onInput: (samples, tBase, receiptNow) => this.pipeline.onInput(samples, tBase, receiptNow),
      onState: (state) => this.setConnState(state),
      onChannelOpen: () => {
        this.channelOpen = true;
        this.broadcastConn();
        this.log("info", "data channel open — input flowing");
      },
      onChannelClose: () => {
        this.channelOpen = false;
        this.broadcastConn();
        // Never leave a contact stuck if the channel drops mid-stroke.
        this.pipeline.forceUp();
      },
      sendSignal: (m) => this.sendSignal(ws, m),
    });
    this.session = session;
    try {
      await session.createOffer();
    } catch (err) {
      this.log("error", `failed to create offer: ${String(err)}`);
    }
  }

  private async teardownSession(reason: string): Promise<void> {
    if (this.session) {
      const s = this.session;
      this.session = null;
      this.pipeline.forceUp(); // anti stuck-contact
      await s.close();
      this.channelOpen = false;
      this.lastRtt = null;
      this.lastSendGap = null;
      this.log("info", `session closed (${reason})`);
      this.broadcastConn();
    }
  }

  private handleSignalMessage(ws: ServerWebSocket<WsData>, msg: any): void {
    if (!this.session) return;
    switch (msg?.t) {
      case "answer":
        void this.session.handleAnswer(msg.sdp);
        break;
      case "ice":
        void this.session.addIce(msg.candidate, msg.sdpMid, msg.sdpMLineIndex);
        break;
      case "settings":
        this.applySettings(msg.settings ?? {});
        break;
      case "rtt":
        if (typeof msg.value === "number" && isFinite(msg.value)) {
          this.lastRtt = msg.value;
          this.broadcastConn();
        }
        break;
      case "sendgap":
        // How evenly the iPad sent over the last second. Compare to arrivalMax in
        // the --debug line: client small + server large == the network is bunching.
        if (typeof msg.value === "number" && isFinite(msg.value)) {
          this.lastSendGap = msg.value;
          this.broadcastConn();
          if (this.cfg.debug) {
            console.log(`[client] max send gap = ${msg.value.toFixed(1)}ms (server arrivalMax is in the debug line)`);
          }
        }
        break;
    }
  }

  // ── Dashboard control ─────────────────────────────────────────────────────────

  private handleControlMessage(msg: any): void {
    switch (msg?.t) {
      case "getState":
        for (const ws of this.controlClients) this.sendState(ws);
        break;
      case "setSettings":
        this.applySettings(msg.settings ?? {});
        break;
      case "refreshDisplays":
        this.displays = enumerateDisplays();
        this.pipeline.setDisplays(this.displays);
        this.backend.refreshGeometry?.();
        this.broadcastState();
        break;
      case "forceUp":
        this.pipeline.forceUp();
        this.log("info", "forced pen up (dashboard)");
        break;
      case "quit":
        void this.stop().then(() => process.exit(0));
        break;
    }
  }

  /** Full settings snapshot sent over the wire (mapping settings + jitter). */
  private settingsPayload() {
    return { ...this.pipeline.getSettings(), jitter: this.pipeline.getJitter() };
  }

  private applySettings(partial: Record<string, unknown>): void {
    const clean: Partial<PipelineSettings> = {};
    if (partial.mode === "absolute" || partial.mode === "relative") clean.mode = partial.mode;
    if (typeof partial.displayId === "number")
      clean.displayId = clampDisplayId(partial.displayId, this.displays);
    if (typeof partial.relativeSpeed === "number")
      clean.relativeSpeed = clamp(partial.relativeSpeed, 0.1, 10);
    if (partial.pressureCurve === "linear" || partial.pressureCurve === "gamma")
      clean.pressureCurve = partial.pressureCurve;
    if (typeof partial.pressureGamma === "number")
      clean.pressureGamma = clamp(partial.pressureGamma, 0.2, 5);
    this.pipeline.setSettings(clean);
    // Jitter / smoothing (separate from mapping): "auto" | "off"/0 | fixed ms.
    if (partial.jitter === "auto") this.pipeline.setJitter("auto");
    else if (partial.jitter === "off") this.pipeline.setJitter(0);
    else if (typeof partial.jitter === "number" && isFinite(partial.jitter))
      this.pipeline.setJitter(clamp(partial.jitter, 0, 300));
    // Echo the full settings to everyone so the iPad panel and dashboard stay in sync.
    const settings = this.settingsPayload();
    this.broadcastControl({ t: "settings", settings });
    if (this.signalWs) this.sendSignal(this.signalWs, { t: "settings", settings } as any);
  }

  // ── State + stats broadcasting ────────────────────────────────────────────────

  private onStatsTick(): void {
    this.tick++;
    const snap = this.stats.snapshot();
    this.broadcastControl({ t: "stats", stats: snap, bufferMs: this.pipeline.getJitterMs() });
    if (this.cfg.debug && this.tick % 2 === 0) {
      this.logDebug(snap);
    }
  }

  private logDebug(s: StatsSnapshot): void {
    console.log(
      `[debug] pkt/s=${s.packetsPerSec.toFixed(0)} ` +
        `samp/s=${s.samplesPerSec.toFixed(0)} ` +
        `inj/s=${s.injectedPerSec.toFixed(0)} ` +
        `lost/s=${s.lostPerSec.toFixed(0)} (${(s.lossRate * 100).toFixed(1)}%, ${s.gapEventsPerSec.toFixed(0)} gaps/s) ` +
        `dup/s=${s.droppedPerSec.toFixed(0)} ` +
        `injLat=${s.injectLatencyMs.toFixed(2)}ms ` +
        `arrivalMax=${s.maxArrivalGapMs.toFixed(1)}ms ` +
        `buffer=${this.pipeline.getJitterMs().toFixed(0)}ms`,
    );
  }

  /** A forward sequence gap = a visible jump. In debug, log it with the interval
   *  since the previous gap so periodic loss (e.g. ~300ms) is obvious. */
  private onLoss(gap: number, atMs: number): void {
    if (!this.cfg.debug) return;
    const since = this.lastLossAt >= 0 ? `+${(atMs - this.lastLossAt).toFixed(0)}ms since prev gap` : "first gap";
    this.lastLossAt = atMs;
    console.log(`[gap] lost ${gap} sample${gap === 1 ? "" : "s"} — ${since}`);
  }

  private setConnState(state: ConnState): void {
    this.connState = state;
    this.broadcastConn();
    if (state === "failed" || state === "closed" || state === "disconnected") {
      // Safety: release contact if the peer connection drops.
      this.pipeline.forceUp();
    }
  }

  private stateObject() {
    return {
      t: "state",
      server: {
        port: this.cfg.port,
        host: this.cfg.host,
        url: this.connectUrl(),
        token: this.cfg.token,
        elevated: this.elevated,
        backend: this.backend.name,
      },
      conn: this.connObject(),
      settings: this.settingsPayload(),
      displays: this.displays,
    };
  }

  private sendState(ws: ServerWebSocket<WsData>): void {
    safeSend(ws, JSON.stringify(this.stateObject()));
  }

  private broadcastState(): void {
    const payload = JSON.stringify(this.stateObject());
    for (const ws of this.controlClients) safeSend(ws, payload);
  }

  private broadcastConn(): void {
    this.broadcastControl({ t: "conn", conn: this.connObject() });
  }

  private broadcastControl(obj: unknown): void {
    const payload = JSON.stringify(obj);
    for (const ws of this.controlClients) safeSend(ws, payload);
  }

  private sendSignal(ws: ServerWebSocket<WsData>, msg: SignalMessage | Record<string, unknown>): void {
    safeSend(ws, JSON.stringify(msg));
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    this.broadcastControl({ t: "log", level, msg, at: Date.now() });
    if (level === "error") console.error(`[draw-stream] ${msg}`);
    else if (this.cfg.debug) console.log(`[draw-stream] ${msg}`);
  }
}

function html(body: string): Response {
  return new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function safeSend(ws: ServerWebSocket<WsData>, payload: string): void {
  try {
    ws.send(payload);
  } catch {
    /* socket closing */
  }
}

function clampDisplayId(id: number, displays: DisplayInfo[]): number {
  if (displays.some((d) => d.id === id)) return id;
  const primary = displays.find((d) => d.primary);
  return primary?.id ?? displays[0]?.id ?? 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
