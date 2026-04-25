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
 *   - Inject that entry into the resolved `mcpServers` map during CLI startup.
 *   - Wire the side-repo's runtime hooks (session guidance prelude,
 *     BeforeModel gauge + structured-placeholder re-render) and an agent-side
 *     BeforeTool hook that resolves prune `from_pattern`/`to_pattern` against
 *     the real transcript before dispatching the MCP tool call.
 *
 * The actual MCP server and all tool logic live in the side repo; this file
 * is the narrow agent-side seam that plugs the side-repo artifact into the
 * `mcpServers` bootstrap path in `config.ts` and into the runtime hook
 * registry.
 */

import process from 'node:process';

import {
  BONSAI_GUIDANCE,
  BONSAI_TOOLS,
  applyBonsaiBeforeModel,
  getMcpServerPath,
  isPruneToolWrapperRecord,
  resolveBoundary,
  stableSerialize,
  type BonsaiRequestContext,
  type BonsaiTurn,
  type TranscriptMessage,
} from 'gemini-cli-context-bonsai';

import {
  CONTEXT_BONSAI_MCP_SERVER_NAME,
  ConfigSource,
  HookEventName,
  HookType,
  MCPServerConfig,
  tokenLimit,
  type BeforeModelInput,
  type BeforeModelOutput,
  type BeforeToolInput,
  type BeforeToolOutput,
  type Config,
  type HookInput,
  type HookOutput,
  type LLMRequest,
  type SessionStartOutput,
} from '@google/gemini-cli-core';

export { CONTEXT_BONSAI_MCP_SERVER_NAME };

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
 * Register the Context Bonsai runtime hooks against a fully-initialized Config.
 *
 * Must be called AFTER `config.initialize()` so `config.getHookSystem()`
 * exists. When hooks are disabled in settings, this is a no-op.
 *
 * Registers three hooks, all sourced as Runtime:
 *   1. SessionStart: contributes `BONSAI_GUIDANCE` as additional context.
 *   2. BeforeTool (matcher `context-bonsai-prune`): resolves `from_pattern`
 *      and `to_pattern` to stable message ids against the current transcript
 *      via `resolveBoundary`. Rewrites the tool input with the resolved ids,
 *      or blocks the tool call deterministically if resolution fails.
 *   3. BeforeModel: feeds real token usage + context window into the side
 *      repo's `applyBonsaiBeforeModel`, which adds the gauge reminder and
 *      re-renders any structured placeholder turns.
 */
export function registerBonsaiHooksWithConfig(config: Config): void {
  // `getHookSystem` may be absent on test doubles that don't exercise the
  // hook pipeline. Be defensive so callers don't have to wrap this in a
  // try/catch on every startup path.
  const registry = getHookRegistryOrUndefined(config);
  if (!registry) return;

  registry.registerHook(
    {
      type: HookType.Runtime,
      name: 'context-bonsai-guidance',
      action: (_input: HookInput): Promise<HookOutput> => {
        const output: SessionStartOutput = {
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: BONSAI_GUIDANCE,
          },
        };
        return Promise.resolve(output);
      },
    },
    HookEventName.SessionStart,
    { source: ConfigSource.Runtime },
  );

  registry.registerHook(
    {
      type: HookType.Runtime,
      name: 'context-bonsai-prune-resolver',
      action: (input: HookInput): Promise<HookOutput> => {
        if (!isBeforeToolInput(input)) return Promise.resolve({});
        if (input.tool_name !== BONSAI_TOOLS.prune) {
          return Promise.resolve({});
        }
        return Promise.resolve(resolvePruneBoundary(config, input));
      },
    },
    HookEventName.BeforeTool,
    { matcher: BONSAI_TOOLS.prune, source: ConfigSource.Runtime },
  );

  registry.registerHook(
    {
      type: HookType.Runtime,
      name: 'context-bonsai-request',
      action: (input: HookInput): Promise<HookOutput> => {
        if (!isBeforeModelInput(input)) return Promise.resolve({});
        return Promise.resolve(applyBonsaiToModelRequest(config, input));
      },
    },
    HookEventName.BeforeModel,
    { source: ConfigSource.Runtime },
  );
}

/**
 * Structural narrowing so we do not take an unsafe type assertion from the
 * base `HookInput`. The hook runner guarantees the concrete shape matches the
 * registered event, but we still verify it here to satisfy strict-lint rules
 * and guard against mis-registration regressions.
 */
function isBeforeToolInput(input: HookInput): input is BeforeToolInput {
  const maybe = input as Partial<BeforeToolInput>;
  return (
    typeof maybe.tool_name === 'string' &&
    maybe.tool_input !== undefined &&
    typeof maybe.tool_input === 'object'
  );
}

