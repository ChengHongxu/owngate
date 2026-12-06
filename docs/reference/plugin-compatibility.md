# 插件宿主兼容性

本文描述 `owngate.plugin/v1` 清单的宿主契约、OwnGate 与插件 SDK 版本范围和归档代码运行时要求。清单、签名及安装 API 见[插件契约](plugin-contract.md)，打包与安装操作见[插件指南](../guides/plugins.md)。

## 宿主契约

源文件和 `.ogp` 归档清单均接受可选的顶层 `host` 对象：

```yaml
host:
  contract: owngate.plugin-host/v1
```

| 字段 | 类型 | 约束 |
|---|---|---|
| `host` | object | 可选；存在时必须是对象，只接受 `contract` |
| `host.contract` | string | 必填；当前唯一支持值为 `owngate.plugin-host/v1` |

该值表示版本化插件宿主契约，与插件发行版 `version`、OwnGate 软件版本及 `apiVersion` 分开。它不是 SemVer 范围；在 `host.contract` 中填写 `^1.0.0`、`>=0.1.5` 或未知契约版本均被拒绝。OwnGate 软件版本要求使用下文的 `engines.owngate`。顶层 `requires` 和插件间 `dependencies` 不受支持。

省略 `host` 时，清单仍按当前 v1 schema 校验。显式声明契约不会放宽字段、认证、能力或隔离限制，不会绕过 browser 工作器就绪检查或使 remote 运行时可激活，也不保证部署环境可以建立代码沙箱。

`compilePlugin` 和 `compilePluginBundle` 在编译连接器定义前校验宿主要求，不导入包内入口。归档中的清单受发行文件摘要和签名覆盖；更改兼容性要求会改变发行摘要。源文件的规范摘要也包含 `host` 和 `engines`。

`@owngate/connector-runtime` 导出 `pluginHostRequirementSchema`、`pluginHostRequirementJsonSchema`、`PluginHostRequirement` 和 `validatePluginHostRequirement`。TypeScript 类型和 draft-07 JSON Schema 从同一个严格 Zod 对象生成，JSON Schema 标识为 `owngate.plugin-host/v1`；编译器通过校验函数使用该 Zod schema。此对象只接受必填的精确 `contract` 字符串，拒绝额外字段且不填充默认值。顶层 `host` 的可选性由清单编译器处理；单独校验宿主要求时，undefined 和 null 均无效。此 schema 仅描述宿主要求对象，完整插件清单仍由编译器校验。

## OwnGate 软件版本

源文件和两种归档清单形式均接受可选的顶层 `engines` 对象，可与 `host` 同时声明：

```yaml
host:
  contract: owngate.plugin-host/v1
engines:
  owngate: '>=0.1.5 <0.2.0'
  sdk: '^0.1.5'
```

| 字段 | 类型 | 约束 |
|---|---|---|
| `engines` | object | 可选；存在时接受必填的 `owngate` 和可选的 `sdk`，拒绝空对象、`null` 及额外字段 |
| `engines.owngate` | string | 1–200 字符，无首尾空白，必须为 node-semver 接受的版本范围 |
| `engines.sdk` | string | 可选；同样的范围约束，表示宿主支持的插件 SDK 契约版本；省略时不施加 SDK 范围要求 |

范围支持比较符、交集、`||`、`^`、`~`、通配符和完整版本。例如，`^0.1.5` 接受 `0.1.9`，不接受 `0.2.0`；`>=0.1.5 <1.0.0 || ^2.0.0` 表示两个可接受区间。构建标记不影响版本优先级。预发布版本沿用 node-semver 默认规则：声明 `*` 或普通稳定版本范围不会自动接纳预发布版本；范围中显式包含同一主、次、修订版本的预发布比较条件才可接纳相应预发布版本。省略 `engines` 表示不施加软件版本范围要求，不补写默认范围。

编译器检查范围语法，打包机的软件版本不必满足该范围。服务端在读取发行版时，用自身 `package.json` 的版本及宿主 SDK 导出的 `PLUGIN_SDK_VERSION`（当前 `0.1.5`）计算兼容性；两者不来自插件或用户连接配置。声明 `sdk` 时，两项范围必须同时满足。SDK 范围描述宿主支持的 SDK 契约，不检查作者打包时使用的依赖版本，不下载 SDK 或解析依赖。SDK 打包测试核对该常量与实际包版本一致。目录元数据、已安装发行版和计划的 `plugin.engines` 保留声明；安装预览显示兼容版本要求。兼容性不授予执行、网络、凭据或客户端权限。

`@owngate/connector-runtime` 导出 `pluginEnginesSchema`、`pluginEnginesJsonSchema`、`PluginEngines`、`validatePluginEngines` 和 `pluginEnginesCompatible`。Zod 与同源 draft-07 JSON Schema（标识 `owngate.plugin-engines/v1`）校验对象结构、长度、首尾空白及额外字段；`validatePluginEngines` 另校验范围语法，两个编译器均调用此函数。`pluginEnginesCompatible(engines, hostVersion, sdkVersion?)` 校验两个完整版本并判断范围；第三个参数默认使用 `PLUGIN_SDK_VERSION`；结构 schema 单独通过不表示范围有效或当前宿主兼容。

## 归档代码运行时要求

外部连接器声明的 `runtime` 只接受 `name`、`entrypoint`、code 专用 `requires`、`config` 和 browser 专用 `browser`。以下是代码运行时示例：

