import type { ElectrobunConfig } from "electrobun";

// The Electrobun app is a thin native shell: its main process (src/bun/index.ts)
// launches the real draw-stream server as a child and shows the dashboard page in
// a WebView2 window. The heavy lifting (FFI pen injection, WebRTC, werift) stays
// in the standalone server so this bundle stays tiny and the tested path runs.
const config: ElectrobunConfig = {
  app: {
    name: "draw-stream",
    identifier: "ai.versable.draw-stream",
    version: "0.1.0",
    description: "iPad + Apple Pencil → Windows pen, control panel.",
  },
  build: {
    bun: { entrypoint: "src/bun/index.ts" },
    win: { defaultRenderer: "native", icon: "assets/icon.ico" },
    targets: "current",
  },
  runtime: { exitOnLastWindowClosed: true },
};

export default config;
