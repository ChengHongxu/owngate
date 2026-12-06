# 通用连接器参考

`json-object.mjs` 是可直接加载的最小可信连接器。它向操作员配置的真实 HTTP endpoint 发起 GET，返回该接口的 JSON 对象，不内置示例数据。不要把它当成通用网页解析器。

```sh
OWNGATE_DOMAIN_CONNECTORS_DIR="$PWD/connectors/reference" \
  node apps/server/dist/main.js
```

先构建项目并配置主密钥、数据库路径。通过管理 API 创建绑定 `json-object` 的连接，明确允许 endpoint、设置凭据、授予资源权限，再创建 asset 并提交 `snapshot`。完整操作见[领域使用指南](../../docs/guides/domain-resources.md)。

内置协议参考实现由 [references.ts](../../packages/connector-runtime/src/domains/references.ts) 统一装配。WordPress 与 JSON Feed 的协议实现分别位于各自的 [WordPress 连接器模块](../wordpress-rest/domain-adapter.mjs) 和 [JSON Feed 连接器模块](../json-feed/domain-adapter.mjs)。[JSON asset 适配器](../http-json-asset/domain-adapter.mjs)通过宿主请求接口将字符串、数字和布尔字段编码为查询参数，对象、数组与 null 字段在提交前按声明拒绝。[受管查询桥接适配器](../_shared/managed-query-domain.mjs)通过宿主协议接口调用已发现并授权的能力。参考工厂只负责装配。这些是受信内置适配器，不代表已完成可安装包迁移，也不代表所有兼容实现已经过真实账户验证。

新增平台的流程、信任边界和可复用测试见[连接器开发指南](../../docs/guides/develop-domain-connectors.md)。这个目录不保存 token、账户数据或模拟响应。
