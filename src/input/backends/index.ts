// Backend selection. Only Windows is implemented; the indirection keeps the
// server decoupled from the concrete injector.
import type { InputBackend } from "../types";
import { WindowsPenBackend } from "./windowsPen";

export function createInputBackend(): InputBackend {
  if (process.platform === "win32") {
    return new WindowsPenBackend();
  }
  throw new Error(
    `No pen-injection backend for platform "${process.platform}". Only win32 is supported.`,
  );
}