function isBeforeModelInput(input: HookInput): input is BeforeModelInput {
  const maybe = input as Partial<BeforeModelInput>;
  return (
    maybe.llm_request !== undefined && typeof maybe.llm_request === 'object'
  );
}

// ---------------------------------------------------------------------------
// Hook action implementations (not exported to keep the agent-side surface
// area small; the side repo owns the behavioral contract).
// ---------------------------------------------------------------------------

/**
 * Narrow shape we actually consume off the hook registry. Kept structural
 * (not a cast to the real `HookRegistry`) so test doubles that stub out only
 * `registerHook` still work without implementing the full class surface.
 */
interface RegistryLike {
  registerHook: (
    hookConfig: unknown,
    eventName: unknown,
    options?: unknown,
  ) => void;
}

function hasGetHookSystem(
  c: Config,
): c is Config & { getHookSystem: () => unknown } {
  return (
    'getHookSystem' in c &&
    typeof (c as { getHookSystem?: unknown }).getHookSystem === 'function'
  );
}

interface HookSystemShape {
  getRegistry?: () => unknown;
}

function isHookSystemShape(v: unknown): v is HookSystemShape {
  if (!v || typeof v !== 'object') return false;
  const o = v as HookSystemShape;
  return o.getRegistry === undefined || typeof o.getRegistry === 'function';
}

function isRegistryLike(v: unknown): v is RegistryLike {
  if (!v || typeof v !== 'object') return false;
  const o = v as { registerHook?: unknown };
  return typeof o.registerHook === 'function';
}

function extractRegistry(hookSystem: unknown): RegistryLike | undefined {
  if (!isHookSystemShape(hookSystem)) return undefined;
  if (typeof hookSystem.getRegistry !== 'function') return undefined;
  try {
    const reg = hookSystem.getRegistry();
    return isRegistryLike(reg) ? reg : undefined;
  } catch {
    return undefined;
  }
}

function getHookRegistryOrUndefined(config: Config): RegistryLike | undefined {
  if (!hasGetHookSystem(config)) return undefined;
  let hookSystem: unknown;
  try {
    hookSystem = config.getHookSystem();
  } catch {
    return undefined;
  }
  return extractRegistry(hookSystem);
}

/**
 * Return the string value of `record[key]` if it is a string, otherwise
 * undefined. Keeps the caller free of `typeof` guards and unsafe assertions.
 */
function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = record[key];
  return typeof v === 'string' ? v : undefined;
}

function nonEmptyStringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = stringField(record, key);
  return v && v.length > 0 ? v : undefined;
}

function stringArrayField(
  record: Record<string, unknown>,
  key: string,
): string[] {
  const v = record[key];
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const t of v) {
    if (typeof t === 'string') out.push(t);
  }
  return out;
}

function resolvePruneBoundary(
  config: Config,
  input: BeforeToolInput,
): BeforeToolOutput {
  const args = input.tool_input;
  const fromPattern = stringField(args, 'from_pattern');
  const toPattern = stringField(args, 'to_pattern');
  const summary = stringField(args, 'summary') ?? '';
  const indexTerms = stringArrayField(args, 'index_terms');
  const reason = stringField(args, 'reason');

  if (!fromPattern || !toPattern) {
    return {
      decision: 'block',
      reason:
        'context-bonsai-prune: from_pattern and to_pattern are required and must be non-empty strings.',
    };
  }

  // If the caller already supplied resolved ids, trust them: the host is the
  // single place that does resolution, and a downstream caller may legitimately
  // pass resolved ids (e.g. during retry). The BeforeTool hook still passes
  // them through so the server always sees resolved ids.
  const explicitAnchor = nonEmptyStringField(args, 'anchor_id');
  const explicitEnd = nonEmptyStringField(args, 'range_end_id');

  if (explicitAnchor && explicitEnd) {
    return passThrough(args, explicitAnchor, explicitEnd);
  }

  const transcript = snapshotTranscriptForResolution(config);
  if (!transcript) {
    return {
      decision: 'block',
      reason:
        'context-bonsai-prune: no recorded transcript is available for pattern resolution. ' +
        'Retry after at least one turn has been persisted.',
    };
  }

  const boundary = resolveBoundary(transcript, {
    fromPattern,
    toPattern,
    summary,
    indexTerms,
    ...(reason !== undefined ? { reason } : {}),
  });
  if (!boundary.ok) {
    return {
      decision: 'block',
      reason: `context-bonsai-prune: ${boundary.error}`,
    };
  }

  return passThrough(args, boundary.value.startId, boundary.value.endId);
}

