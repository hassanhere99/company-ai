import { z } from 'zod';

/**
 * Input schemas of the MCP tools, defined once. The MCP servers register them (so the server
 * validates every call) and the API uses the same schemas to check the model's arguments before it
 * calls a tool.
 *
 * Two shapes per write tool:
 * - `<Tool>ArgsSchema`: what the MODEL supplies. The model never sees an idempotency key.
 * - `<Tool>InputSchema`: what goes over the wire. Args plus `idempotencyKey`, which the API adds
 *   (it uses the id of the human's approval).
 */

export const IdempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .describe('Unique id of this attempt. Calling again with the same key returns the first result.');

const isCalendarDate = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

/** A calendar date as YYYY-MM-DD ("2026-12-25"). */
export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date written as YYYY-MM-DD')
  .refine(isCalendarDate, 'must be a real calendar date');

export const LEAVE_TYPES = ['annual', 'sick', 'casual'] as const;
export const LeaveTypeSchema = z.enum(LEAVE_TYPES);
export type LeaveType = z.infer<typeof LeaveTypeSchema>;

export const TICKET_PRIORITIES = ['low', 'medium', 'high'] as const;
export const TicketPrioritySchema = z.enum(TICKET_PRIORITIES);
export type TicketPriority = z.infer<typeof TicketPrioritySchema>;

// ---- HR ----

export const GetLeaveBalanceArgsSchema = z.object({});

export const ApplyLeaveArgsSchema = z.object({
  startDate: IsoDateSchema.describe('First day of leave, YYYY-MM-DD'),
  endDate: IsoDateSchema.describe('Last day of leave, YYYY-MM-DD (same as startDate for one day)'),
  type: LeaveTypeSchema.describe('annual, sick or casual'),
  reason: z.string().trim().min(1).max(500).describe('Short reason for the leave'),
});
export const ApplyLeaveInputSchema = ApplyLeaveArgsSchema.extend({
  idempotencyKey: IdempotencyKeySchema,
});
export type ApplyLeaveInput = z.infer<typeof ApplyLeaveInputSchema>;

export const GetSalaryArgsSchema = z.object({
  employeeEmail: z.email().describe('Work email of the employee, e.g. sara.khan@acme.test'),
});

/** Your own salary: no arguments, because the server knows who you are from your token. */
export const GetMySalaryArgsSchema = z.object({});

// ---- Jira ----

export const CreateTicketArgsSchema = z.object({
  summary: z.string().trim().min(1).max(120).describe('One-line title of the ticket'),
  description: z.string().trim().min(1).max(2000).describe('What is wrong or needed'),
  priority: TicketPrioritySchema.describe('low, medium or high'),
});
export const CreateTicketInputSchema = CreateTicketArgsSchema.extend({
  idempotencyKey: IdempotencyKeySchema,
});
export type CreateTicketInput = z.infer<typeof CreateTicketInputSchema>;

export const ListMyTicketsArgsSchema = z.object({});

// ---- Slack ----

export const PostMessageArgsSchema = z.object({
  channel: z
    .string()
    .regex(/^#?[a-z0-9][a-z0-9_-]{0,39}$/, 'must be a channel name such as #general')
    .describe('Channel name, e.g. #general'),
  text: z.string().trim().min(1).max(2000).describe('The message text'),
});
export const PostMessageInputSchema = PostMessageArgsSchema.extend({
  idempotencyKey: IdempotencyKeySchema,
});
export type PostMessageInput = z.infer<typeof PostMessageInputSchema>;

/**
 * What the model supplies for each tool, keyed by the name the API shows the model
 * (`<server>.<tool>`). The API validates against this before calling.
 */
export const MCP_TOOL_ARGS = {
  'hr.get_leave_balance': GetLeaveBalanceArgsSchema,
  'hr.apply_leave': ApplyLeaveArgsSchema,
  'hr.get_salary': GetSalaryArgsSchema,
  'hr.get_my_salary': GetMySalaryArgsSchema,
  'jira.create_ticket': CreateTicketArgsSchema,
  'jira.list_my_tickets': ListMyTicketsArgsSchema,
  'slack.post_message': PostMessageArgsSchema,
} as const;

/**
 * An MCP server marks a refusal (as opposed to any other tool error) by putting this key and value
 * in the error result's `_meta`. The API reads it to audit the call as "denied by the server".
 */
export const ERROR_KIND_META_KEY = 'acme/error';
export const FORBIDDEN_KIND = 'forbidden';
