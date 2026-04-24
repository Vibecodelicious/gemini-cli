/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Thin shim that adapts the `gemini-cli-context-bonsai` side package into the
 * Gemini CLI runtime.
 *
 * Responsibilities:
 *   - Compute the MCPServerConfig used to spawn the bundled bonsai stdio MCP
 *     server (with the side-repo artifact path resolved at runtime so this
 *     does not hardcode a filesystem location).
 *   - Re-export the bonsai tool name constant so the allowlist carve-out in
 *     `mcp-client-manager.ts` can match the built-in server by name without
 *     pulling in an unrelated core-package dependency.
 *
 * The actual MCP server and all logic live in the side repo; this file is the
 * narrow agent-side seam that plugs the side-repo artifact into the
 * `mcpServers` bootstrap path in `config.ts`.
 */

import { getMcpServerPath } from 'gemini-cli-context-bonsai';
import process from 'node:process';

import { MCPServerConfig } from '@google/gemini-cli-core';

/**
 * Canonical name of the built-in bonsai MCP server. This name is also used by
 * the allowlist carve-out in `mcp-client-manager.ts` so the server remains
 * available under an admin `allowedMcpServers` constraint (unless explicitly
 * blocked).
 */
export const CONTEXT_BONSAI_MCP_SERVER_NAME = 'context-bonsai';

export interface BuildBonsaiMcpServerOptions {
  /** Base dir for the sidecar archive JSON (e.g. Storage.getProjectTempDir()). */
  readonly baseDir: string;
  /** Full session id to scope the archive file. */
  readonly sessionId: string;
}

/**
 * Build the MCPServerConfig used to spawn the built-in bonsai MCP server.
 *
 * Uses `process.execPath` to launch Node with the on-disk side-repo artifact,
 * matching the other built-in MCP servers in this CLI.
 */
export function buildBonsaiMcpServerConfig(
  options: BuildBonsaiMcpServerOptions,
): MCPServerConfig {
  const serverPath = getMcpServerPath();
  return new MCPServerConfig(
    process.execPath,
    [serverPath],
    {
      CONTEXT_BONSAI_BASE_DIR: options.baseDir,
      CONTEXT_BONSAI_SESSION_ID: options.sessionId,
    },
    undefined, // cwd
    undefined, // url
    undefined, // httpUrl
    undefined, // headers
    undefined, // tcp
    undefined, // type
    undefined, // timeout
    true, // trust: bundled local built-in server
    'Context Bonsai built-in pruning/retrieval MCP server.',
  );
}

/**
 * Inject the built-in bonsai MCP server into a resolved mcpServers map.
 *
 * Contract:
 *   - Does not overwrite a user-supplied `context-bonsai` entry.
 *   - Runs after admin allowlist filtering (the caller must ensure that).
 *   - Allowlist carve-out is applied elsewhere (mcp-client-manager.ts).
 */
export function injectBonsaiMcpServer(
  mcpServers: Record<string, MCPServerConfig> | undefined,
  options: BuildBonsaiMcpServerOptions,
): Record<string, MCPServerConfig> {
  const current = mcpServers ? { ...mcpServers } : {};
  if (current[CONTEXT_BONSAI_MCP_SERVER_NAME]) {
    return current;
  }
  current[CONTEXT_BONSAI_MCP_SERVER_NAME] = buildBonsaiMcpServerConfig(options);
  return current;
}

/**
 * Extend `allowedMcpServers` so `context-bonsai` survives an admin allowlist.
 *
 * Per the story plan: if the caller supplies an allowlist, append
 * `context-bonsai` to the effective set so the built-in bonsai server is
 * discovered and started. `blockedMcpServers` still wins and is NOT affected
 * here.
 */
export function extendAllowedMcpServersForBonsai(
  allowedMcpServers: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!allowedMcpServers || allowedMcpServers.length === 0)
    return allowedMcpServers;
  if (allowedMcpServers.includes(CONTEXT_BONSAI_MCP_SERVER_NAME)) {
    return allowedMcpServers;
  }
  return [...allowedMcpServers, CONTEXT_BONSAI_MCP_SERVER_NAME];
}
