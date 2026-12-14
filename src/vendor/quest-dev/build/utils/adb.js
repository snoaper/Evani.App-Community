/**
 * ADB utilities for Quest device communication
 */
import which from 'which';
import net from 'net';
import { execCommand, execCommandFull } from './exec.js';
import { verbose } from './verbose.js';
import { cdpPortForSerial } from './device-id.js';
const CDP_PORT = 9223; // Chrome DevTools Protocol port (Quest browser default)
/** Escape a string for safe use in adb shell commands. */
function shellEscape(s) {
    return "'" + s.replace(/'/g, "'\\''") + "'";
}
/** Global ADB device target. When set, all adb commands use -s <device>. */
let targetDevice;
/** Set the global ADB device target (IP:port or serial). */
export function setAdbDevice(device) {
    targetDevice = device;
}
/** Get the global ADB device target. */
export function getAdbDevice() {
    return targetDevice;
}
/** Build ADB args with -s <device> prefix when a target device is set. */
export function adbArgs(...args) {
    if (targetDevice) {
        return ["-s", targetDevice, ...args];
    }
    return args;
}
/** The default AdbExecRunner: the real `adb` binary, device flag applied. */
export const realAdbExec = (args, opts) => execCommandFull('adb', adbArgs(...args), opts);
/**
 * Get browser process PID
 */
async function getBrowserPID(packageName) {
    try {
        const result = await execCommandFull('adb', adbArgs('shell', 'pidof', shellEscape(packageName)));
        verbose('getBrowserPID pidof output:', result.stdout?.trim());
        if (!result.stdout?.trim())
            return null;
        const pid = parseInt(result.stdout.trim().split(/\s+/)[0], 10);
        if (isNaN(pid))
            return null;
        verbose('getBrowserPID found PID:', pid, 'for', packageName);
        return pid;
    }
    catch (e) {
        verbose('getBrowserPID error:', e);
        return null;
    }
}
/** The package that owns the bare `chrome_devtools_remote` socket on Quest:
 * the VR shell's browser. Verified on a Quest 3 (2G0YC1ZF7V0HP1) --
 * `com.oculus.browser` (pid 7903) binds `@chrome_devtools_remote` while
 * `net.monoloco.chromium` (pid 10063) binds `@chrome_devtools_remote_10063`. */
const DEFAULT_BROWSER = 'com.oculus.browser';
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
export function pickCdpSocket(packageName, pid, procNetUnix) {
    if (pid !== null) {
        const named = `chrome_devtools_remote_${pid}`;
        // Anchored: pid 408 must not match a socket bound by pid 4083.
        if (new RegExp(`${named}(?![0-9])`).test(procNetUnix))
            return named;
    }
    return packageName === DEFAULT_BROWSER ? 'chrome_devtools_remote' : null;
}
/**
 * Detect the CDP socket for a browser.
 * Returns the socket name (e.g. "chrome_devtools_remote_12345") plus the pid it
 * looked for, or `socket: null` when the package has published none.
 */
async function detectCDPSocket(packageName) {
    const pid = await getBrowserPID(packageName);
    // No pid means no `chrome_devtools_remote_<pid>` can exist; re-reading
    // /proc/net/unix five times cannot change that.
    if (pid === null)
        return { socket: pickCdpSocket(packageName, null, ''), pid };
    // The socket may take a moment to appear after launch.
    for (let attempt = 0; attempt < 5; attempt++) {
        let procNetUnix = '';
        try {
            procNetUnix = (await execCommandFull('adb', adbArgs('shell', 'cat', '/proc/net/unix'))).stdout;
        }
        catch {
            // ignore
        }
        const socket = pickCdpSocket(packageName, pid, procNetUnix);
        if (socket) {
            verbose('detectCDPSocket: picked socket:', socket, `(attempt ${attempt + 1})`);
            return { socket, pid };
        }
        if (attempt < 4) {
            verbose('detectCDPSocket: socket not found yet, retrying in 1s...', `(attempt ${attempt + 1})`);
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }
    verbose('detectCDPSocket: no socket for', packageName, 'pid', pid);
    return { socket: null, pid };
}
/** Message for a package that published no CDP socket. */
function noSocketMessage(packageName, pid) {
    const looked = pid === null
        ? `${packageName} is not running`
        : `chrome_devtools_remote_${pid} is not bound (pid ${pid})`;
    return `No CDP socket for ${packageName}: ${looked}. `
        + `Not falling back to the bare chrome_devtools_remote -- that socket belongs to ${DEFAULT_BROWSER}.`;
}
/**
 * Check if ADB is available on PATH
 */
export function checkADBPath() {
    try {
        const adbPath = which.sync('adb');
        return adbPath;
    }
    catch (error) {
        console.error('Error: ADB not found in PATH');
        console.error('');
        console.error('Please install Android Platform Tools and add adb to your PATH:');
        console.error('https://developer.android.com/tools/releases/platform-tools');
        console.error('');
        console.error('Installation instructions:');
        console.error('- macOS: brew install android-platform-tools');
        console.error('- Linux: sudo apt install adb (or equivalent)');
        console.error('- Windows: Download from the link above and add to PATH');
        console.error('');
        process.exit(1);
    }
}
/** Regex matching a TCP-style adb target (e.g. "192.168.1.1" or "192.168.1.1:5555"). */
const TCP_DEVICE_REGEX = /^\d+\.\d+\.\d+\.\d+(:\d+)?$/;
/** Returns true if `target` is a TCP-style adb target. */
export function isTcpTarget(target) {
    return TCP_DEVICE_REGEX.test(target);
}
/** Parse `adb devices` output into the device-line entries (one per device). */
function parseAdbDevices(output) {
    const lines = output.trim().split('\n').slice(1); // Skip header
    return lines.filter(line => line.trim() && !line.includes('List of devices'));
}
/**
 * Restart ADB server if it's in a bad state
 */
async function restartADBServer() {
    console.log('ADB server appears to be in a bad state, restarting...');
    try {
        // Kill server (ignore errors - it might already be dead)
        await execCommandFull('adb', ['kill-server']);
        // Start server
        await execCommand('adb', ['start-server']);
        console.log('ADB server restarted successfully');
        return true;
    }
    catch (error) {
        console.error('Failed to restart ADB server:', error.message);
        return false;
    }
}
/**
 * Check if ADB devices are connected (with auto-recovery for server issues)
 */
export async function checkADBDevices(retryCount = 0) {
    try {
        const target = getAdbDevice();
        let output = await execCommand('adb', ['devices']);
        let devices = parseAdbDevices(output);
        // If a target device is configured, check it's in the list
        if (target) {
            let targetOnline = devices.some(line => line.includes(target) && line.includes('device'));
            // TCP target not yet connected — try `adb connect <target>` once.
            if (!targetOnline && isTcpTarget(target)) {
                console.log(`Configured device ${target} not connected, running: adb connect ${target}`);
                const connectResult = await execCommandFull('adb', ['connect', target]);
                if (connectResult.code === 0) {
                    output = await execCommand('adb', ['devices']);
                    devices = parseAdbDevices(output);
                    targetOnline = devices.some(line => line.includes(target) && line.includes('device'));
                }
            }
            if (!targetOnline) {
                console.error(`Error: Configured device ${target} not found or offline`);
                console.error('');
                console.error('Check connection: adb connect ' + target);
                console.error('');
                process.exit(1);
            }
            // Filter to just the target device for the count
            devices = devices.filter(line => line.includes(target));
        }
        if (devices.length === 0) {
            console.error('Error: No ADB devices connected');
            console.error('');
            console.error('Please connect your Quest device via USB and enable USB debugging');
            console.error('');
            process.exit(1);
        }
        console.log(`Found ${devices.length} ADB device(s)`);
        return true;
    }
    catch (error) {
        const errorMsg = error.message;
        // Check if it's a server issue
        const isServerIssue = errorMsg.includes('protocol fault') ||
            errorMsg.includes('Connection reset') ||
            errorMsg.includes('server version') ||
            errorMsg.includes('cannot connect to daemon');
        if (isServerIssue && retryCount === 0) {
            const restarted = await restartADBServer();
            if (restarted) {
                return await checkADBDevices(1);
            }
        }
        console.error('Error: Failed to list ADB devices:', errorMsg);
        console.error('');
        console.error('Try running: adb kill-server && adb start-server');
        console.error('');
        process.exit(1);
    }
}
/**
 * Check if a port is already listening on localhost
 */
export function isPortListening(port) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        socket.setTimeout(500);
        socket.on('connect', () => {
            socket.destroy();
            resolve(true);
        });
        socket.on('timeout', () => {
            socket.destroy();
            resolve(false);
        });
        socket.on('error', () => {
            resolve(false);
        });
        socket.connect(port, '127.0.0.1');
    });
}
/** Find the first free port at or above `preferred`, using `isFree` to test
 * each candidate. Pure control flow; `isFree` is injected for testing. */
