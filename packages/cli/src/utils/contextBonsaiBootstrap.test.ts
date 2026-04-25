/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import process from 'node:process';

import {
  CONTEXT_BONSAI_MCP_SERVER_NAME,
  MCPServerConfig,
} from '@google/gemini-cli-core';

import {
  buildBonsaiMcpServerConfig,
  buildTranscriptMessageForResolution,
  flattenPartListForSearch,
  injectBonsaiMcpServer,
  registerBonsaiHooksWithConfig,
} from './contextBonsaiBootstrap.js';

describe('contextBonsaiBootstrap', () => {
  it('re-exports the canonical bonsai server name from core', () => {
    expect(CONTEXT_BONSAI_MCP_SERVER_NAME).toBe('context-bonsai');
  });

  describe('buildBonsaiMcpServerConfig', () => {
    it('returns an MCPServerConfig with process.execPath + server path', () => {
      const cfg = buildBonsaiMcpServerConfig({
        baseDir: '/tmp/foo',
        sessionId: 'abc-123',
      });
      expect(cfg).toBeInstanceOf(MCPServerConfig);
      expect(cfg.command).toBe(process.execPath);
      expect(cfg.args).toBeDefined();
      expect(cfg.args?.[0]).toMatch(/mcp-server\.(m?js)$/);
      expect(cfg.env).toEqual({
        CONTEXT_BONSAI_BASE_DIR: '/tmp/foo',
        CONTEXT_BONSAI_SESSION_ID: 'abc-123',
      });
      expect(cfg.trust).toBe(true);
    });
  });

  describe('injectBonsaiMcpServer', () => {
    it('adds the bonsai entry when absent', () => {
      const next = injectBonsaiMcpServer(undefined, {
        baseDir: '/tmp/foo',
        sessionId: 's-1',
      });
      expect(Object.keys(next)).toEqual(['context-bonsai']);
    });

    it('preserves existing mcpServers', () => {
      const existing = { 'other-server': new MCPServerConfig('x') };
      const next = injectBonsaiMcpServer(existing, {
        baseDir: '/tmp/foo',
        sessionId: 's-1',
      });
      expect(Object.keys(next).sort()).toEqual(
        ['context-bonsai', 'other-server'].sort(),
      );
    });

    it('does not overwrite a user-supplied bonsai entry', () => {
      const userSupplied = new MCPServerConfig('custom-cmd');
      const next = injectBonsaiMcpServer(
        { 'context-bonsai': userSupplied },
        { baseDir: '/tmp/foo', sessionId: 's-1' },
      );
      expect(next['context-bonsai']).toBe(userSupplied);
    });
  });

  describe('buildTranscriptMessageForResolution', () => {
    it('surfaces gemini message tool-call name, args, and result content in searchText', () => {
      const out = buildTranscriptMessageForResolution({
        id: 'm1',
        type: 'gemini',
        content: [],
        toolCalls: [
          {
            name: 'read_file',
            args: { absolute_path: '/x' },
            result: [{ text: 'content' }],
          },
        ],
      });
      expect(out.role).toBe('assistant');
      expect(out.searchText).toContain('tool:read_file');
      expect(out.searchText).toContain('"absolute_path":"/x"');
      expect(out.searchText).toContain('content');
    });

    it('surfaces MCP-prefixed tool names verbatim so they can be pattern-matched', () => {
      const out = buildTranscriptMessageForResolution({
        id: 'm2',
        type: 'gemini',
        content: [],
        toolCalls: [
          {
            name: 'mcp_context-bonsai_context-bonsai-prune',
            args: { from_pattern: 'a', to_pattern: 'b' },
          },
        ],
      });
      expect(out.searchText).toContain(
        'mcp_context-bonsai_context-bonsai-prune',
      );
    });

    it('surfaces user functionResponse parts so error bodies are searchable', () => {
      const out = buildTranscriptMessageForResolution({
        id: 'm3',
        type: 'user',
        content: [
          {
            functionResponse: {
              name: 'context-bonsai-prune',
              response: { output: 'err: bad pattern' },
            },
          },
        ],
      });
      expect(out.role).toBe('user');
      expect(out.searchText).toContain('bad pattern');
      expect(out.searchText).toContain('tool-response:context-bonsai-prune');
    });

    it('does not crash when result is null or undefined and emits an empty result segment', () => {
      const baseTc = {
        name: 'noop',
        args: { k: 1 },
      };
      const withNull = buildTranscriptMessageForResolution({
        id: 'mNull',
        type: 'gemini',
        content: [],
        toolCalls: [{ ...baseTc, result: null }],
      });
      const withUndef = buildTranscriptMessageForResolution({
        id: 'mUndef',
        type: 'gemini',
        content: [],
        toolCalls: [{ ...baseTc }],
      });
      expect(withNull.searchText).toContain('tool:noop');
      expect(withNull.searchText).toMatch(/result:\s*$/m);
      expect(withUndef.searchText).toContain('tool:noop');
      expect(withUndef.searchText).toMatch(/result:\s*$/m);
    });

    it('flags a gemini message containing a prune-tool wrapper call with isPruneWrapper: true', () => {
      const out = buildTranscriptMessageForResolution({
        id: 'mWrap',
        type: 'gemini',
        content: [],
        toolCalls: [
          {
            name: 'mcp_context-bonsai_context-bonsai-prune',
            args: { from_pattern: 'a', to_pattern: 'b' },
          },
        ],
      });
      expect(out.isPruneWrapper).toBe(true);
    });

    it('does not flag non-prune tool calls as wrappers', () => {
      const out = buildTranscriptMessageForResolution({
        id: 'mNoWrap',
        type: 'gemini',
        content: [],
        toolCalls: [
          {
            name: 'read_file',
            args: { absolute_path: '/x' },
          },
        ],
      });
      expect(out.isPruneWrapper).toBe(false);
    });

    it('produces identical searchText regardless of args key order (stable serialization)', () => {
      const a = buildTranscriptMessageForResolution({
        id: 'a',
        type: 'gemini',
        content: [],
        toolCalls: [
          {
            name: 'edit',
            args: { file: 'x', mode: 'w', count: 3 },
          },
        ],
      });
      const b = buildTranscriptMessageForResolution({
        id: 'a',
        type: 'gemini',
        content: [],
        toolCalls: [
          {
            name: 'edit',
            args: { count: 3, mode: 'w', file: 'x' },
          },
        ],
      });
      expect(a.searchText).toBe(b.searchText);
    });
  });

  describe('flattenPartListForSearch', () => {
    it('returns empty string for null and undefined', () => {
      expect(flattenPartListForSearch(null)).toBe('');
      expect(flattenPartListForSearch(undefined)).toBe('');
    });

    it('returns string inputs as-is', () => {
      expect(flattenPartListForSearch('hello')).toBe('hello');
    });

    it('joins array entries with newlines and skips empty segments', () => {
      expect(flattenPartListForSearch([{ text: 'a' }, {}, { text: 'b' }])).toBe(
        'a\nb',
      );
    });

    it('returns empty string for unknown object shapes (no recursion into arbitrary fields)', () => {
      expect(
        flattenPartListForSearch({ inlineData: { mimeType: 'image/png' } }),
      ).toBe('');
    });
  });

  describe('registerBonsaiHooksWithConfig', () => {
    it('is a no-op when the config has no hook system', () => {
      const config = {
        getHookSystem: () => undefined,
      } as unknown as Parameters<typeof registerBonsaiHooksWithConfig>[0];
      expect(() => registerBonsaiHooksWithConfig(config)).not.toThrow();
    });

    it('registers SessionStart, BeforeTool, and BeforeModel hooks when a hook system is present', () => {
      const registerHook = vi.fn();
      const config = {
        getHookSystem: () => ({
          getRegistry: () => ({ registerHook }),
        }),
      } as unknown as Parameters<typeof registerBonsaiHooksWithConfig>[0];

      registerBonsaiHooksWithConfig(config);

      expect(registerHook).toHaveBeenCalledTimes(3);
      const eventNames = registerHook.mock.calls.map(
        (call: unknown[]) => call[1],
      );
      expect(eventNames).toContain('SessionStart');
      expect(eventNames).toContain('BeforeTool');
      expect(eventNames).toContain('BeforeModel');
    });
  });
});
