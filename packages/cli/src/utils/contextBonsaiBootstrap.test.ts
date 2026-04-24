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
