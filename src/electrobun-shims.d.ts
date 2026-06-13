// Electrobun ships its bun API as .ts source (not .d.ts), so importing it pulls in
// its optional 3D deps which lack bundled types. We never touch them; shim to any.
declare module "three";
declare module "@babylonjs/core";
