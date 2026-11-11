import { Command } from 'commander';
import { apiCall } from '../http.js';
import { resolveConnection } from '../connections.js';
import { reportCliFailure } from '../diagnostics.js';
import { loadCapabilities } from './cap.js';
import { durationMs } from './task.js';
import { CliUsageError } from '../errors.js';

const call = (command: Record<string, unknown>) =>
  apiCall('/api/domains', 'POST', command);
export async function waitForOperation(
  id: string,
  waitMs: number,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const result = (await call({
      action: 'status',
      operation_id: id,
    })) as Record<string, unknown>;
    if (
      !['pending', 'running', 'reconciling'].includes(
        String(result['state']),
      ) ||
      Date.now() >= deadline
    )
      return result;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now()))),
    );
  }
}
function object(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new CliUsageError(
      '输入必须是 JSON 对象。',
      '例如 --input \'{"text":"你好"}\'',
    );
  return value as Record<string, unknown>;
}
function action(run: (...args: any[]) => Promise<unknown>) {
  return async (...args: any[]) => {
    try {
      console.log(JSON.stringify(await run(...args), null, 2));
    } catch (error) {
      process.exitCode = reportCliFailure(error);
    }
  };
}
export function gatewayCommands(): Command[] {
  const subscription = new Command('subscription').description(
    '基于已有连接创建和管理 RSS / Atom 订阅',
  );
  subscription
    .command('add <connection>')
    .requiredOption('--label <name>', '订阅名称')
    .option('--every <seconds>', '同步间隔（秒）', '300')
    .option('--contains <text>', '关键词')
    .option('--author <name>', '作者')
    .option('--config <json>', '来源参数覆盖', '{}')
    .action(
      action(async (selector, opts) => {
        const c = await resolveConnection(selector);
        const interval = Number(opts.every) * 1000;
        if (!Number.isSafeInteger(interval) || interval < 1000)
          throw new CliUsageError('同步间隔至少为 1 秒。', '例如 --every 300');
        return call({
          action: 'subscribe',
          connection_id: c.id,
          connector_id: c.connector_id,
          label: opts.label,
          interval_ms: interval,
          config: object(opts.config),
          ...(opts.contains ? { contains: opts.contains } : {}),
          ...(opts.author ? { author: opts.author } : {}),
        });
      }),
    );
  subscription.command('combine')
    .description('将多个连接及能力聚合到一个订阅')
    .requiredOption('--label <name>', '订阅名称')
    .requiredOption('--sources <json>', '来源数组，每项包含 connection（连接名或 ID）、operation、config')
    .option('--every <seconds>', '同步间隔（秒）', '300')
    .action(action(async (opts) => {
      const input: unknown = JSON.parse(opts.sources);
      if (!Array.isArray(input) || !input.length) throw new CliUsageError('sources 必须是非空数组。', `例如 --sources '[{"connection":"ZH","operation":"feed.list","config":{"source":"recommended"}}]'`);
      const seconds = Number(opts.every);
      if (!Number.isSafeInteger(seconds) || seconds < 1) throw new CliUsageError('同步间隔必须为正整数秒。', '例如 --every 300。');
      const sources = await Promise.all(input.map(async value => {
        if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value.connection ?? value.connection_id) !== 'string' || (value.operation !== undefined && typeof value.operation !== 'string') || (value.config !== undefined && (!value.config || typeof value.config !== 'object' || Array.isArray(value.config))))
          throw new CliUsageError('每个来源须包含连接名称或 ID，config 须为 JSON 对象。', '使用 subscription combine --help 查看格式。');
        const c = await resolveConnection(value.connection ?? value.connection_id);
        return { connection_id: c.id, connector_id: c.connector_id, ...(value.operation ? { operation: value.operation } : {}), config: value.config ?? {} };
      }));
      return call({ action: 'subscribe', label: opts.label, sources, interval_ms: seconds * 1000 });
    }));
  subscription.command('ls [connection]').action(
    action(async (selector) => {
      const c = selector ? await resolveConnection(selector) : undefined;
      return (await call({ action: 'list', ...(c ? { connection_id: c.id } : {}) }) as Array<{kind:string}>).filter(r=>r.kind==='subscription');
    }),
  );
  subscription
    .command('feed <id>')
    .description('生成独立 Feed 凭证（输出包含秘密）')
    .action(action((id) => call({ action: 'feed_token', resource_id: id })));
  subscription.command('read <id>').action(action(id=>call({action:'read',resource_id:id})));
  subscription.command('edit <id>').requiredOption('--patch <json>','修改名称、筛选或同步间隔').action(action((id,opts)=>call({action:'update_subscription',resource_id:id,patch:object(opts.patch)})));
  subscription.command('delete <id>').description('删除订阅并使其全部 Feed 链接失效').action(action(id=>call({action:'delete_subscription',resource_id:id})));
  subscription
    .command('revoke-feed <token-id>')
    .action(action((id) => call({ action: 'revoke_feed', token_id: id })));
  subscription
    .command('pause <id>')
    .action(
      action((id) =>
        call({ action: 'enable', resource_id: id, enabled: false }),
      ),
    );
  subscription
    .command('resume <id>')
    .action(
      action((id) =>
        call({ action: 'enable', resource_id: id, enabled: true }),
      ),
    );
  const invoke = new Command('call')
    .description('按连接声明调用能力；返回持久操作与上下文 ID')
    .argument('<connection>', '连接名称或 ID')
    .argument('<capability>', '通过 cap ls / show 发现的能力名称')
    .option('--input <json>', '能力输入', '{}')
    .option('--key <key>', '有副作用时必填；稳定幂等键，不确定时不可换键重发')
    .option('--resource <id>', '继续已有执行上下文；省略时由能力契约建立上下文')
    .option('--wait <duration>', '最多等待多久', '30s')
    .option('--async', '只提交，不等待结果')
    .action(action(async (selector, capabilityId, opts) => {
      const input = object(opts.input);
      const wait = durationMs(opts.wait);
      const connection = await resolveConnection(selector);
      const capability = (await loadCapabilities(connection)).find(c => c.id === capabilityId);
      if (!capability) throw new CliUsageError('连接未授权此能力。', '运行 owngate cap ls <连接> 查看能力。');
      if (capability.effect !== 'read' && !opts.key) throw new CliUsageError('此能力需要 --key。', '同一次请求始终使用相同的幂等键。');
      if (capability.execution?.mode !== 'durable') {
        if (opts.resource) throw new CliUsageError('此能力未声明持久上下文。', '运行 owngate cap show 查看契约。');
        if (capability.kind !== 'query' || capability.effect !== 'read') throw new CliUsageError('此能力需要人工审批。', '使用 owngate action propose 提交具体操作。');
        return apiCall('/api/invoke', 'POST', { connection_id: connection.id, capability_id: capability.id, input });
      }
      const ticket = await call({ action: 'invoke', connection_id: connection.id, connector_id: connection.connector_id,
        operation: capability.id, input, ...(opts.key ? { request_key: opts.key } : {}), ...(opts.resource ? { resource_id: opts.resource } : {}) }) as { id: string; resource_id: string };
      if (opts.async) { process.exitCode = 4; return ticket; }
      let result: Record<string, unknown>;
      try { result = await waitForOperation(ticket.id, wait); }
      catch (error) {
        // Submission was accepted. Preserve its identity; never submit again on a polling failure.
        console.error(error instanceof Error ? error.message : '读取操作状态失败');
        process.exitCode = 4;
        return ticket;
      }
      process.exitCode = result['state'] === 'success' ? 0 : ['pending', 'running', 'reconciling'].includes(String(result['state'])) ? 4 : result['state'] === 'unknown' ? 9 : 1;
      return { ...result, resource_id: ticket.resource_id };
    }));
  const resource = new Command('resource').description('读取能力执行上下文和持久事件');
  resource.command('ls [connection]').action(action(async selector => {
    const connection = selector ? await resolveConnection(selector) : undefined;
    return call({ action: 'list', ...(connection ? { connection_id: connection.id } : {}) });
  }));
  resource.command('read <id>').action(action(id => call({ action: 'read', resource_id: id })));
  resource.command('events <id>').option('--after <cursor>', '持久事件游标', '0').action(action((id, opts) => {
    const after = Number(opts.after);
    if (!Number.isSafeInteger(after) || after < 0) throw new CliUsageError('游标必须为非负整数。', '例如 --after 0');
    return call({ action: 'events', resource_id: id, after });
  }));
  const operation = new Command('operation').description(
    '查看、取消和核对持久操作',
  );
  operation
    .command('get <id>')
    .action(action((id) => call({ action: 'status', operation_id: id })));
  for (const verb of ['cancel', 'reconcile', 'retry'])
    operation
      .command(`${verb} <id>`)
      .action(action((id) => call({ action: verb, operation_id: id })));
  return [subscription, invoke, resource, operation];
}
