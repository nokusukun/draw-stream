// CLI flag parsing + LAN IP autodetection + session token. Zero deps; argv only.
import { networkInterfaces } from "node:os";
import type { MappingMode, JitterSetting } from "./input/pipeline";

export interface Config {
  port: number;
  bind: string; // interface Bun.serve binds to
  host: string | null; // LAN IP advertised in the QR URL (null => autodetect)
  displayId: number;
  mode: MappingMode;
  debug: boolean;
  token: string;
  https: boolean;
  certPath: string | null;
  keyPath: string | null;
  rawCoords: boolean;
  jitter: JitterSetting; // playout smoothing: "auto", 0/off, or fixed ms
}

function parseJitter(raw: string | undefined): JitterSetting {
  if (raw === undefined) return 0; // smoothing off by default (lowest latency)
  if (raw === "auto") return "auto";
  if (raw === "off") return 0;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const DEFAULTS = {
  port: 8787,
  bind: "0.0.0.0",
  displayId: 0,
  mode: "absolute" as MappingMode,
};

export function parseConfig(argv: string[]): Config {
  const args = argv.slice(2);
  const get = (name: string): string | undefined => {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === `--${name}`) return args[i + 1];
      if (a.startsWith(`--${name}=`)) return a.slice(name.length + 3);
    }
    return undefined;
  };
  const has = (name: string): boolean =>
    args.includes(`--${name}`) || args.some((a) => a.startsWith(`--${name}=`));

  const portRaw = get("port");
  const modeRaw = get("mode");
  const mode: MappingMode = modeRaw === "relative" ? "relative" : "absolute";

  return {
    port: portRaw ? parseInt(portRaw, 10) : DEFAULTS.port,
    bind: get("bind") ?? DEFAULTS.bind,
    host: get("host") ?? null,
    displayId: get("display") ? parseInt(get("display")!, 10) : DEFAULTS.displayId,
    mode,
    debug: has("debug"),
    token: get("token") ?? randomToken(),
    https: has("https"),
    certPath: get("cert") ?? null,
    keyPath: get("key") ?? null,
    rawCoords: has("raw-coords"),
    jitter: parseJitter(get("jitter")),
  };
}

/** A fully-defaulted config with a fresh token and resolved LAN host. Used by the
 *  Electrobun shell, which has no CLI argv of its own (env-var overrides only). */
export function defaultConfig(overrides: Partial<Config> = {}): Config {
  const base: Config = {
    port: DEFAULTS.port,
    bind: DEFAULTS.bind,
    host: detectLanIp(),
    displayId: DEFAULTS.displayId,
    mode: DEFAULTS.mode,
    debug: false,
    token: randomToken(),
    https: false,
    certPath: null,
    keyPath: null,
    rawCoords: false,
    jitter: 0,
  };
  return { ...base, ...overrides };
}

function randomToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Best-effort LAN IPv4 detection. Prefers private ranges on physical-looking
 * adapters and de-prioritizes virtual ones (Hyper-V, WSL, VPN, VirtualBox, etc.).
 */
export function detectLanIp(): string {
  const ifaces = networkInterfaces();
  const candidates: { addr: string; score: number }[] = [];

  const VIRTUAL = /(virtual|vmware|vethernet|hyper-v|wsl|loopback|vbox|tailscale|zerotier|docker|tap|tun)/i;

  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    for (const a of addrs) {
      const fam = a.family as string | number;
      const isV4 = fam === "IPv4" || fam === 4;
      if (!isV4 || a.internal) continue;
      let score = 0;
      if (a.address.startsWith("192.168.")) score += 30;
      else if (/^10\./.test(a.address)) score += 20;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 15;
      else score += 5; // public/other
      if (VIRTUAL.test(name)) score -= 25;
      candidates.push({ addr: a.address, score });
    }
  }

  candidates.sort((x, y) => y.score - x.score);
  return candidates[0]?.addr ?? "127.0.0.1";
}