export async function firstFreePort(preferred, isFree) {
    let port = preferred;
    for (let i = 0; i < 128; i++, port++) {
        if (await isFree(port))
            return port;
    }
    throw new Error(`No free port found at or above ${preferred}`);
}
/** Every devtools forward in `adb forward --list` output. adb ignores `-s`
 * for `--list` and prints every device's forwards as
 * `<serial> tcp:<port> localabstract:<socket>`, so the serial is matched by
 * the caller rather than on the command line. The list is *unordered* — adb
 * prints it in whatever order its internal map yields — so no caller may take
 * "the first match" and call it deterministic. */
export function devtoolsForwards(forwardList) {
    const out = [];
    for (const line of forwardList.split('\n')) {
        const m = line.trim().match(/^(\S+)\s+tcp:(\d+)\s+localabstract:\S*devtools_remote\S*$/);
        if (m)
            out.push({ serial: m[1], port: Number(m[2]) });
    }
    return out;
}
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
export async function resolveCdpPort(serial, isFree = async (p) => !(await isPortListening(p)), listForwards = () => execCommand('adb', ['forward', '--list'])) {
    const preferred = cdpPortForSerial(serial);
    const forwards = devtoolsForwards(await listForwards().catch(() => ''));
    const owner = forwards.find((f) => f.port === preferred);
    if (owner ? owner.serial === serial : await isFree(preferred)) {
        verbose('resolveCdpPort: using deterministic port', preferred, 'for', serial);
        return preferred;
    }
    const mine = forwards.filter((f) => f.serial === serial).map((f) => f.port).sort((a, b) => a - b);
    if (mine.length > 0) {
        verbose('resolveCdpPort: port', preferred, 'is not ours; reusing lowest existing forward', mine[0], 'for', serial);
        return mine[0];
    }
    return firstFreePort(preferred, isFree);
}
/** Drop any devtools forward on `port`, so nothing is left pointing at a socket
 * we could not confirm is ours. */
