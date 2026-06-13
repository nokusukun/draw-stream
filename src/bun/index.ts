// Electrobun main process — the optional native control panel.
//
// It does NOT inject anything itself. It spawns the standalone draw-stream server
// (src/index.ts, the exact path `bun run start` uses), waits for it to listen, then
// opens a native window pointed at that server's /dashboard page. Closing the
// window (or the child dying) tears everything down, releasing the pen cleanly.
import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BrowserWindow, Utils } from "electrobun/bun";

// Walk up from cwd and from this file to find the project root (has src + public).
function findProjectRoot(): string {
  const starts = [process.cwd(), dirname(fileURLToPath(import.meta.url))];
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 10; i++) {
      if (existsSync(join(dir, "src", "index.ts")) && existsSync(join(dir, "public", "client.html"))) {
        return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return process.cwd();
}

function randomToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

const root = findProjectRoot();
const PORT = Number(process.env.DS_PORT ?? 8787);
const TOKEN = process.env.DS_TOKEN ?? randomToken();
const HOST = process.env.DS_HOST; // optional LAN-IP override
const entry = join(root, "src", "index.ts");

const args = [process.execPath, "run", entry, "--port", String(PORT), "--token", TOKEN];
if (HOST) args.push("--host", HOST);

const child = Bun.spawn(args, {
  cwd: root,
  stdout: "inherit", // child still prints the QR + banner to the terminal
  stderr: "inherit",
  env: { ...process.env },
});

let quitting = false;
function shutdown(): void {
  if (quitting) return;
  quitting = true;
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  try {
    Utils.quit();
  } catch {
    /* ignore */
  }
  process.exit(0);
}

process.on("exit", () => {
  try {
    child.kill();
  } catch {
    /* ignore */
  }
});
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
child.exited.then(() => shutdown()); // child server died → close the shell

async function waitHealthy(timeoutMs = 10000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await Bun.sleep(150);
  }
  return false;
}

const ok = await waitHealthy();
if (!ok) {
  console.error("[draw-stream/ui] server did not become healthy on port " + PORT);
}

const win = new BrowserWindow({
  title: "draw-stream · control",
  url: `http://127.0.0.1:${PORT}/dashboard?token=${TOKEN}`,
  frame: { x: 96, y: 96, width: 560, height: 824 },
  titleBarStyle: "default",
});

win.on("close", () => shutdown());