```yaml
apiVersion: owngate.plugin/v1
id: example/library
name: 示例资料库
version: 1.0.0
host:
  contract: owngate.plugin-host/v1
engines:
  owngate: '>=0.1.5 <0.2.0'
  sdk: '^0.1.5'
connectors:
  - id: library
    manifest: connectors/library.yaml
    runtime:
      name: code
      entrypoint: dist/adapter.mjs
      requires: [http]
```

该清单引用的连接器定义和入口必须存在于归档中。连接器身份、版本及入口路径仍遵守[归档契约](plugin-contract.md#22-归档连接器-runtime-声明)。

| 字段或值 | 约束 |
|---|---|
| `runtime.requires` | 可选数组；仅 `code` 运行时接受；最多一项 |
| `http` | 要求隔离执行器提供 `context.http.request` broker |
| `[]` 或省略 | 不声明额外 broker 要求；不撤销宿主的请求授权规则 |

未知值、重复项、非数组、`null` 和未支持的嵌套字段在编译时失败。http/browser/remote 的 `requires` 即使为空数组也被拒绝。受限内嵌 `connector` 继续使用字符串 `runtime`，不接受 `requires`。

`http` 要求指向 SDK 已有的 HTTP broker，不是网络权限声明。声明该要求的连接器必须具有连接器级 `http` 配置，否则归档编译失败；省略要求或声明 `[]` 的 code 连接器可不配置 HTTP。此一致性检查不导入或执行包入口，也不证明当前宿主的隔离执行器可用。每次请求仍须经过宿主的目标、方法、认证和能力授权。浏览器 broker 通过 `runtime.browser` 的逐能力授权声明，不使用 `requires`，详见[浏览器运行时契约](plugin-contract.md#7-browser-plugin-broker-协议l1-l3)。SDK 版本范围通过 `engines.sdk` 声明。当前没有 Node 版本、操作系统、任意软件包依赖、storage 或 events 的要求字段，也不解析插件间依赖或自动安装依赖。

## 校验结果

| 情况 | 结果 |
|---|---|
| 支持的 `host.contract` | 继续正常清单编译；归档编译结果保留 `host` |
| 缺失或未知的显式 `host.contract` | 拒绝编译 |
| `host`、`engines` 或 `runtime` 中包含未知字段 | 拒绝编译 |
| `engines.owngate` 或 `engines.sdk` 范围语法无效 | 拒绝编译 |
| 所有声明范围满足当前 OwnGate 与宿主 SDK 版本，或省略 `engines` | 继续检查运行时、能力选择和许可 |
| 任一合法范围不满足对应的当前 OwnGate 或宿主 SDK 版本 | 整个发行版的 `runtime.available` 为 false，原因以 `HOST_INCOMPATIBLE` 开头，预览能力均为不可选择；可空选择预览，不能选择能力或激活 |
| 合法代码 `requires`，且要求的 HTTP 配置存在 | 归档编译结果保留经校验的要求 |
| code 声明 `requires: ['http']` 但连接器缺少 `http` 配置 | 拒绝归档编译，不生成安装计划 |
| 未支持或不适用于该运行时的要求 | 拒绝编译 |
| code 隔离探测失败或 browser 工作器未报告就绪 | 归档可预览但不能选择能力或激活，报告 `RUNTIME_UNAVAILABLE`；不回退宿主进程 |

归档完整性验证与兼容性编译是不同层次。`verifyPluginPackage` 只验证包结构、发行文件和信任；`compilePluginBundle` 执行上述清单和范围语法校验，不依赖打包机的 OwnGate 版本。单独通过包签名或编译不表示当前宿主兼容。

安装预览 `POST /admin/plugin-plans` 对源文件的无效声明返回 HTTP 400、`PLUGIN_INVALID`；对签名有效但声明无效的归档返回 HTTP 400、`PLUGIN_ARCHIVE_INVALID`。这些失败响应不含 `planId`，不会安装发行版、注册连接器或调用上游。

合法但不满足当前版本的发行版可用空能力选择生成 HTTP 200 预览，响应保留 `plugin.engines` 并说明不可用原因。非空能力选择和应用安装计划返回 HTTP 409、`RUNTIME_UNAVAILABLE`，错误原因包含 `HOST_INCOMPATIBLE`。该前缀是兼容性原因，不是另一个 API 错误码。应用安装、替换、升级、回滚和启用时均重新校验目标要求；失败保留原发行版与安装数据。

启动恢复时，若发行内容、信任、摘要、连接器组和安装许可有效，仅 OwnGate、宿主 SDK 版本或运行时环境不兼容，则保留整组安装状态、能力选择、许可及发行内容，不注册已安装连接器入口。原先 active 的发行版报告不可用，原先 disabled 的发行版仍保持停用；兼容环境重启后重新检查并恢复原状态。归档、信任、清单、摘要、组完整性或许可校验失败仍进入 `quarantined`。通过开发调试目录显式加载的本地包同样执行该版本检查（包括 HTTP 连接器）；`remote` 声明当前不可执行。版本或隔离条件暂不满足时，查询能力显示 `unavailable` 并由宿主准入拒绝，原始声明及连接的持久能力状态不改写。兼容环境恢复后，原探测结果重新生效；原有管理员停用及账号不支持限制仍保留。已安装连接器暂未注册时，启动恢复同样保留原能力观察，待有效声明恢复后再规范化。