function passThrough(
  original: Record<string, unknown>,
  anchorId: string,
  rangeEndId: string,
): BeforeToolOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'BeforeTool',
      tool_input: {
        ...original,
        anchor_id: anchorId,
        range_end_id: rangeEndId,
      },
    },
  };
}

function applyBonsaiToModelRequest(
  config: Config,
  input: BeforeModelInput,
): BeforeModelOutput {
  const llmRequest = input.llm_request;
  const history: BonsaiTurn[] = llmRequest.messages.map((msg) => {
    const role =
      msg.role === 'model'
        ? 'assistant'
        : msg.role === 'system'
          ? 'system'
          : 'user';
    const text =
      typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
    const envelope = msg.metadata?.['bonsaiPlaceholder'];
    const turn: BonsaiTurn = { role, text };
    if (isBonsaiPlaceholderEnvelope(envelope)) {
      turn.placeholder = envelope;
    }
    return turn;
  });

  const { usedTokens, usableBudget } = readTokenGaugeInputs(config);
  const turnNumber = estimateTurnNumber(config);

  const reqContext: BonsaiRequestContext = {
    turnNumber,
    usedTokens,
    usableBudget,
    history,
  };
  const mutated = applyBonsaiBeforeModel(reqContext);

  const modifiedMessages: LLMRequest['messages'] = mutated.history.map(
    (turn, idx) => {
      const original = llmRequest.messages[idx];
      const role =
        turn.role === 'assistant'
          ? 'model'
          : turn.role === 'system'
            ? 'system'
            : 'user';
      const entry: LLMRequest['messages'][number] = {
        role,
        content: turn.text,
      };
      if (turn.placeholder) {
        entry.metadata = { bonsaiPlaceholder: turn.placeholder };
      } else if (original?.metadata) {
        entry.metadata = { ...original.metadata };
      }
      return entry;
    },
  );

  const modifiedRequest: Partial<LLMRequest> = {
    ...llmRequest,
    messages: modifiedMessages,
  };
  return {
    hookSpecificOutput: {
      hookEventName: 'BeforeModel',
      llm_request: modifiedRequest,
    },
  };
}

interface MaybePlaceholder {
  kind?: unknown;
  anchorId?: unknown;
  rangeEndId?: unknown;
  summary?: unknown;
  indexTerms?: unknown;
  reason?: unknown;
}

function isBonsaiPlaceholderEnvelope(
  v: unknown,
): v is NonNullable<BonsaiTurn['placeholder']> {
  if (!v || typeof v !== 'object') return false;
  const o: MaybePlaceholder = v;
  if (o.kind !== 'context-bonsai-placeholder') return false;
  if (typeof o.anchorId !== 'string' || o.anchorId.length === 0) return false;
  if (typeof o.rangeEndId !== 'string' || o.rangeEndId.length === 0)
    return false;
  if (typeof o.summary !== 'string') return false;
  const terms = o.indexTerms;
  if (!Array.isArray(terms)) return false;
  for (const t of terms) {
    if (typeof t !== 'string') return false;
  }
  if (o.reason !== undefined && typeof o.reason !== 'string') return false;
  return true;
}

/**
 * Build the side-repo `TranscriptMessage[]` view of the live conversation
 * used by the prune-pattern resolver. Per the cross-agent spec's Pattern
 * Matching Contract, `searchText` MUST surface tool-call name, args, and
 * result/output for every searchable message. This is the single producer
 * the BeforeTool prune resolver consumes; if a tool call's data is not in
 * `searchText`, no pattern can ever match it.
 *
 * Exported (instead of being purely internal) so the test slice can assert
 * the full extraction chain reaches the search text. The MCP server is
 * still the only runtime caller in the agent.
 */
export function snapshotTranscriptForResolution(
  config: Config,
): TranscriptMessage[] | undefined {
  const chat = safeGetChatRecordingService(config);
  const conversation = chat?.getConversation();
  if (!conversation || conversation.messages.length === 0) return undefined;
  return conversation.messages.map((m) =>
    buildTranscriptMessageForResolution(m),
  );
}

/**
 * Pure helper that converts one `ChatRecordingMessageLike` into a
 * `TranscriptMessage`. Extracted so tests can drive it directly without
 * needing to construct a full `Config` + `ChatRecordingService` graph.
 */
