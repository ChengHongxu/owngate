import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { isResultEnvelope, resultEnvelopeSchema } from '../envelope/index.js';
import type { ResultEnvelope } from '../envelope/index.js';
import { taskStatusSchema, taskCancellationSchema } from './task.js';

/** Public task projection; result validation does not replace current access policy. */
export const taskViewSchema = z.object({
  id: z.string(), task_id: z.string(), client_id: z.string(),
  actor_kind: z.enum(['client', 'admin']), actor_id: z.string(),
  connection_id: z.string(), capability_id: z.string(), input: z.unknown(),
  status: taskStatusSchema, created_at: z.string(),
  started_at: z.string().optional(), finished_at: z.string().optional(),
  result: z.custom<ResultEnvelope>(isResultEnvelope).nullable(),
  attempts: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  max_attempts: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  cancellation: taskCancellationSchema.nullable(),
}).strict().superRefine((value, ctx) => {
  if (!Object.hasOwn(value, 'input'))
    ctx.addIssue({ code: 'custom', path: ['input'], message: 'Missing input' });
});

type TaskViewShape = z.infer<typeof taskViewSchema>;
export type TaskView = Omit<TaskViewShape, 'input' | 'started_at' | 'finished_at'> & {
  input: unknown;
  started_at?: string;
  finished_at?: string;
};

export const taskViewJsonSchema: Record<string, unknown> = (() => {
  const schema = zodToJsonSchema(taskViewSchema, { target: 'jsonSchema7', $refStrategy: 'none' });
  const { $id: _id, $schema: _dialect, ...result } = resultEnvelopeSchema;
  return {
    ...schema, $id: 'owngate.task-view/v1',
    required: ['id', 'task_id', 'client_id', 'actor_kind', 'actor_id', 'connection_id',
      'capability_id', 'input', 'status', 'created_at', 'result', 'attempts', 'max_attempts', 'cancellation'],
    properties: { ...('properties' in schema ? schema.properties : {}), result: { anyOf: [{ type: 'null' }, result] } },
  };
})();