async function removeDevtoolsForward(port) {
    const forwardList = await execCommand('adb', adbArgs('forward', '--list')).catch(() => '');
    if (new RegExp(`tcp:${port}\\s+localabstract:\\S*devtools_remote`).test(forwardList)) {
        verbose('removeDevtoolsForward: dropping unverified forward on port', port);
        await execCommandFull('adb', adbArgs('forward', '--remove', `tcp:${port}`));
    }
}
/** Forward the port when the socket is known. When it is not, say which package
 * and pid we looked for and drop any existing forward, rather than leaving the
 * caller pointed at another app's devtools. */
async function applyCdpForward(socket, cdpPort, packageName, pid) {
    if (socket) {
        await ensureCdpForward(socket, cdpPort);
        return;
    }
    console.log(noSocketMessage(packageName, pid));
    await removeDevtoolsForward(cdpPort);
}
/**
 * Point `tcp:<cdpPort>` at `localabstract:<cdpSocket>`, idempotently.
 *
 * The port is normally already listening, because adb itself listens on every
 * port it forwards -- and `resolveCdpPort()` deliberately reuses this device's
 * existing forward. So "port in use" only means "somebody else's process" when
 * no adb forward owns it; when the owner is a stale forward of ours (the socket
 * name carries the browser's old pid, which changes on every restart), the fix
 * is to re-point it, not to refuse to run. Refusing left `quest-dev open`
 * exiting 1 with "Port 9249 is already in use by another process" after any
 * browser restart, which reads as a host-side port conflict and is not one.
 */
