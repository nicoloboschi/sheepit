/**
 * Game controller presses, read by macOS and published to the UI.
 *
 * Chromium can't see some pads on macOS (a Switch Pro over Bluetooth shows up
 * in GameController but never in `navigator.getGamepads()`), so the server
 * runs `native/gamepad.swift` and publishes each press on `__sessions__` as
 * `{ type: 'gamepad', button }`. The UI decides what a button does.
 *
 * The helper is compiled on first use with `swiftc` (Xcode command line
 * tools) into the config dir, keyed on the source's hash. No swiftc, no
 * controller — the rest of sheepit doesn't care.
 */
import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { nativeHelper } from './native.js';

const RESTART_MS = 5000;

export function startGamepad(onPress: (button: string) => void, log: (msg: string) => void): void {
  void nativeHelper('gamepad').then(bin => {
    if (!bin) return;
    const run = () => {
      const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'] });
      createInterface({ input: child.stdout }).on('line', line => { if (line) onPress(line.trim()); });
      child.on('error', e => log(`[gamepad] ${e.message}`));
      child.on('exit', () => setTimeout(run, RESTART_MS).unref());
    };
    run();
  });
}
