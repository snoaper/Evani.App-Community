// The test-device tools (list_devices, request_device, release_device,
// unlock_device) for each project's in-process `vibedeck` MCP server
// (orchestrator.ts); its workers inherit them. Codex workers get the same four
// through Evani.App's local tool endpoint (deviceMcpHttp.ts). What they do lives
// in deviceDeskCore.ts, wired up by devices.ts, which registers itself here;
// this file stays light so orchestrator.ts can import it without an import cycle
// (like planTool.ts).

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import {
  DEVICE_TOOL_NAMES,
  HEADSET_PREVIEW_DESCRIPTION,
  headsetPreviewShape,
  LIST_DEVICES_DESCRIPTION,
  RELEASE_DEVICE_DESCRIPTION,
  REQUEST_DEVICE_DESCRIPTION,
  UNLOCK_DEVICE_DESCRIPTION,
  UNLOCK_CARD_WAIT_MS,
  listDevicesShape,
  releaseDeviceShape,
  requestDeviceShape,
  unlockDeviceShape,
  type DeviceDesk,
  type ToolResult
} from './deviceDeskCore'

export type DeviceToolDesk = Pick<DeviceDesk, 'toolList' | 'toolRequest' | 'toolRelease' | 'toolUnlock' | 'toolHeadset'> & Partial<Pick<DeviceDesk, 'adbGuard'>>

let desk: DeviceToolDesk | null = null

// How long the device step may wait: the one-time unlock card (UNLOCK_CARD_WAIT_MS) and the unlock itself.
export const DEVICE_ADB_HOOK_TIMEOUT_S = Math.ceil(UNLOCK_CARD_WAIT_MS / 1000) + 120

// PreToolUse hook on Bash and PowerShell (orchestrator.ts): an agent's adb screenshot or screen step
// on a device its project holds waits until the device is awake and unlocked (deviceDeskCore.ts
// adbGuard), or is refused with the "[DEVICE LOCKED / SCREEN OFF]" mark instead of taking a black
// picture. The PIN is never in what it returns.
export async function deviceAdbHook(projectId: string, input: any): Promise<object> {
  if (input?.hook_event_name !== 'PreToolUse' || !desk?.adbGuard) return {}
  try {
    const r = await desk.adbGuard(projectId, String(input.tool_name ?? ''), input.tool_input)
    if (r.deny) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.deny } }
    if (r.note) return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: r.note } }
  } catch {
    // a check that fails never stops the step
  }
  return {}
}

export function setDeviceDesk(d: DeviceToolDesk | null): void {
  desk = d
}

export const deviceToolDesk = (): DeviceToolDesk | null => desk

export const DEVICES_UNAVAILABLE: ToolResult = { content: [{ type: 'text', text: 'Test devices are not available right now.' }], isError: true }
const unavailable = DEVICES_UNAVAILABLE

// Bound to this project: an agent asks and releases for its own project only.
export function deviceTools(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    tool(DEVICE_TOOL_NAMES.list, LIST_DEVICES_DESCRIPTION, listDevicesShape, async () => (desk ? desk.toolList(project.id) : unavailable)),
    // In the prompt (never deferred behind tool search), so every agent sees the rule: hold a device before using it.
    tool(DEVICE_TOOL_NAMES.request, REQUEST_DEVICE_DESCRIPTION, requestDeviceShape, async (args) => (desk ? desk.toolRequest(project.id, args) : unavailable), { alwaysLoad: true }),
    tool(DEVICE_TOOL_NAMES.release, RELEASE_DEVICE_DESCRIPTION, releaseDeviceShape, async (args) => (desk ? desk.toolRelease(project.id, args) : unavailable)),
    // The PIN never comes here: Evani.App types it on the device (devicePinCore.ts).
    tool(DEVICE_TOOL_NAMES.unlock, UNLOCK_DEVICE_DESCRIPTION, unlockDeviceShape, async (args) => (desk ? desk.toolUnlock(project.id, args) : unavailable)),
    // A Meta Quest the project holds: its preview in Meta Quest Browser, a picture, the link taken away (questCore.ts).
    tool(DEVICE_TOOL_NAMES.headset, HEADSET_PREVIEW_DESCRIPTION, headsetPreviewShape, async (args) => (desk ? desk.toolHeadset(project.id, args) : unavailable))
  ]
}
