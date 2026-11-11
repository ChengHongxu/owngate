# Playwright 认证代理导航补丁

`playwright-core@1.64.1.patch` 修复认证代理下重复的 `Fetch.requestPaused` 导航事件未继续发送的问题。补丁由 pnpm 安装，浏览器应用与运行时固定使用 Playwright 1.64.1；Docker 从工作区安装同一补丁。

在本地真实远程登录现场，跨站导航已收到认证服务的 302，随后身份提供方的文档请求同时存在于活动请求和暂停事件映射，但没有新的 `Network.requestWillBeSent` 与暂停事件配对。Playwright 在仅代理认证、没有用户路由时仍等待事件配对，导航因此一直暂停，页面结构读取也超时。继续该暂停请求后，身份提供方登录页恢复加载。

补丁只处理已存在的请求、未启用用户拦截、且事件没有 `redirectedRequestId` 的重复暂停。用户路由、正常事件配对和认证挑战处理保持原有逻辑。请求仍通过原代理，不绕过 OwnGate 出网策略，不自动填写或提交凭据。

验证：

```sh
pnpm --filter @owngate/browser-runtime exec vitest run test/proxy-interception.test.ts
OWNGATE_REAL_BROWSER_TEST=1 pnpm --filter @owngate/browser-runtime exec vitest run test/proxy-redirect-browser.test.ts
```

第一组执行已安装依赖的真实事件处理函数，确定性覆盖重复暂停及路由边界；第二组使用真实 Chromium、本地认证代理和两个虚拟来源验证跳转，不访问真实账号。真实平台验证仅确认现场解除暂停后进入登录页，不代表完整登录、Passkey 或 TOTP 验证通过。

升级 Playwright 时须重新审查该补丁和上述回归测试；上游修复后删除补丁及其工作区声明，不能只修改版本号使补丁静默失效。
