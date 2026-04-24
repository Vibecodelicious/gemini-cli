/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Structured-history seam for the hook translator.
 *
 * The hook pipeline normally flattens each turn to plain text so hooks can
 * manipulate request history without pulling in multimodal content types.
 * That flattening is lossy for structured envelopes that must round-trip
 * unchanged to the model — notably the Context Bonsai archive placeholder,
 * which is authoritative across agent implementations.
 *
 * This module keeps the seam bonsai-agnostic at the type level: it defines a
 * well-known metadata key (`bonsaiPlaceholder`) whose shape matches the
 * Context Bonsai spec, and it exposes a narrow parse/render pair so the
 * translator can:
 *
 *   - Populate `messages[i].metadata.bonsaiPlaceholder` when incoming SDK
 *     content already contains a canonical `[PRUNED: ... to ...]` block, so
 *     downstream hooks can see the structured envelope instead of only text.
 *   - Re-render canonical text from that metadata on the reverse translation
 *     so the outbound Gemini request always carries the exact canonical form
 *     regardless of what a hook did to the plain-text `content`.
 *
 * The shape here intentionally mirrors `BonsaiPlaceholder` in
 * `gemini-cli_context_bonsai/src/placeholder.ts`. Core cannot depend on that
 * package (it's a CLI-only `file:` dep), so the shape is duplicated. The two
 * definitions MUST stay in sync.
 */

/**
 * Canonical structured representation of a Context Bonsai archive placeholder
 * as seen by the hook translator. Matches the side-repo `BonsaiPlaceholder`.
 */
export interface StructuredBonsaiPlaceholder {
  readonly kind: 'context-bonsai-placeholder';
  readonly anchorId: string;
  readonly rangeEndId: string;
  readonly summary: string;
  readonly indexTerms: readonly string[];
  readonly reason?: string;
}

/** Well-known metadata key under which the placeholder envelope is carried. */
export const BONSAI_PLACEHOLDER_METADATA_KEY = 'bonsaiPlaceholder';

/**
 * Narrow intermediate shape used by the type guard below. Matches the field
 * names of `StructuredBonsaiPlaceholder` but accepts `unknown` per-field so
 * the guard body can discriminate without unsafe assertions.
 */
interface MaybeStructuredBonsaiPlaceholder {
  kind?: unknown;
  anchorId?: unknown;
  rangeEndId?: unknown;
  summary?: unknown;
  indexTerms?: unknown;
  reason?: unknown;
}

function isStringField(v: unknown): v is string {
  return typeof v === 'string';
}

/**
 * Type guard: narrows an unknown value to a structured placeholder envelope.
 */
export function isStructuredBonsaiPlaceholder(
  v: unknown,
): v is StructuredBonsaiPlaceholder {
  if (!v || typeof v !== 'object') return false;
  const o: MaybeStructuredBonsaiPlaceholder = v;
  if (o.kind !== 'context-bonsai-placeholder') return false;
  if (!isStringField(o.anchorId) || o.anchorId.length === 0) return false;
  if (!isStringField(o.rangeEndId) || o.rangeEndId.length === 0) return false;
  if (!isStringField(o.summary)) return false;
  const terms = o.indexTerms;
  if (!Array.isArray(terms)) return false;
  for (const t of terms) {
    if (!isStringField(t)) return false;
  }
  if (o.reason !== undefined && !isStringField(o.reason)) return false;
  return true;
}

/**
 * Render a placeholder envelope to its canonical plain-text form.
 */
export function renderStructuredBonsaiPlaceholder(
  p: StructuredBonsaiPlaceholder,
): string {
  const indexLine = p.indexTerms.join(', ');
  const body = [
    `[PRUNED: ${p.anchorId} to ${p.rangeEndId}]`,
    `Summary: ${p.summary}`,
    `Index: ${indexLine}`,
  ];
  if (p.reason && p.reason.trim().length > 0) {
    body.push(`Reason: ${p.reason}`);
  }
  return body.join('\n');
}

/**
 * Parse a canonical placeholder block out of a plain-text message body.
 *
 * Matches the exact shape produced by `renderStructuredBonsaiPlaceholder`.
 * Returns undefined when no placeholder is found (the common case).
 */
export function parseStructuredBonsaiPlaceholder(
  text: string,
): StructuredBonsaiPlaceholder | undefined {
  if (!text.includes('[PRUNED:')) return undefined;
  const match = text.match(
    /\[PRUNED: ([^\]]+?) to ([^\]]+?)\]\nSummary: (.+?)\nIndex: (.+?)(?:\nReason: (.+?))?(?:\n|$)/s,
  );
  if (!match) return undefined;
  const [, anchorId, rangeEndId, summary, indexLine, reason] = match;
  if (!anchorId || !rangeEndId || summary === undefined) return undefined;
  const indexTerms =
    indexLine === undefined
      ? []
      : indexLine
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
  const envelope: StructuredBonsaiPlaceholder = {
    kind: 'context-bonsai-placeholder',
    anchorId: anchorId.trim(),
    rangeEndId: rangeEndId.trim(),
    summary: summary.trim(),
    indexTerms,
    ...(reason !== undefined ? { reason: reason.trim() } : {}),
  };
  return envelope;
}
