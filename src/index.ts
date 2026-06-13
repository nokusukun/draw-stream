// Entry point for `bun run start`: parse flags, start the server, print the QR.
import QRCode from "qrcode";
import { parseConfig, detectLanIp } from "./config";
import { DrawStreamServer } from "./server";

const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;

async function main() {
  const cfg = parseConfig(process.argv);
  const host = cfg.host ?? detectLanIp();
  cfg.host = host; // freeze the resolved LAN IP so the server can build the connect URL / QR
  const scheme = cfg.https ? "https" : "http";

  if (cfg.https && (!cfg.certPath || !cfg.keyPath)) {
    console.error(
      yellow(
        "[draw-stream] --https set but --cert/--key not provided. " +
          "HTTP works fine for WebRTC data channels on iOS Safari; continuing over HTTP.\n",
      ),
    );
    (cfg as any).https = false;
  }

  const server = new DrawStreamServer(cfg);
  await server.start();

  const url = `${cfg.https ? "https" : scheme}://${host}:${cfg.port}/?token=${cfg.token}`;
  const dashUrl = `${scheme}://${host}:${cfg.port}/dashboard?token=${cfg.token}`;
  const qr = await QRCode.toString(url, { type: "terminal", small: true });

  console.log();
  console.log(bold(cyan("  draw-stream")) + dim("  iPad + Apple Pencil → Windows pen"));
  console.log(dim("  ───────────────────────────────────────────────"));
  console.log(qr);
  console.log("  Scan with the iPad camera, or open:");
  console.log("    " + green(url));
  console.log(dim("    dashboard: " + dashUrl));
  console.log();
  console.log(dim("  displays:"));
  for (const d of server.getDisplays()) {
    const sel = d.id === cfg.displayId ? cyan(" ◄ target") : "";
    console.log(dim(`    [${d.id}] ${d.label}`) + sel);
  }
  console.log();
  console.log(
    dim("  backend: windows-synthetic-pen") +
      (server.elevated ? green("  (elevated)") : dim("  (standard integrity)")),
  );
  if (!server.elevated) {
    console.log(
      dim("  note: run elevated to inject into admin/elevated windows."),
    );
  }
  console.log(dim(`  mode: ${cfg.mode}   port: ${cfg.port}   ${cfg.debug ? "debug: on" : ""}`));
  console.log(dim("  Ctrl+C to quit."));
  console.log();

  const shutdown = async (sig: string) => {
    console.log(dim(`\n[draw-stream] ${sig} — releasing pen + shutting down…`));
    await server.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[draw-stream] fatal:", err);
  process.exit(1);
});
