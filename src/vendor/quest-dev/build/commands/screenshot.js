/**
 * Quest screenshot command
 * Triggers Quest's native screenshot service and pulls the file
 */
import { resolve, join } from 'path';
import { existsSync, statSync } from 'fs';
import { checkADBPath, checkADBDevices, checkUSBFileTransfer, checkQuestAwake, adbArgs } from '../utils/adb.js';
import { execCommand, execCommandFull } from '../utils/exec.js';
import { generateScreenshotFilename } from '../utils/filename.js';
import { addJpegFileComment } from '../utils/jpeg-comment.js';
/**
 * Validate directory exists and is writable
 */
function validateDirectory(dirPath) {
    const resolvedPath = resolve(dirPath);
    if (!existsSync(resolvedPath)) {
        console.error(`Error: Directory does not exist: ${resolvedPath}`);
        console.error('');
        console.error('Please create the directory first.');
        console.error('');
        process.exit(1);
    }
    const stat = statSync(resolvedPath);
    if (!stat.isDirectory()) {
        console.error(`Error: Path is not a directory: ${resolvedPath}`);
        console.error('');
        process.exit(1);
    }
}
/**
 * Trigger Quest screenshot service
 */
async function triggerScreenshot() {
    try {
        await execCommand('adb', adbArgs('shell', 'am', 'startservice', '-n', 'com.oculus.metacam/.capture.CaptureService', '-a', 'TAKE_SCREENSHOT'));
        console.log('Screenshot service triggered');
        return true;
    }
    catch (error) {
        console.error('Failed to trigger screenshot:', error.message);
        return false;
    }
}
/**
 * Get most recent screenshot filename from Quest
 */
async function getMostRecentScreenshot() {
    try {
        const output = await execCommand('adb', adbArgs('shell', 'ls', '-t', '/sdcard/Oculus/Screenshots/'));
        const files = output.split('\n').filter(line => line.trim() && line.endsWith('.jpg'));
        if (files.length === 0) {
            return null;
        }
        return files[0].trim();
    }
    catch (error) {
        console.error('Failed to list screenshots:', error.message);
        return null;
    }
}
/**
 * Check if JPEG file is complete by looking for EOI marker (FF D9) at end
 */
async function isJpegComplete(filename) {
    try {
        const remotePath = `/sdcard/Oculus/Screenshots/${filename}`;
        // Use adb exec-out to get raw bytes, read last 2 bytes
        const { spawn } = await import('child_process');
        return new Promise((resolve) => {
            const proc = spawn('adb', adbArgs('exec-out', 'tail', '-c', '2', remotePath));
            const chunks = [];
            proc.stdout.on('data', (chunk) => chunks.push(chunk));
            proc.on('close', (code) => {
                if (code !== 0) {
                    resolve(false);
                    return;
                }
                const buffer = Buffer.concat(chunks);
                // Check for JPEG EOI marker: FF D9
                resolve(buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd9);
            });
            proc.on('error', () => resolve(false));
        });
    }
    catch (error) {
        return false;
    }
}
/**
 * Pull screenshot from Quest to local path
 */
async function pullScreenshot(filename, outputPath) {
    try {
        const remotePath = `/sdcard/Oculus/Screenshots/${filename}`;
        await execCommand('adb', adbArgs('pull', remotePath, outputPath));
        console.log(`Screenshot saved to: ${outputPath}`);
        return true;
    }
    catch (error) {
        console.error('Failed to pull screenshot:', error.message);
        return false;
    }
}
/**
 * Delete screenshot from Quest after pulling
 */
async function deleteRemoteScreenshot(filename) {
    const remotePath = `/sdcard/Oculus/Screenshots/${filename}`;
    const result = await execCommandFull('adb', adbArgs('shell', 'rm', remotePath));
    if (result.code !== 0) {
        console.warn(`Warning: Failed to delete screenshot from Quest: ${filename}`);
    }
    else {
        console.log(`Deleted screenshot from Quest: ${filename}`);
    }
}
/**
 * Add caption to JPEG COM metadata
 */
function addJpegMetadata(filePath, caption) {
    try {
        addJpegFileComment(filePath, caption);
        console.log(`Caption added: "${caption}"`);
        return true;
    }
    catch (error) {
        console.error('Warning: Failed to add caption metadata:', error.message);
        return false;
    }
}
/**
 * Main screenshot command handler
 */
export async function screenshotCommand(directoryPath, caption) {
    const resolvedDir = resolve(directoryPath);
    console.log('\nQuest Screenshot\n');
    // Validate directory (fail-fast before expensive ADB ops)
    validateDirectory(resolvedDir);
    // Generate filename
    const localFilename = generateScreenshotFilename(new Date(), caption);
    const outputPath = join(resolvedDir, localFilename);
    // Device target is resolved and set by the CLI handler (via resolveDevice +
    // setAdbDevice) before this runs, so all adbArgs(...) calls hit the right Quest.
    // Check prerequisites
    checkADBPath();
    await checkADBDevices();
    await checkUSBFileTransfer();
    await checkQuestAwake();
    // Get existing most recent screenshot (to detect if a new one is created)
    const existingScreenshot = await getMostRecentScreenshot();
    // Trigger screenshot
    if (!await triggerScreenshot()) {
        process.exit(1);
    }
    // Wait for screenshot to save and verify it's complete (has JPEG EOI marker)
    console.log('Waiting for screenshot to save...');
    let questFilename = null;
    const maxAttempts = 20;
    for (let i = 0; i < maxAttempts; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const newScreenshot = await getMostRecentScreenshot();
        if (newScreenshot && newScreenshot !== existingScreenshot) {
            // Check that the JPEG is fully written (has EOI marker)
            const complete = await isJpegComplete(newScreenshot);
            if (complete) {
                questFilename = newScreenshot;
                console.log(`Screenshot ready: ${questFilename}`);
                break;
            }
        }
    }
    if (!questFilename) {
        console.error('Error: Screenshot was not created or is incomplete');
        console.error('');
        console.error('The screenshot service was triggered but no valid screenshot appeared.');
        console.error('This can happen if:');
        console.error('- The Quest is asleep or the screen is off');
        console.error('- The Quest is showing a system dialog');
        console.error('- The metacam service failed to capture (try rebooting Quest)');
        console.error('- There is insufficient storage space');
        console.error('');
        process.exit(1);
    }
    // Pull screenshot
    if (!await pullScreenshot(questFilename, outputPath)) {
        process.exit(1);
    }
    // Add metadata (non-fatal, only if caption provided)
    if (caption) {
        addJpegMetadata(outputPath, caption);
    }
    // Delete from Quest after successful pull
    await deleteRemoteScreenshot(questFilename);
    console.log('\nDone!\n');
}
//# sourceMappingURL=screenshot.js.map