async function ensureCdpForward(cdpSocket, cdpPort) {
    const forwardList = await execCommand('adb', adbArgs('forward', '--list'));
    if (forwardList.includes(`tcp:${cdpPort} localabstract:${cdpSocket}`)) {
        console.log(`CDP port ${cdpPort} forwarding already set up`);
        return;
    }
    const staleOurs = new RegExp(`tcp:${cdpPort}\\s+localabstract:\\S*devtools_remote`).test(forwardList);
    if (staleOurs) {
        verbose('ensureCdpForward: re-pointing stale forward on port', cdpPort, 'at', cdpSocket);
        await execCommandFull('adb', adbArgs('forward', '--remove', `tcp:${cdpPort}`));
    }
    else if (await isPortListening(cdpPort)) {
        console.error(`Error: Port ${cdpPort} is already in use by another process`);
        console.error('');
        console.error(`CDP port forwarding requires port ${cdpPort} to be free.`);
        console.error('Please stop the process using this port and try again.');
        console.error('');
        console.error('To find what is using the port:');
        console.error(`  lsof -i :${cdpPort}`);
        console.error('');
        process.exit(1);
    }
    await execCommand('adb', adbArgs('forward', `tcp:${cdpPort}`, `localabstract:${cdpSocket}`));
    console.log(`ADB forward port forwarding set up: Host:${cdpPort} -> Quest:${cdpSocket} (CDP)`);
}
/**
 * Idempotently set up ADB port forwarding for a given port
 */
export async function ensurePortForwarding(port, browser = 'com.oculus.browser', cdpPortOverride) {
    try {
        // Detect CDP socket and port for this browser
        const { socket, pid } = await detectCDPSocket(browser);
        const cdpPort = cdpPortOverride ?? CDP_PORT;
        // Check reverse forwarding (Quest -> Host for dev server)
        const reverseList = await execCommand('adb', adbArgs('reverse', '--list'));
        const reverseExists = reverseList.includes(`tcp:${port}`);
        if (reverseExists) {
            console.log(`ADB reverse port forwarding already set up: Quest:${port} -> Host:${port}`);
        }
        else {
            await execCommand('adb', adbArgs('reverse', `tcp:${port}`, `tcp:${port}`));
            console.log(`ADB reverse port forwarding set up: Quest:${port} -> Host:${port}`);
        }
        await applyCdpForward(socket, cdpPort, browser, pid);
    }
    catch (error) {
        console.error('Failed to set up port forwarding:', error.message);
        process.exit(1);
    }
}
/**
 * Check if browser is running
 */
export async function isBrowserRunning(browser = 'com.oculus.browser') {
    try {
        const result = await execCommandFull('adb', adbArgs('shell', 'pidof', shellEscape(browser)));
        const running = result.code === 0 && result.stdout.trim().length > 0;
        verbose('isBrowserRunning:', browser, running ? 'YES' : 'NO');
        return running;
    }
    catch (error) {
        verbose('isBrowserRunning error:', error);
        return false;
    }
}
/**
 * Launch browser with a URL using am start
 */
