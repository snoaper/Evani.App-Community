// The cross-project server belongs to EVANI AI's main conversation alone.
// Only the app can register its exact tool definitions. A tool name by itself
// never enables it, including a third-party MCP server with a similar name.
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { isAssistant } from '../shared/assistant'

let tools: readonly SdkMcpToolDefinition<any>[] = []
export function setAssistantTools(defs: readonly SdkMcpToolDefinition<any>[]): void { tools = defs }
export function assistantToolsFor(id?: string): readonly SdkMcpToolDefinition<any>[] {
  return isAssistant(id) ? tools : []
}
export function isAssistantTool(id: string | undefined, name: string): boolean {
  return isAssistant(id) && tools.some(t => name === 'mcp__tess__' + t.name)
}
