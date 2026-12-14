/**
 * ADB utilities for Quest device communication
 */
import type { ExecOptions, ExecResult } from './exec.js';
/** Set the global ADB device target (IP:port or serial). */
export declare function setAdbDevice(device: string | undefined): void;
/** Get the global ADB device target. */
export declare function getAdbDevice(): string | undefined;
/** Build ADB args with -s <device> prefix when a target device is set. */
export declare function adbArgs(...args: string[]): string[];
/**
 * Runs `adb <args>` and hands back the full result (exit code included).
 * The single seam for every adb call that needs more than stdout: the
 * install (which streams progress through `opts.onStderr`), the pidof
 * liveness probe, and the panel-composited probes. Tests inject a fake so
 * nothing reaches the real binary.
 */
export type AdbExecRunner = (args: string[], opts?: ExecOptions) => Promise<ExecResult>;
/** The default AdbExecRunner: the real `adb` binary, device flag applied. */
export declare const realAdbExec: AdbExecRunner;
/**
 * Pick the CDP socket for `packageName` out of `/proc/net/unix` text. Pure.
 *
 * `chrome_devtools_remote_<pid>` is ours whenever it is bound. The *bare*
 * `chrome_devtools_remote` is not a generic fallback -- it is a real socket
 * owned by whichever app bound it, which on Quest is the VR shell's browser.
 * Handing it back for any other package forwards the port at somebody else's
 * devtools: `cdp-cli tabs` answers, the tabs are not ours, and nothing in the
 * output says so. That has been mistaken for a live Chromium three times.
 *
 * Returns null when the requested package has no socket -- the caller's cue to
 * say so, not to substitute.
 */
export declare function pickCdpSocket(packageName: string, pid: number | null, procNetUnix: string): string | null;
/**
 * Check if ADB is available on PATH
 */
export declare function checkADBPath(): string;
/** Returns true if `target` is a TCP-style adb target. */
export declare function isTcpTarget(target: string): boolean;
/**
 * Check if ADB devices are connected (with auto-recovery for server issues)
 */
export declare function checkADBDevices(retryCount?: number): Promise<boolean>;
/**
 * Check if a port is already listening on localhost
 */
export declare function isPortListening(port: number): Promise<boolean>;
/** Find the first free port at or above `preferred`, using `isFree` to test
 * each candidate. Pure control flow; `isFree` is injected for testing. */
export declare function firstFreePort(preferred: number, isFree: (port: number) => Promise<boolean>): Promise<number>;
/** Every devtools forward in `adb forward --list` output. adb ignores `-s`
 * for `--list` and prints every device's forwards as
 * `<serial> tcp:<port> localabstract:<socket>`, so the serial is matched by
 * the caller rather than on the command line. The list is *unordered* — adb
 * prints it in whatever order its internal map yields — so no caller may take
 * "the first match" and call it deterministic. */
export declare function devtoolsForwards(forwardList: string): Array<{
    serial: string;
    port: number;
}>;
/** Resolve the host-side CDP forward port for a device.
 *
 * The rule, in order, so the answer never depends on `adb forward --list`
 * ordering:
 *
 *   1. This device's deterministic port (`cdpPortForSerial`) whenever it is
 *      ours or unclaimed. "Ours" covers a stale forward pointing at a dead
 *      browser pid — `ensureCdpForward()` re-points those — and a forward to
 *      the VR shell's bare `chrome_devtools_remote`, which is another app's
 *      socket, not a reason to move ports.
 *   2. Failing that (another *device* forwards our preferred port, or a
 *      foreign process listens on it): this device's lowest existing devtools
 *      forward, so a device that has leaked several forwards converges on one
 *      instead of allocating yet another.
 *   3. Failing that: probe upward from the preferred port.
 *
 * Rule 1 is also what keeps this idempotent: adb itself listens on every port
 * it forwards, so an unanchored `firstFreePort` walks past this device's own
 * previous forward and creates a new one on every call, leaking one forward
 * per call until the 128-wide probe window is full. */
export declare function resolveCdpPort(serial: string, isFree?: (port: number) => Promise<boolean>, listForwards?: () => Promise<string>): Promise<number>;
/**
 * Idempotently set up ADB port forwarding for a given port
 */
export declare function ensurePortForwarding(port: number, browser?: string, cdpPortOverride?: number): Promise<void>;
/**
 * Check if browser is running
 */
export declare function isBrowserRunning(browser?: string): Promise<boolean>;
/**
 * Launch browser with a URL using am start
 */
export declare function launchBrowser(url: string, browser?: string): Promise<boolean>;
/**
 * Get CDP port.
 *
 * The port never depended on the socket -- it is always CDP_PORT unless the
 * caller overrides it -- so the detectCDPSocket() call this
 * used to make was a multi-second adb round trip (pidof plus up to five
 * `cat /proc/net/unix` retries) whose result was discarded. It also made
 * tests/adb.test.ts depend on a live device and time out under host load
 * (iss quest-dev-getcdpport-test-not-hermetic).
 */