export async function launchBrowser(url, browser = 'com.oculus.browser') {
    console.log('Launching browser...');
    try {
        await execCommand('adb', adbArgs('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url, browser));
        console.log(`Browser launched with URL: ${url}`);
        return true;
    }
    catch (error) {
        console.error('Failed to launch browser:', error.message);
        return false;
    }
}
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
export async function getCDPPort(_browser = 'com.oculus.browser', cdpPortOverride) {
    return cdpPortOverride ?? CDP_PORT;
}
/**
 * Set up only CDP forwarding (for external URLs that don't need reverse forwarding)
 */
export async function ensureCDPForwarding(browser = 'com.oculus.browser', cdpPortOverride) {
    try {
        // Detect CDP socket and port for this browser
        const { socket, pid } = await detectCDPSocket(browser);
        const cdpPort = cdpPortOverride ?? CDP_PORT;
        await applyCdpForward(socket, cdpPort, browser, pid);
    }
    catch (error) {
        console.error('Failed to set up CDP forwarding:', error.message);
        process.exit(1);
    }
}
/**
 * Re-detect CDP socket after browser launch and update forwarding if needed.
 * This handles the case where the initial forwarding used the generic socket
 * (before the browser had a PID), but the browser created a PID-specific socket.
 */
export async function refreshCDPForwarding(browser = 'com.oculus.browser', cdpPortOverride) {
    try {
        const { socket: cdpSocket, pid } = await detectCDPSocket(browser);
        const cdpPort = cdpPortOverride ?? CDP_PORT;
        // Post-launch there is no "not yet": a running browser that published no
        // socket of its own has no CDP, and the bare socket is another app's.
        if (!cdpSocket) {
            console.error(`Error: ${noSocketMessage(browser, pid)}`);
            await removeDevtoolsForward(cdpPort);
            return false;
        }
        // Check if forwarding already points to the correct socket
        const forwardList = await execCommand('adb', adbArgs('forward', '--list'));
        verbose('refreshCDPForwarding: detected socket:', cdpSocket, 'port:', cdpPort);
        verbose('refreshCDPForwarding: current forwards:', forwardList.trim());
        // Check exact match: the forward line must end with the exact socket name
        const expectedForward = `tcp:${cdpPort} localabstract:${cdpSocket}`;
        if (forwardList.includes(expectedForward)) {
            verbose('refreshCDPForwarding: forwarding already correct');
            return true; // Already correct
        }
        // Remove existing forwarding on CDP port and re-create with correct socket
        if (forwardList.includes(`tcp:${cdpPort}`)) {
            verbose('refreshCDPForwarding: removing stale forwarding on port', cdpPort);
            await execCommandFull('adb', adbArgs('forward', '--remove', `tcp:${cdpPort}`));
        }
        await execCommand('adb', adbArgs('forward', `tcp:${cdpPort}`, `localabstract:${cdpSocket}`));
        console.log(`CDP forwarding updated: Host:${cdpPort} -> Quest:${cdpSocket}`);
        return true;
    }
    catch (error) {
        // Non-fatal: CDP may still work with existing forwarding
        console.log('Warning: Could not refresh CDP forwarding:', error.message);
        return true;
    }
}
/**
 * Check if USB file transfer is authorized on Quest
 * After reboot, user must click notification to allow file access
 */
export async function checkUSBFileTransfer() {
    const result = await execCommandFull('adb', adbArgs('shell', 'ls', '/sdcard/'));
    if (result.code !== 0 ||
        result.stdout.includes('Permission denied') ||
        result.stderr.includes('Permission denied')) {
        console.error('Error: USB file transfer not authorized on Quest');
        console.error('');
        console.error('After rebooting your Quest, you need to authorize USB file transfers:');
        console.error('1. Put on your Quest headset');
        console.error('2. Look for the "Allow access to data" notification');
        console.error('3. Click "Allow" to authorize file transfers');
        console.error('');
        process.exit(1);
    }
}
/**
 * Check if Quest display is awake
 * Screenshots cannot be taken when the display is off
 */
export async function checkQuestAwake() {
    const result = await execCommandFull('adb', adbArgs('shell', 'dumpsys', 'power'));
    if (result.stdout.includes('mWakefulness=Asleep')) {
        console.error('Error: Quest display is off');
        console.error('');
        console.error('Put on the Quest headset or press the power button to wake it.');
        console.error('');
        process.exit(1);
    }
}
/** Read the device's stable hardware serial (ro.serialno) for the given
 * transport address. Returns the trimmed serial, or throws on failure. */
export async function readSerial(address) {
    const result = await execCommandFull('adb', ['-s', address, 'shell', 'getprop', 'ro.serialno']);
    if (result.code !== 0) {
        throw new Error(`Failed to read serial for ${address}`);
    }
    const serial = result.stdout.trim();
    if (!serial)
        throw new Error(`Empty serial for ${address}`);
    return serial;
}
/**
 * Get Quest battery info as structured data
 */
export async function getBatteryInfo() {
    const result = await execCommandFull('adb', adbArgs('shell', 'dumpsys', 'battery'));
    if (result.code !== 0) {
        throw new Error('Failed to get battery status');
    }
    let level = 0;
    let acPowered = false;
    let usbPowered = false;
    let maxChargingCurrent = 0;
    const lines = result.stdout.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('level: ')) {
            level = parseInt(trimmed.substring(7), 10);
        }
        else if (trimmed.startsWith('AC powered: ')) {
            acPowered = trimmed.substring(12) === 'true';
        }
        else if (trimmed.startsWith('USB powered: ')) {
            usbPowered = trimmed.substring(13) === 'true';
        }
        else if (trimmed.startsWith('Max charging current: ')) {
            maxChargingCurrent = parseInt(trimmed.substring(22), 10);
        }
    }
    let state;
    if (acPowered || usbPowered) {
        state = maxChargingCurrent > 2000000 ? 'fast charging' : 'charging';
    }
    else {
        state = 'not charging';
    }
    return { level, state };
}
/**
 * Format battery info as a human-readable string
 */
