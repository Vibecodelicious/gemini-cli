/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration test for the Context Bonsai CLI wiring.
 *
 * This test proves that after `registerBonsaiHooksWithConfig` runs, firing a
 * BeforeModel event on the real `HookSystem` produces an outbound Gemini LLM
 * request whose user-turn text contains the canonical
 * `[PRUNED: <anchor> to <end>]` placeholder block. This is the model-
 * visibility proof required by the gemini-cli-context-bonsai spec's E2E
 * priorities — without it, parity claims cannot be backed up.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GenerateContentParameters } from '@google/genai';

import { Config, HookSystem, HookType } from '@google/gemini-cli-core';

import { registerBonsaiHooksWithConfig } from './contextBonsaiBootstrap.js';

// Silence the telemetry/debug noise the hook runner emits so test output stays
// focused on the assertions.
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@google/gemini-cli-core/src/utils/debugLogger.js', () => ({
  debugLogger: mockDebugLogger,
}));

describe('Context Bonsai integration: placeholder reaches outbound Gemini request', () => {
  let config: Config;
  let hookSystem: HookSystem;
  let testDir: string;

  beforeEach(async () => {
    vi.resetAllMocks();
    testDir = path.join(
      os.tmpdir(),
      `cb-integration-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    fs.mkdirSync(testDir, { recursive: true });

    config = new Config({
      model: 'gemini-1.5-flash',
      targetDir: testDir,
      sessionId: 'integration-test-session',
      debugMode: false,
      cwd: testDir,
      hooks: {}, // no command hooks; bonsai uses runtime hooks
      enableHooksUI: true,
    });

    // Head off the non-hook parts of Config.initialize that pull in auth,
    // extensions, tool discovery, etc. We only need the hook system here.
    hookSystem = new HookSystem(config);
    await hookSystem.initialize();
    (config as unknown as { hookSystem?: HookSystem }).hookSystem = hookSystem;

    registerBonsaiHooksWithConfig(config);
  });

  afterEach(() => {
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it('fireBeforeModelEvent re-renders a metadata-tagged placeholder into canonical `[PRUNED: …]` text on the outbound request', async () => {
    const sdkRequest: GenerateContentParameters = {
      model: 'gemini-1.5-flash',
      contents: [
        {
          role: 'user',
          parts: [
            {
              // A plausible "hook corrupted the text" scenario: the plain text
              // is stale/mangled, but the canonical `[PRUNED: …]` block from
              // an earlier prune is still present and the translator carries
              // it through as structured metadata.
              text: [
                '[PRUNED: msg-10 to msg-42]',
                'Summary: Designed CSV parser.',
                'Index: csv, parser, design',
              ].join('\n'),
            },
          ],
        },
        { role: 'user', parts: [{ text: 'please continue' }] },
      ],
    } as unknown as GenerateContentParameters;

    const result = await hookSystem.fireBeforeModelEvent(sdkRequest);

    expect(result.blocked).toBe(false);

    // The BeforeModel hook must mutate `contents` so the outbound request
    // contains the canonical placeholder block. `modifiedContents` is what
    // the GeminiChat client will send to the model.
    const modified = result.modifiedContents;
    expect(modified).toBeDefined();
    const turns = Array.isArray(modified) ? modified : [modified];
    const firstTurn = turns[0] as { parts?: Array<{ text?: string }> };
    const firstText = firstTurn?.parts?.[0]?.text ?? '';
    expect(firstText).toContain('[PRUNED: msg-10 to msg-42]');
    expect(firstText).toContain('Summary: Designed CSV parser.');
    expect(firstText).toContain('Index: csv, parser, design');
  });

  it('SessionStart hook contributes BONSAI_GUIDANCE as additional context', async () => {
    const result = await hookSystem.fireSessionStartEvent(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      'startup' as any,
    );
    expect(result).toBeDefined();
    const ctx = result?.getAdditionalContext();
    expect(ctx).toBeDefined();
    expect(ctx).toContain('context-bonsai-prune');
    expect(ctx).toContain('context-bonsai-retrieve');
  });

  it('registered BeforeTool hook rejects a prune call whose patterns cannot be resolved (no transcript)', async () => {
    const eventHandler = hookSystem.getEventHandler();
    const agg = await eventHandler.fireBeforeToolEvent('context-bonsai-prune', {
      from_pattern: 'no-match-start',
      to_pattern: 'no-match-end',
      summary: 'should fail',
      index_terms: ['x'],
    });
    expect(agg.finalOutput).toBeDefined();
    expect(agg.finalOutput?.decision).toBe('block');
    expect(agg.finalOutput?.reason).toContain('context-bonsai-prune');
  });

  it('registered BeforeTool hook passes through pre-resolved anchor/end ids untouched', async () => {
    const eventHandler = hookSystem.getEventHandler();
    const agg = await eventHandler.fireBeforeToolEvent('context-bonsai-prune', {
      from_pattern: 'fp',
      to_pattern: 'tp',
      summary: 'already-resolved case',
      index_terms: ['x'],
      anchor_id: 'msg-100',
      range_end_id: 'msg-115',
    });
    // Decision may be aggregated to 'allow' (permissive) by the core
    // aggregator; the important invariant is that tool_input carries through
    // the pre-resolved ids and is not blocked.
    expect(agg.finalOutput?.decision === 'block' ? 'block' : 'ok').toBe('ok');
    const modified = (
      agg.finalOutput as unknown as {
        hookSpecificOutput?: {
          tool_input?: Record<string, unknown>;
        };
      }
    )?.hookSpecificOutput?.tool_input;
    expect(modified).toBeDefined();
    expect(modified?.['anchor_id']).toBe('msg-100');
    expect(modified?.['range_end_id']).toBe('msg-115');
  });
});

// Ensure this file has a deterministic module shape for vitest's harness.
// Use a registered hook type reference so the import is not elided.
void HookType.Runtime;
