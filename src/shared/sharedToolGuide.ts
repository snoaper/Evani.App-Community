/** One operational contract for every model using the shared Evani tool registry. */
import { SHARED_TOOL_GUIDE, CODEX_TOOL_DISCOVERY_NOTE } from './bible/tools' // words: the Evani Bible
export { SHARED_TOOL_GUIDE, CODEX_TOOL_DISCOVERY_NOTE }

/**
 * For Codex runs (workers and the OpenAI orchestrator): Codex 0.16x defers MCP tools for current
 * OpenAI models, so none of Evani.App's tools is listed up front. They are reached through
 * tool_search (tool-search models) or as `tools.mcp__evani__<name>` inside the `exec` script tool
 * (code-mode models). Without this, a model told "use only tools advertised" concludes they're missing.
 * docs/tool-compatibility.md has the evidence.
 */
