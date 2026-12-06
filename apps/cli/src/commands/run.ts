import { Command } from 'commander'
import pc from 'picocolors'
import { EXIT_CODE, USAGE_EXIT_CODE, isResultEnvelope, taskTicketSchema } from '@owngate/core'
import type { ResultEnvelope, Task } from '@owngate/core'
import { apiCall, ApiError } from '../http.js'
import { resolveConnection } from '../connections.js'
import { loadCapabilities } from './cap.js'
import { durationMs, taskExitCode, waitForTask } from './task.js'
import { reportCapabilityError, reportCliFailure } from '../diagnostics.js'
import { CliResponseError, CliUsageError } from '../errors.js'
import { parseJsonInput } from '../json-input.js'

interface RunOptions {
  input?: string
  param: string[]
  async?: boolean
  wait: string | boolean
  cache: boolean
  resourceId?: string
  requestKey?: string
  json?: boolean
  verbose?: boolean
}

function envelopeExitCode(envelope: ResultEnvelope): number {
  return envelope.error?.code === 'INVALID_PARAMS' ? USAGE_EXIT_CODE : EXIT_CODE[envelope.status]
}

export function createRunCommand(): Command {
  return new Command('run')
    .description('统一调用连接能力；支持同步读、异步任务与持久上下文')
    .argument('[connection-or-capability]', '连接名称或 ID；省略连接时填写能力名称')
    .argument('[capability]', '通过 owngate cap ls / show 发现的能力 ID')
    .option('--input <json>', '能力 JSON 输入；对象输入可用 --param 覆盖字段')
    .option('-p, --param <k=v>', '输入参数，可重复；数字、布尔值等按 JSON 类型解析', (value, previous: string[]) => [...previous, value], [] as string[])
    .option('--async', '提交任务后立即返回票据，不等待结果')
    .option('--wait [duration]', '等待异步或持久任务的最长时长，例如 30s、2m', '30s')
    .option('--no-cache', '跳过查询缓存')
    .option('--resource-id <id>', '继续已有持久执行上下文；省略时由能力契约建立上下文')
    .option('--request-key <key>', '持久写操作必填；稳定幂等键，不确定时不可换键重发')
    .option('-j, --json', '输出完整 JSON 结果（非终端默认）')
    .option('-v, --verbose', '在 stderr 显示技术诊断')
    .addHelpText('after', '\n示例：\n  owngate run <connection-id> <capability-id>\n  owngate run <connection-id> <capability-id> --input \'{"key":"value"}\'\n  owngate run <connection-id> <capability-id> --async\n  owngate run <connection-id> <capability-id> --wait 2m --no-cache\n  owngate run <connection-id> <capability-id> --resource-id <resource-id> --request-key <key>\n  owngate cap show <connection-id> <capability-id>  # 查看参数与契约\n')
    .action(async (connectionSelector: string | undefined, capabilityId: string | undefined, options: RunOptions) => {
      let input: unknown = Object.create(null) as Record<string, unknown>
      let waitMs: number
      try {
        waitMs = typeof options.wait === 'string' ? durationMs(options.wait) : 30_000
        if (capabilityId === undefined) { capabilityId = connectionSelector; connectionSelector = undefined }
        if (!capabilityId?.trim()) {
          throw new CliUsageError('请指定要调用的能力。', '运行 owngate cap ls 查看能力，或用 owngate run --help 查看示例。')
        }
        if (options.input !== undefined) {
          const parsed = parseJsonInput(options.input)
          input = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? Object.assign(Object.create(null) as Record<string, unknown>, parsed)
            : parsed
        }
        if (options.param.length && (typeof input !== 'object' || input === null || Array.isArray(input))) {
          throw new CliUsageError('--param 要求对象输入。', '提供 JSON 对象，或移除字段覆盖选项。')
        }
        const fields = input as Record<string, unknown>
        for (const param of options.param) {
          const eq = param.indexOf('=')
          if (eq <= 0) throw new CliUsageError('--param 的格式应为 参数名=值。', '例如 -p limit=10；用 owngate cap show 查看参数。')
          const raw = param.slice(eq + 1)
          let value: unknown = raw
          try { value = parseJsonInput(raw) }
          catch (error) {
            if (!(error instanceof SyntaxError)) throw error
          }
          fields[param.slice(0, eq)] = value
        }
      } catch (error) {
        process.exitCode = reportCliFailure(
          error instanceof SyntaxError
            ? new CliUsageError('--input 不是有效 JSON。', '用单引号包住 JSON，例如 --input \'{"key":"value"}\'。')
            : error,
          options.verbose,
        )
        return
      }

      try {
        const connection = await resolveConnection(connectionSelector)
        const capability = (await loadCapabilities(connection)).find((c) => c.id === capabilityId)
        if (!capability) {
          throw new CliUsageError('连接未授权此能力。', '运行 owngate cap ls <连接> 查看能力。')
        }
        const durable = capability.execution?.mode === 'durable'
        if (durable) {
          if (capability.effect !== 'read' && !options.requestKey) {
            throw new CliUsageError('此能力需要 --request-key。', '同一次请求始终使用相同的幂等键。')
          }
        } else {
          if (options.resourceId) {
            throw new CliUsageError('此能力未声明持久上下文。', '运行 owngate cap show 查看契约。')
          }
          if (capability.kind !== 'query' || capability.effect !== 'read') {
            throw new CliUsageError('此能力需要人工审批。', '使用 owngate action propose 提交具体操作。')
          }
        }

        const body = {
          connection_id: connection.id,
          capability_id: capability.id,
          input,
          ...(!options.cache ? { no_cache: true } : {}),
          ...(options.requestKey ? { request_key: options.requestKey } : {}),
          ...(options.resourceId ? { resource_id: options.resourceId } : {}),
        }

        if (options.async) {
          const accepted = await apiCall('/api/tasks', 'POST', body)
          console.log(JSON.stringify(accepted, null, 2))
          process.exitCode = EXIT_CODE.pending
          return
        }

        let response: unknown
        let asyncAccepted = false
        try {
          response = await apiCall('/api/invoke', 'POST', body, {
            preferAsync: true,
            onResponse: (http) => { asyncAccepted = http.status === 202 },
          })
        } catch (error) {
          if (!(error instanceof ApiError) || !isResultEnvelope(error.body)) throw error
          response = error.body
        }

        const parsedTicket = (asyncAccepted || durable) ? taskTicketSchema.safeParse(response) : undefined
        if (parsedTicket?.success) {
          const ticket = parsedTicket.data
          let task: Task | undefined
          try { task = await waitForTask(ticket.task_id, waitMs) }
          catch (error) {
            // Submission was accepted. Preserve its identity; never resubmit on a polling failure.
            console.log(JSON.stringify(ticket, null, 2))
            const failure = reportCliFailure(error, options.verbose)
            process.exitCode = failure === 1 ? EXIT_CODE.pending : failure
            return
          }
          if (!task || ['pending', 'running'].includes(task.status)) {
            console.log(JSON.stringify(ticket, null, 2))
            process.exitCode = EXIT_CODE.pending
            return
          }
          console.log(JSON.stringify({ ...task, ...(ticket.resource_id ? { resource_id: ticket.resource_id } : {}) }, null, 2))
          process.exitCode = taskExitCode(task)
          return
        }

        if (!isResultEnvelope(response)) {
          throw new CliResponseError('服务器未返回有效的结果或任务票据。', '检查服务端版本与连接状态，再读取已有任务状态。')
        }
        const envelope = response
        if (options.json || !process.stdout.isTTY) {
          console.log(JSON.stringify(envelope, null, 2))
          if (envelope.error) reportCapabilityError(envelope.error, options.verbose)
          process.exitCode = envelopeExitCode(envelope)
          return
        }
        const color = envelope.outcome === 'success' ? pc.green : envelope.outcome === 'partial' ? pc.yellow : pc.red
        console.log(`${envelope.source.connection_label} · ${envelope.source.capability_id} · ${color(envelope.outcome === 'success' ? '已完成' : envelope.outcome === 'partial' ? '部分完成' : '失败')}`)
        console.log(`查询时间 ${envelope.queried_at} · 数据时间 ${envelope.data_time ?? '未知'}${envelope.cache ? ` · ${envelope.cache.hit ? '缓存命中' : '实时查询'}` : ''}`)
        for (const warning of envelope.warnings) console.error(pc.yellow(`提示：${warning}`))
        if (envelope.error) reportCapabilityError(envelope.error, options.verbose)
        if (envelope.data !== null) console.log(JSON.stringify(envelope.data, null, 2))
        process.exitCode = envelopeExitCode(envelope)
      } catch (error) {
        process.exitCode = reportCliFailure(error, options.verbose)
      }
    })
}
