import { Command } from 'commander';
import { apiCall } from '../http.js';
import { resolveConnection } from '../connections.js';
import { reportCliFailure } from '../diagnostics.js';
import { CliUsageError } from '../errors.js';

const call = (command: Record<string, unknown>) =>
  apiCall('/api/domains', 'POST', command);

function object(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CliUsageError(
      '输入必须是有效的 JSON 对象。',
      '例如 --config \'{"limit":20}\'',
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliUsageError(
      '输入必须是 JSON 对象。',
      '例如 --config \'{"limit":20}\'',
    );
  }
  return value as Record<string, unknown>;
}

/** Parse `<connection>` or `<connection>:<capability>`, preserving explicit id:/name:/connector: prefixes. */
export function parseConnectionCapability(spec: string): { connection: string; capability?: string } {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new CliUsageError(
      '来源不能为空。',
      '格式为 <connection-id>:<capability-id> 或 <connection-id>。',
    );
  }
  const explicitPrefix = ['id:', 'name:', 'connector:'].find((prefix) => trimmed.startsWith(prefix));
  const searchStart = explicitPrefix ? explicitPrefix.length : 0;
  const separator = trimmed.lastIndexOf(':');
  if (separator < searchStart) {
    return { connection: trimmed };
  }
  const connection = trimmed.slice(0, separator).trim();
  const capability = trimmed.slice(separator + 1).trim();
  if (!connection || !capability || (explicitPrefix && connection === explicitPrefix)) {
    throw new CliUsageError(
      `来源 ${JSON.stringify(spec)} 格式无效。`,
      '请使用 <connection-id>:<capability-id> 格式。',
    );
  }
  return { connection, capability };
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
    '基于已有连接的能力创建和管理 RSS / Atom 订阅',
  );
  subscription.action(() => { subscription.outputHelp(); });

  subscription
    .command('create <connection>')
    .description('基于单个连接能力创建订阅；支持 <connection-id>:<capability-id> 或 --capability')
    .requiredOption('--label <name>', '订阅名称')
    .option('--capability <id>', '要订阅的能力 ID（通过 owngate cap ls 查看）')
    .option('--description <text>', '订阅描述')
    .option('--every <seconds>', '同步间隔（秒）', '300')
    .option('--contains <text>', '关键词过滤')
    .option('--author <name>', '作者过滤')
    .option('--config <json>', '来源能力参数覆盖', '{}')
    .addHelpText(
      'after',
      '\n示例：\n  owngate subscription create <connection-id> --capability <capability-id> --label <name>\n  owngate subscription create <connection-id>:<capability-id> --label <name> --every 300\n',
    )
    .action(
      action(async (selector: string, opts: {
        label: string;
        capability?: string;
        description?: string;
        every: string;
        contains?: string;
        author?: string;
        config: string;
      }) => {
        const parsed = parseConnectionCapability(selector);
        const explicitCapability = opts.capability?.trim();
        if (opts.capability !== undefined && !explicitCapability) {
          throw new CliUsageError('--capability 不能为空。', '填写通过 owngate cap ls 发现的能力 ID。');
        }
        if (explicitCapability && parsed.capability && explicitCapability !== parsed.capability) {
          throw new CliUsageError(
            '不能同时指定不同的 --capability 与 <connection-id>:<capability-id> 后缀。',
            '只保留其中一种能力声明。',
          );
        }
        const capabilityId = explicitCapability ?? parsed.capability;
        const seconds = Number(opts.every);
        if (!Number.isSafeInteger(seconds) || seconds < 1) {
          throw new CliUsageError('同步间隔必须为正整数秒。', '例如 --every 300。');
        }
        const config = object(opts.config);
        const c = await resolveConnection(parsed.connection);
        return call({
          action: 'subscribe',
          sources: [{
            connection_id: c.id,
            connector_id: c.connector_id,
            ...(capabilityId ? { operation: capabilityId } : {}),
            config,
          }],
          label: opts.label,
          ...(opts.description ? { description: opts.description } : {}),
          interval_ms: seconds * 1000,
          ...(opts.contains ? { contains: opts.contains } : {}),
          ...(opts.author ? { author: opts.author } : {}),
        });
      }),
    );

  subscription
    .command('combine [sources...]')
    .description('将多个连接能力聚合到一个订阅；支持 <connection-id>:<capability-id> 参数或 --sources JSON')
    .requiredOption('--label <name>', '订阅名称')
    .option('--sources <json>', '来源 JSON 数组，每项可为 "<connection-id>:<capability-id>" 或对象')
    .option('--description <text>', '订阅描述')
    .option('--every <seconds>', '同步间隔（秒）', '300')
    .option('--contains <text>', '关键词过滤')
    .option('--author <name>', '作者过滤')
    .addHelpText(
      'after',
      '\n示例：\n  owngate subscription combine --label <name> <connection-id>:<capability-id> <connection-id>:<capability-id>\n  owngate subscription combine --label <name> --sources \'[{"connection":"<connection-id>","capability":"<capability-id>","config":{}}]\'\n',
    )
    .action(
      action(async (positionalSources: string[], opts: {
        label: string;
        sources?: string;
        description?: string;
        every: string;
        contains?: string;
        author?: string;
      }) => {
        if (positionalSources.length > 0 && opts.sources !== undefined) {
          throw new CliUsageError(
            '位置参数与 --sources 不能同时使用。',
            '使用 <connection-id>:<capability-id> 列表或 --sources JSON 数组其中一种。',
          );
        }
        const seconds = Number(opts.every);
        if (!Number.isSafeInteger(seconds) || seconds < 1) {
          throw new CliUsageError('同步间隔必须为正整数秒。', '例如 --every 300。');
        }
        let rawItems: unknown[];
        if (opts.sources !== undefined) {
          let parsed: unknown;
          try { parsed = JSON.parse(opts.sources); }
          catch {
            throw new CliUsageError(
              '--sources 不是有效 JSON。',
              '例如 --sources \'[{"connection":"<connection-id>","capability":"<capability-id>","config":{}}]\'',
            );
          }
          if (!Array.isArray(parsed) || !parsed.length) {
            throw new CliUsageError(
              'sources 必须是非空数组。',
              '例如 --sources \'[{"connection":"<connection-id>","capability":"<capability-id>","config":{}}]\'',
            );
          }
          rawItems = parsed;
        } else {
          if (!positionalSources.length) {
            throw new CliUsageError(
              '请提供至少一个订阅来源。',
              '例如 owngate subscription combine --label <name> <connection-id>:<capability-id> 或 --sources \'[{"connection":"<connection-id>","capability":"<capability-id>"}]\'',
            );
          }
          rawItems = positionalSources;
        }

        const sources = await Promise.all(
          rawItems.map(async (value) => {
            if (typeof value === 'string') {
              const parsed = parseConnectionCapability(value);
              const c = await resolveConnection(parsed.connection);
              return {
                connection_id: c.id,
                connector_id: c.connector_id,
                ...(parsed.capability ? { operation: parsed.capability } : {}),
                config: {},
              };
            }
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
              throw new CliUsageError(
                '每个来源须为 "<connection-id>:<capability-id>" 或 JSON 对象。',
                '使用 subscription combine --help 查看格式。',
              );
            }
            const item = value as Record<string, unknown>;
            const rawConn = item['connection'] ?? item['connection_id'];
            if (typeof rawConn !== 'string' || !rawConn.trim()) {
              throw new CliUsageError(
                '每个来源须包含连接名称或 ID。',
                '使用 subscription combine --help 查看格式。',
              );
            }
            const rawOp = item['operation'] ?? item['capability_id'] ?? item['capability'];
            if (rawOp !== undefined && (typeof rawOp !== 'string' || !rawOp.trim())) {
              throw new CliUsageError(
                '来源能力 ID 必须是非空字符串。',
                '使用 subscription combine --help 查看格式。',
              );
            }
            if (
              item['config'] !== undefined &&
              (!item['config'] || typeof item['config'] !== 'object' || Array.isArray(item['config']))
            ) {
              throw new CliUsageError(
                '每个来源的 config 须为 JSON 对象。',
                '使用 subscription combine --help 查看格式。',
              );
            }
            const parsed = parseConnectionCapability(rawConn);
            const operation = (rawOp as string | undefined) ?? parsed.capability;
            if (rawOp && parsed.capability && rawOp !== parsed.capability) {
              throw new CliUsageError(
                '来源中不能同时指定不同的能力名称。',
                '使用 subscription combine --help 查看格式。',
              );
            }
            const c = await resolveConnection(parsed.connection);
            return {
              connection_id: c.id,
              connector_id: c.connector_id,
              ...(operation ? { operation } : {}),
              config: (item['config'] as Record<string, unknown> | undefined) ?? {},
            };
          }),
        );

        return call({
          action: 'subscribe',
          label: opts.label,
          ...(opts.description ? { description: opts.description } : {}),
          sources,
          interval_ms: seconds * 1000,
          ...(opts.contains ? { contains: opts.contains } : {}),
          ...(opts.author ? { author: opts.author } : {}),
        });
      }),
    );

  subscription.command('ls [connection]').action(
    action(async (selector) => {
      const c = selector ? await resolveConnection(selector) : undefined;
      return (
        (await call({
          action: 'list',
          ...(c ? { connection_id: c.id } : {}),
        })) as Array<{ kind: string }>
      ).filter((r) => r.kind === 'subscription');
    }),
  );
  subscription
    .command('feed <id>')
    .description('生成独立 Feed 凭证（输出包含秘密）')
    .action(action((id) => call({ action: 'feed_token', resource_id: id })));
  subscription
    .command('read <id>')
    .action(action((id) => call({ action: 'read', resource_id: id })));
  subscription
    .command('edit <id>')
    .requiredOption('--patch <json>', '修改名称、筛选、同步间隔或来源')
    .action(
      action((id, opts) =>
        call({
          action: 'update_subscription',
          resource_id: id,
          patch: object(opts.patch),
        }),
      ),
    );
  subscription
    .command('delete <id>')
    .description('删除订阅并使其全部 Feed 链接失效')
    .action(
      action((id) => call({ action: 'delete_subscription', resource_id: id })),
    );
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

  const resource = new Command('resource').description(
    '读取能力执行上下文和持久事件',
  );
  resource.command('ls [connection]').action(
    action(async (selector) => {
      const connection = selector ? await resolveConnection(selector) : undefined;
      return call({
        action: 'list',
        ...(connection ? { connection_id: connection.id } : {}),
      });
    }),
  );
  resource
    .command('read <id>')
    .action(action((id) => call({ action: 'read', resource_id: id })));
  resource
    .command('events <id>')
    .option('--after <cursor>', '持久事件游标', '0')
    .action(
      action((id, opts) => {
        const after = Number(opts.after);
        if (!Number.isSafeInteger(after) || after < 0)
          throw new CliUsageError('游标必须为非负整数。', '例如 --after 0');
        return call({ action: 'events', resource_id: id, after });
      }),
    );

  return [subscription, resource];
}
