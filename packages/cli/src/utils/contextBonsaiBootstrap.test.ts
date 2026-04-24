/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import process from 'node:process';

import { MCPServerConfig } from '@google/gemini-cli-core';
import { CONTEXT_BONSAI_MCP_SERVER_NAME as CORE_CONTEXT_BONSAI_MCP_SERVER_NAME } from '@google/gemini-cli-core/src/tools/mcp-client-manager.js';

import {
  buildBonsaiMcpServerConfig,
  CONTEXT_BONSAI_MCP_SERVER_NAME,
  extendAllowedMcpServersForBonsai,
  injectBonsaiMcpServer,
} from './contextBonsaiBootstrap.js';

describe('contextBonsaiBootstrap', () => {
  it('exposes the canonical bonsai server name', () => {
    expect(CONTEXT_BONSAI_MCP_SERVER_NAME).toBe('context-bonsai');
  });

  it('matches the core-side bonsai server name (the two literals must stay in sync)', () => {
    expect(CONTEXT_BONSAI_MCP_SERVER_NAME).toBe(
      CORE_CONTEXT_BONSAI_MCP_SERVER_NAME,
    );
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

  describe('extendAllowedMcpServersForBonsai', () => {
    it('returns undefined when input is undefined', () => {
      expect(extendAllowedMcpServersForBonsai(undefined)).toBeUndefined();
    });

    it('returns input unchanged when empty (no allowlist active)', () => {
      expect(extendAllowedMcpServersForBonsai([])).toEqual([]);
    });

    it('appends bonsai when an allowlist is active', () => {
      expect(extendAllowedMcpServersForBonsai(['a', 'b'])).toEqual([
        'a',
        'b',
        'context-bonsai',
      ]);
    });

    it('does not double-append when already present', () => {
      expect(extendAllowedMcpServersForBonsai(['a', 'context-bonsai'])).toEqual(
        ['a', 'context-bonsai'],
      );
    });
  });
});