export function formatBatteryInfo(info) {
    return `${info.level}% ${info.state}`;
}
// --- ADB health check ---
const ADB_PROBE_TIMEOUT_MS = 3000;
/**
 * Run a single round-trip probe against the connected device.
 * Returns null on success, or an error message on failure (including timeout).
 */
async function probeAdb() {
    const probe = execCommandFull('adb', adbArgs('shell', 'true'));
    const timeout = new Promise((resolve) => {
        setTimeout(() => resolve({ code: 124, stderr: `probe timed out after ${ADB_PROBE_TIMEOUT_MS}ms`, stdout: '' }), ADB_PROBE_TIMEOUT_MS);
    });
    const result = await Promise.race([probe, timeout]);
    if (result.code === 0)
        return null;
    return result.stderr.trim() || `probe exited ${result.code}`;
}
/**
 * Ensure the connected ADB device responds to a shell probe. If the probe
 * fails, attempt recovery in three stages (TCP-only stages skip for USB):
 *   1. TCP target not in `adb devices`: `adb connect <target>` (first connect).
 *   2. TCP target in `adb devices` but probe failed: `adb disconnect` + `adb connect`.
 *   3. Fallback: `adb kill-server` + `adb start-server`.
 * Reports progress via optional callbacks; healthy path is silent.
 */
export async function ensureAdbHealthy(events) {
    let lastError = await probeAdb();
    if (lastError === null)
        return { kind: 'healthy' };
    const target = getAdbDevice();
    const isTcp = target !== undefined && isTcpTarget(target);
    if (isTcp && target) {
        const listOutput = await execCommand('adb', ['devices']).catch(() => '');
        const devices = parseAdbDevices(listOutput);
        const targetListed = devices.some(line => line.includes(target));
        if (!targetListed) {
            events?.onConnecting?.();
            await execCommandFull('adb', ['connect', target]);
            lastError = await probeAdb();
            if (lastError === null) {
                events?.onRecovered?.('connect');
                return { kind: 'recovered', via: 'connect' };
            }
        }
        else {
            events?.onReconnecting?.();
            await execCommandFull('adb', ['disconnect', target]);
            await execCommandFull('adb', ['connect', target]);
            lastError = await probeAdb();
            if (lastError === null) {
                events?.onRecovered?.('reconnect');
                return { kind: 'recovered', via: 'reconnect' };
            }
        }
    }
    events?.onRestartingServer?.();
    await execCommandFull('adb', ['kill-server']);
    await execCommandFull('adb', ['start-server']);
    lastError = await probeAdb();
    if (lastError === null) {
        events?.onRecovered?.('kill-server');
        return { kind: 'recovered', via: 'kill-server' };
    }
    const message = lastError ?? 'ADB unresponsive';
    events?.onFailed?.(message);
    return { kind: 'failed', error: message };
}
/** Pure parser over `dumpsys activity activities` output. Exported for tests. */
export function parsePanelState(dumpsys, packageName) {
    const task = dumpsys
        .split('\n')
        .find(l => l.includes(`:${packageName} `) && l.includes('visible='));
    if (!task)
        return 'no-task';
    return /\bvisible=true\b/.test(task) && /\bvisibleRequested=true\b/.test(task)
        ? 'composited'
        : 'not-composited';
}
async function panelState(packageName, adb) {
    const result = await adb(['shell', 'dumpsys', 'activity', 'activities']);
    return parsePanelState(result.stdout, packageName);
}
async function isDisplayAsleep(adb) {
    const result = await adb(['shell', 'dumpsys', 'power']);
    return result.stdout.includes('mWakefulness=Asleep');
}
/** Pure parser for the VR shell's own reason string. Exported for tests.
 * Lines look like:
 *   I [SEO] PanelAppHost: Panel (panelId:36) (<pkg>/<activity>) is now backgrounded due to: guardian
 * The reason is a family, not one value -- `guardian`, `hmdDismount` and
 * `egoCentricDesktopBackground` have all been seen on the same panel. */