export function buildTranscriptMessageForResolution(
  m: ChatRecordingMessageLike,
): TranscriptMessage {
  const segments: string[] = [];

  const contentText = flattenPartListForSearch(m.content);
  if (contentText.length > 0) segments.push(contentText);

  if (m.type === 'gemini') {
    for (const tc of m.toolCalls ?? []) {
      const resultText = flattenPartListForSearch(tc.result);
      segments.push(
        `tool:${tc.name}\nargs:${stableSerialize(tc.args)}\nresult:${resultText}`,
      );
    }
  }

  return {
    id: m.id,
    role: m.type === 'gemini' ? 'assistant' : 'user',
    searchText: segments.join('\n'),
    isPruneWrapper: isPruneToolWrapperRecord(m),
  };
}

/**
 * Defensive walker over `PartListUnion`-shaped values that produces the
 * search text for one part list. Per the cross-agent spec, this surfaces:
 *   - plain text (string or `{ text }` parts);
 *   - tool calls (`{ functionCall: { name, args } }`) — `name` plus stable
 *     JSON of args;
 *   - tool responses (`{ functionResponse: { name, response } }`) — `name`
 *     plus stable JSON of the response body.
 *
 * Other object shapes (e.g. `inlineData`) return empty string deliberately.
 * Recursing into arbitrary fields would dump base64 blobs and other
 * non-textual payloads into pattern-matching corpus, which is both noisy
 * and a leak vector. New `Part` variants that need to be searchable must
 * be added here explicitly.
 *
 * Exported for test access.
 */
export function flattenPartListForSearch(parts: unknown): string {
  if (parts === null || parts === undefined) return '';
  if (typeof parts === 'string') return parts;

  if (Array.isArray(parts)) {
    return parts
      .map((p) => flattenPartListForSearch(p))
      .filter((s) => s.length > 0)
      .join('\n');
  }

  if (typeof parts === 'object') {
    const o = parts as {
      text?: unknown;
      functionCall?: unknown;
      functionResponse?: unknown;
    };

    if (typeof o.text === 'string') return o.text;

    if (o.functionCall && typeof o.functionCall === 'object') {
      const fc = o.functionCall as { name?: unknown; args?: unknown };
      const name = typeof fc.name === 'string' ? fc.name : '';
      return `tool:${name}\nargs:${stableSerialize(fc.args)}`;
    }

    if (o.functionResponse && typeof o.functionResponse === 'object') {
      const fr = o.functionResponse as {
        name?: unknown;
        response?: unknown;
      };
      const name = typeof fr.name === 'string' ? fr.name : '';
      return `tool-response:${name}\n${stableSerialize(fr.response)}`;
    }
  }

  return '';
}

interface ChatRecordingToolCallLike {
  name: string;
  args: Record<string, unknown>;
  result?: unknown;
}
interface ChatRecordingMessageLike {
  id: string;
  type: string;
  content: unknown;
  toolCalls?: ChatRecordingToolCallLike[];
}
interface ChatConversationLike {
  messages: ChatRecordingMessageLike[];
}
interface ChatRecordingServiceLike {
  getConversation: () => ChatConversationLike | null;
}

function isChatRecordingServiceLike(v: unknown): v is ChatRecordingServiceLike {
  if (!v || typeof v !== 'object') return false;
  const o = v as { getConversation?: unknown };
  return typeof o.getConversation === 'function';
}

function safeGetChatRecordingService(
  config: Config,
): ChatRecordingServiceLike | undefined {
  try {
    const client = config.getGeminiClient();
    if (!client?.isInitialized?.()) return undefined;
    const svc = client.getChatRecordingService();
    if (!isChatRecordingServiceLike(svc)) return undefined;
    return svc;
  } catch {
    return undefined;
  }
}

function readTokenGaugeInputs(config: Config): {
  usedTokens?: number;
  usableBudget?: number;
} {
  try {
    const client = config.getGeminiClient();
    if (!client?.isInitialized?.()) return {};
    const chat = client.getChat();
    const usedTokens =
      typeof chat?.getLastPromptTokenCount === 'function'
        ? chat.getLastPromptTokenCount()
        : undefined;
    const model = config.getModel();
    const usableBudget = model ? tokenLimit(model) : undefined;
    const result: { usedTokens?: number; usableBudget?: number } = {};
    if (typeof usedTokens === 'number' && usedTokens >= 0) {
      result.usedTokens = usedTokens;
    }
    if (typeof usableBudget === 'number' && usableBudget > 0) {
      result.usableBudget = usableBudget;
    }
    return result;
  } catch {
    return {};
  }
}

function estimateTurnNumber(config: Config): number {
  try {
    const chat = safeGetChatRecordingService(config);
    const conv = chat?.getConversation();
    return conv ? Math.max(1, conv.messages.length) : 1;
  } catch {
    return 1;
  }
}
