import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ResultEnvelope } from '../envelope/index.js';

export const taskStatusSchema = z.enum([
  'pending', 'running', 'success', 'partial', 'failed', 'cancelled', 'unknown_outcome',
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;
export const taskStatusJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(taskStatusSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.task-status/v1',
};

/** Acceptance receipt. Pending describes submission, not the operation's current state. */
export const taskTicketSchema = z.object({
  task_id: z.string().min(1),
  status: z.literal('pending'),
  resource_id: z.string().min(1).optional(),
}).strict();
export type TaskTicket = z.infer<typeof taskTicketSchema>;
export const taskTicketJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(taskTicketSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.task-ticket/v1',
};

/** Local cancellation does not confirm that the upstream operation stopped. */
export const taskCancellationSchema = z.object({
  state: z.enum(['cancelled_before_send', 'cancelled_local']),
  remote_confirmed: z.literal(false),
  may_continue_remote: z.boolean(),
}).strict();
export type TaskCancellation = z.infer<typeof taskCancellationSchema>;
export const taskCancellationJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(taskCancellationSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.task-cancellation/v1',
};

export interface Task {
  id: string;
  client_id: string;
  connection_id: string;
  capability_id: string;
  input: unknown;
  status: TaskStatus;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  result?: ResultEnvelope | null;
  attempts?: number;
  max_attempts?: number;
  cancellation?: TaskCancellation | null;
}

export type { TaskView } from './task-view.js';

/** Public task observations; encrypted storage columns are not part of this contract. */
export const taskEventSchema = z.object({
  id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  task_id: z.string(),
  event: z.string(),
  detail: z.unknown(),
  at: z.string(),
  source: z.object({
    plugin: z.object({ plugin_id: z.string(), release_digest: z.string() }).strict().optional(),
  }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  if (!Object.hasOwn(value, 'detail'))
    ctx.addIssue({ code: 'custom', path: ['detail'], message: 'Missing detail' });
});
export const taskEventJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(taskEventSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.task-event/v1',
  required: ['id', 'task_id', 'event', 'detail', 'at'],
};
type TaskEventShape = z.infer<typeof taskEventSchema>;
export type TaskEvent = Omit<TaskEventShape, 'detail' | 'source'> & {
  detail: unknown;
  source?: Pick<ResultEnvelope['source'], 'plugin'>;
};
