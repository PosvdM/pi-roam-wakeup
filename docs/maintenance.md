# 会话唤醒插件维护说明

## 测试

运行 [README 中的检查和测试](../README.md#维护和测试)。测试时，`test/fixture.ts` 把插件复制到临时目录，避免 Roam 把开发依赖中的内置插件识别为嵌套插件。Windows 测试进程使用目录联接，避免依赖符号链接权限。测试使用临时 Roam 实例、真实会话工作进程和脚本模型；模拟信号用随机登记号，不发 Bark。

## 发布

发布时同步修改 `package.json`、`package-lock.json` 和 `plugin.json` 的版本号。创建标签为 `v<版本>` 的 GitHub Release，`publish.yml` 将运行检查和测试，核对版本后通过 npm Trusted Publishing 发布。工作流文件名必须与 npm 的绑定一致。

## 投递和监控协议

`worker.ts` 只向主代理提供工具；`server.ts` 从调用者取会话，`store.ts` 用 Roam 的事务表保存登记。服务端投递前复查登记号和时间，持久化原因，再通过 `SessionControl.send` 投到该会话的主对话。繁忙时在下一步接收。成功后清理，失败时隔 30 秒用原登记号作为 `requestId` 重试，由同一对话按插件作者和请求号去重。

`signals.ts` 和 `autopilot/scripts/wakeup.mjs` 共用 `~/.agents/autopilot/wakeup/<id>`。脚本每轮用同目录临时文件原子替换信号。`alive` 表示心跳，`done` 静默清理，`quota` 仅用于额度预警，`error` 或其他异常均提示核查。启动超过 3 分钟无文件、读文件失败或心跳中断 12 分钟时，连续三次异常才提醒。服务检查间隔超过 1 分钟时给过期心跳 6 分钟恢复时间，明确的终态不延后。这是同一用户下的协作协议，不是安全边界。提醒不携带文件内容，不赋予额外权限。修改协议时需同步调整 Skill 的脚本和测试。
