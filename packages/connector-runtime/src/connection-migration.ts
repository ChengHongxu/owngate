import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/** Host-generated maintenance records; authorization and snapshot checks remain host responsibilities. */
export const connectionMigrationPlanSchema = z.object({
  planId: z.string(), digest: z.string().regex(/^[a-f0-9]{64}$/), expires_at: z.string(),
  connection_id: z.string(), source_connector_id: z.string(), target_connector_id: z.string(),
  plugin_id: z.string(), release_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export const connectionMigrationResultSchema = z.object({
  connection_id: z.string(), source_connector_id: z.string(), target_connector_id: z.string(),
  updated_at: z.string(), paused: z.literal(true),
}).strict();
export const connectionMigrationPlanJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(connectionMigrationPlanSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.connection-migration-plan/v1',
};
export const connectionMigrationResultJsonSchema: Record<string, unknown> = {
  ...zodToJsonSchema(connectionMigrationResultSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  $id: 'owngate.connection-migration-result/v1',
};
export type ConnectionMigrationPlan = z.infer<typeof connectionMigrationPlanSchema>;
export type ConnectionMigrationResult = z.infer<typeof connectionMigrationResultSchema>;
