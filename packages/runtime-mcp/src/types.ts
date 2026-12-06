export interface McpToolAnnotations {
  title?: string | undefined;
  readOnlyHint?: boolean | undefined;
  destructiveHint?: boolean | undefined;
  idempotentHint?: boolean | undefined;
  openWorldHint?: boolean | undefined;
}

export interface McpDiscoveredTool {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations | undefined;
  /** SHA-256 of canonical({ name, title, description, inputSchema, annotations }) */
  definition_digest: string;
}

export interface McpHttpConnectionConfig {
  mode: 'http';
  url: string;
  transport?: 'streamable_http' | 'sse' | undefined;
  headers?: Record<string, string> | undefined;
  timeout_ms?: number | undefined;
}

export interface McpStdioConnectionConfig {
  mode: 'stdio';
  command: string;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  cwd?: string | undefined;
  timeout_ms?: number | undefined;
  sandbox?: 'auto' | 'bwrap' | 'none' | undefined;
}

export type McpConnectionConfig = McpHttpConnectionConfig | McpStdioConnectionConfig;

export interface McpToolCallResult {
  isError: boolean;
  content: unknown;
  structuredContent?: Record<string, unknown> | undefined;
}

export interface McpStdioListRequest {
  connection_id: string;
  command: string;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  cwd?: string | undefined;
  timeout_ms?: number | undefined;
  sandbox?: 'auto' | 'bwrap' | 'none' | undefined;
}

export interface McpStdioCallRequest extends McpStdioListRequest {
  tool_name: string;
  arguments: Record<string, unknown>;
}

export interface McpStdioCloseRequest {
  connection_id: string;
}

export interface McpRuntimeStatus {
  ok: boolean;
  stdio_available: boolean;
  bwrap_available: boolean;
  prlimit_available: boolean;
  active_sessions: number;
}