export function parseBackgroundReason(logcat, packageName) {
    const hits = logcat
        .split('\n')
        .filter(l => l.includes('backgrounded due to') && l.includes(packageName));
    const last = hits[hits.length - 1];
    return last ? last.replace(/^.*backgrounded due to:\s*/, '').trim() : null;
}
/** The VR shell's own reason for backgrounding this package's panel, if it logged one. */
async function panelBackgroundReason(packageName, adb) {
    try {
        const result = await adb(['logcat', '-d', '-b', 'main', '-t', '2000']);
        return parseBackgroundReason(result.stdout, packageName);
    }
    catch {
        return null;
    }
}
/**
 * Wait for the VR shell to actually composite the app's panel, relaunching when
 * it does not. Without this every launch path reports success on a panel the
 * shell backgrounded: `open` prints "Done!" with no CDP behind it, and `deploy`
 * passes its crash check because a backgrounded panel is not a crash.
 *
 * Returns `{ ok: false, error }` rather than exiting, so `deploy` can put the
 * reason in its own `done` event.
 */
export async function waitForPanelComposited(packageName, opts = {}) {
    const tries = opts.tries ?? 3;
    const timeoutMs = opts.timeoutMs ?? 20000;
    const pollMs = opts.pollMs ?? 2000;
    const adb = opts.adb ?? realAdbExec;
    let state = 'no-task';
    for (let attempt = 1; attempt <= tries; attempt++) {
        const deadline = Date.now() + timeoutMs;
        do {
            state = await panelState(packageName, adb);
            verbose('waitForPanelComposited:', packageName, state, `(attempt ${attempt}/${tries})`);
            if (state === 'composited')
                return { ok: true };
            await new Promise(r => setTimeout(r, pollMs));
        } while (Date.now() < deadline);
        // Relaunching cannot wake a sleeping display, so don't burn three attempts on it.
        if (await isDisplayAsleep(adb))
            break;
        if (attempt < tries) {
            console.log(`Panel not composited (${state}); relaunching ${packageName} (${attempt}/${tries - 1})`);
            await adb(['shell', 'monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1']);
        }
    }
    if (await isDisplayAsleep(adb)) {
        return { ok: false, error: `${packageName} launched but the Quest display is asleep, so the VR shell is not ` +
                `compositing its panel. Nothing that waits on first draw will run. Fix: quest-dev stay-awake` };
    }
    const reason = await panelBackgroundReason(packageName, adb);
    return { ok: false, error: `${packageName} launched but the VR shell is not compositing its panel (task ${state}` +
            `${reason ? `, backgrounded due to: ${reason}` : ''}) after ${tries} launches. ` +
            `A 'guardian' or 'hmdDismount' reason means the headset is not in test mode: quest-dev deploy <apk>. ` +
            `See: quest-dev logcat tail | grep 'backgrounded due to'` };
}
//# sourceMappingURL=adb.js.map