export declare function getCDPPort(_browser?: string, cdpPortOverride?: number): Promise<number>;
/**
 * Set up only CDP forwarding (for external URLs that don't need reverse forwarding)
 */
export declare function ensureCDPForwarding(browser?: string, cdpPortOverride?: number): Promise<void>;
/**
 * Re-detect CDP socket after browser launch and update forwarding if needed.
 * This handles the case where the initial forwarding used the generic socket
 * (before the browser had a PID), but the browser created a PID-specific socket.
 */
export declare function refreshCDPForwarding(browser?: string, cdpPortOverride?: number): Promise<boolean>;
/**
 * Check if USB file transfer is authorized on Quest
 * After reboot, user must click notification to allow file access
 */
export declare function checkUSBFileTransfer(): Promise<void>;
/**
 * Check if Quest display is awake
 * Screenshots cannot be taken when the display is off
 */
export declare function checkQuestAwake(): Promise<void>;
export interface BatteryInfo {
    level: number;
    state: 'fast charging' | 'charging' | 'not charging';
}
/** Read the device's stable hardware serial (ro.serialno) for the given
 * transport address. Returns the trimmed serial, or throws on failure. */
export declare function readSerial(address: string): Promise<string>;
/**
 * Get Quest battery info as structured data
 */
export declare function getBatteryInfo(): Promise<BatteryInfo>;
/**
 * Format battery info as a human-readable string
 */
export declare function formatBatteryInfo(info: BatteryInfo): string;
export type AdbRecoveryVia = 'connect' | 'reconnect' | 'kill-server';
export type AdbHealthStatus = {
    kind: 'healthy';
} | {
    kind: 'recovered';
    via: AdbRecoveryVia;
} | {
    kind: 'failed';
    error: string;
};
export interface AdbHealthEvents {
    onConnecting?: () => void;
    onReconnecting?: () => void;
    onRestartingServer?: () => void;
    onRecovered?: (via: AdbRecoveryVia) => void;
    onFailed?: (error: string) => void;
}
/**
 * Ensure the connected ADB device responds to a shell probe. If the probe
 * fails, attempt recovery in three stages (TCP-only stages skip for USB):
 *   1. TCP target not in `adb devices`: `adb connect <target>` (first connect).
 *   2. TCP target in `adb devices` but probe failed: `adb disconnect` + `adb connect`.
 *   3. Fallback: `adb kill-server` + `adb start-server`.
 * Reports progress via optional callbacks; healthy path is silent.
 */
export declare function ensureAdbHealthy(events?: AdbHealthEvents): Promise<AdbHealthStatus>;
/**
 * What the VR shell is doing with an app's panel, read off its activity task.
 *
 * A panel is composited only when BOTH flags are true; measured on a Quest 3
 * (2G0YC1ZF7V0HP1), the failures differ:
 *
 *   visible=true  visibleRequested=true   composited
 *   visible=false visibleRequested=false  the shell backgrounded the panel
 *                                         ("is now backgrounded due to: guardian",
 *                                         "hmdDismount", "egoCentricDesktopBackground"),
 *                                         or the display went to sleep under it
 *   visible=true  visibleRequested=false  launched onto a sleeping display -- the
 *                                         shell created no panel at all, yet the
 *                                         task still reads visible=true, and Chrome
 *                                         still binds its devtools socket. So
 *                                         "socket exists" is NOT a liveness proof.
 *
 * A backgrounded panel never returns to the foreground on its own, so the
 * activity never becomes visible and nothing that waits on first draw ever runs
 * (Chrome's devtools socket, a Bevy panel's BRP server).
 *
 * Which of the two failures it is comes from `dumpsys power`, not from these
 * flags: both signatures above have been observed with the display asleep.
 */
export type PanelState = 'composited' | 'not-composited' | 'no-task';
/** Pure parser over `dumpsys activity activities` output. Exported for tests. */
export declare function parsePanelState(dumpsys: string, packageName: string): PanelState;
/** Pure parser for the VR shell's own reason string. Exported for tests.
 * Lines look like:
 *   I [SEO] PanelAppHost: Panel (panelId:36) (<pkg>/<activity>) is now backgrounded due to: guardian
 * The reason is a family, not one value -- `guardian`, `hmdDismount` and
 * `egoCentricDesktopBackground` have all been seen on the same panel. */
export declare function parseBackgroundReason(logcat: string, packageName: string): string | null;
/**
 * Wait for the VR shell to actually composite the app's panel, relaunching when
 * it does not. Without this every launch path reports success on a panel the
 * shell backgrounded: `open` prints "Done!" with no CDP behind it, and `deploy`
 * passes its crash check because a backgrounded panel is not a crash.
 *
 * Returns `{ ok: false, error }` rather than exiting, so `deploy` can put the
 * reason in its own `done` event.
 */
export declare function waitForPanelComposited(packageName: string, opts?: {
    tries?: number;
    timeoutMs?: number;
    pollMs?: number;
    adb?: AdbExecRunner;
}): Promise<{
    ok: true;
} | {
    ok: false;
    error: string;
}>;
//# sourceMappingURL=adb.d.ts.map