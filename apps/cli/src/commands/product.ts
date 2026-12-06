import { readFileSync } from 'node:fs'
import { Command } from 'commander'
import { apiCall } from '../http.js'
import { EXIT_CODE } from '@owngate/core'
import { resolveConnection } from '../connections.js'
import { CliUsageError } from '../errors.js'
import { reportCliFailure } from '../diagnostics.js'

export function createActionCommand(): Command {
  const command = new Command('action').description('提交和查看操作提案与批量提案；批准须在后台完成')
  command.action(() => { command.outputHelp() })
  command.command('propose <connection> <capability>')
    .description('按连接名称或 ID 提交提案')
    .option('--input <json>', 'JSON 输入，类型以能力 schema 为准', '{}')
    .option('-j, --json', '输出 JSON')
    .option('-v, --verbose', '在 stderr 显示技术诊断')
    .action(async (selector: string, capability: string, options: { input: string; verbose?: boolean }) => {
      try {
        if (!capability.trim()) throw new CliUsageError('请指定提案能力。', '用 owngate cap ls <连接> 查看已授权能力。')
        let input: unknown
        try { input = JSON.parse(options.input) }
        catch { throw new CliUsageError('--input 不是有效 JSON。', '用单引号包住 JSON，例如 --input \'{"text":"内容"}\'。') }
        const connection = await resolveConnection(selector)
        console.log(JSON.stringify(await apiCall('/api/proposals', 'POST', { connection_id: connection.id, capability_id: capability, input }), null, 2))
        process.exitCode = EXIT_CODE.needs_approval
      } catch (error) { process.exitCode = reportCliFailure(error, options.verbose) }
    })
  command.command('get <id>')
    .description('查看提案详情')
    .option('-j, --json', '输出 JSON')
    .option('-v, --verbose', '在 stderr 显示技术诊断')
    .action(async (id: string, options: { verbose?: boolean }) => {
      try { console.log(JSON.stringify(await apiCall(`/api/proposals/${encodeURIComponent(id)}`), null, 2)) }
      catch (error) { process.exitCode = reportCliFailure(error, options.verbose) }
    })
  command.command('exec <id>')
    .description('执行已获后台批准的操作提案')
    .option('-j, --json', '输出 JSON')
    .option('-v, --verbose', '在 stderr 显示技术诊断')
    .action(async (id: string, options: { verbose?: boolean }) => {
      try {
        const result = await apiCall(`/api/proposals/${encodeURIComponent(id)}/execute`, 'POST', {}) as { status?: string }
        console.log(JSON.stringify(result, null, 2))
        process.exitCode = result.status === 'executed'
          ? EXIT_CODE.ok
          : result.status === 'unknown_outcome'
            ? EXIT_CODE.unknown_outcome
            : result.status === 'pending' || result.status === 'approved'
              ? EXIT_CODE.needs_approval
              : EXIT_CODE.error
      } catch (error) { process.exitCode = reportCliFailure(error, options.verbose) }
    })
  command.command('batch-propose')
    .description('提交多步批量计划提案（混入 Tier 3 子项时整批直接拒绝）')
    .option('--items <json>', 'JSON 数组：[{"connection_id":"...","capability_id":"...","input":{}}]')
    .option('--file <path>', '从 JSON 文件读取批量子项数组')
    .option('-j, --json', '输出 JSON')
    .option('-v, --verbose', '在 stderr 显示技术诊断')
    .action(async (options: { items?: string; file?: string; verbose?: boolean }) => {
      try {
        const rawSource = options.file ? readFileSync(options.file, 'utf8') : options.items
        if (!rawSource) throw new CliUsageError('请提供 --items <json> 或 --file <path>。', '例如：owngate action batch-propose --items \'[{"connection_id":"c1","capability_id":"cap","input":{}}]\'')
        let parsed: unknown
        try { parsed = JSON.parse(rawSource) }
        catch { throw new CliUsageError('批量操作输入不是有效 JSON。', '请检查 JSON 数组语法。') }
        const items = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
            ? (parsed as { items: unknown[] }).items
            : null
        if (!items || items.length === 0) throw new CliUsageError('批量子项必须为非空数组。', '至少提供 1 条操作子项。')
        console.log(JSON.stringify(await apiCall('/api/batch-proposals', 'POST', { items }), null, 2))
        process.exitCode = EXIT_CODE.needs_approval
      } catch (error) { process.exitCode = reportCliFailure(error, options.verbose) }
    })
  command.command('batch-get <id>')
    .description('查看批量提案详情')
    .option('-j, --json', '输出 JSON')
    .option('-v, --verbose', '在 stderr 显示技术诊断')
    .action(async (id: string, options: { verbose?: boolean }) => {
      try { console.log(JSON.stringify(await apiCall(`/api/batch-proposals/${encodeURIComponent(id)}`), null, 2)) }
      catch (error) { process.exitCode = reportCliFailure(error, options.verbose) }
    })
  command.command('batch-exec <id>')
    .description('按序执行已获后台批准的批量提案')
    .option('-j, --json', '输出 JSON')
    .option('-v, --verbose', '在 stderr 显示技术诊断')
    .action(async (id: string, options: { verbose?: boolean }) => {
      try {
        const result = await apiCall(`/api/batch-proposals/${encodeURIComponent(id)}/execute`, 'POST', {}) as { status?: string }
        console.log(JSON.stringify(result, null, 2))
        process.exitCode = result.status === 'completed'
          ? EXIT_CODE.ok
          : result.status === 'partial'
            ? EXIT_CODE.partial
            : result.status === 'pending' || result.status === 'approved'
              ? EXIT_CODE.needs_approval
              : EXIT_CODE.error
      } catch (error) { process.exitCode = reportCliFailure(error, options.verbose) }
    })
  return command
}

export function createPauseCommand(): Command {
  return new Command('pause')
    .description('紧急暂停全部写操作；恢复须在后台完成')
    .requiredOption('--all-actions', '暂停全部写操作')
    .option('-j, --json', '输出 JSON')
    .option('-v, --verbose', '在 stderr 显示技术诊断')
    .action(async (options: { verbose?: boolean }) => {
      try { console.log(JSON.stringify(await apiCall('/api/actions/pause', 'POST', {}), null, 2)) }
      catch (error) { process.exitCode = reportCliFailure(error, options.verbose) }
    })
}

export const actionCommand = createActionCommand()
