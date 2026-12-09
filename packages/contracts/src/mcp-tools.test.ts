import { describe, expect, it } from 'vitest';
import {
  ApplyLeaveArgsSchema,
  ApplyLeaveInputSchema,
  MCP_TOOL_ARGS,
  PostMessageArgsSchema,
} from './index.js';

const good = { startDate: '2026-12-25', endDate: '2026-12-27', type: 'annual', reason: 'family' };

describe('MCP tool schemas', () => {
  it('accepts well-formed leave arguments, without an idempotency key', () => {
    expect(ApplyLeaveArgsSchema.safeParse(good).success).toBe(true);
  });

  it('requires the idempotency key on the wire shape only', () => {
    expect(ApplyLeaveInputSchema.safeParse(good).success).toBe(false);
    expect(ApplyLeaveInputSchema.safeParse({ ...good, idempotencyKey: 'abcdefgh' }).success).toBe(
      true,
    );
  });

  it.each([
    ['not a date', { startDate: '25 Dec' }],
    ['impossible date', { startDate: '2026-02-30' }],
    ['unknown type', { type: 'holiday' }],
    ['empty reason', { reason: '   ' }],
  ])('rejects %s', (_name, patch) => {
    expect(ApplyLeaveArgsSchema.safeParse({ ...good, ...patch }).success).toBe(false);
  });

  it('checks Slack channel names', () => {
    expect(PostMessageArgsSchema.safeParse({ channel: '#general', text: 'hi' }).success).toBe(true);
    expect(PostMessageArgsSchema.safeParse({ channel: 'Gen eral', text: 'hi' }).success).toBe(
      false,
    );
  });

  it('names every tool as <server>.<tool>', () => {
    for (const name of Object.keys(MCP_TOOL_ARGS)) expect(name).toMatch(/^[a-z]+\.[a-z_]+$/);
  });
});
