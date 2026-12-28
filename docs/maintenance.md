# 定时发送与会话唤醒维护说明

## 测试

运行 [README 中的检查和测试](../README.md#维护和测试)。测试时，`test/fixture.ts` 把插件复制到临时目录，避免 Roam 把开发依赖中的内置插件识别为嵌套插件。Windows 测试进程使用目录联接，避免依赖符号链接权限。测试使用临时 Roam 实例、真实会话工作进程和脚本模型；模拟信号用随机登记号，不发 Bark。

`test/outbox.test.ts` 在真实会话的模型输入中核对发送者和正文，覆盖重启、重复请求、权限撤销和多用户隔离。运行浏览器测试时，把 `PI_ROAM_BROWSER_TESTS` 设为 `1`，`CHROMIUM_BIN` 设为 Chromium 可执行文件的完整路径，再运行 `npm test`。`test/web.test.ts` 使用独立的 Chromium 配置，验证新对话和手机布局。可用 `PI_ROAM_SHOTS` 指定截图目录。

## 发布

发布时同步修改 `package.json`、`package-lock.json` 和 `plugin.json` 的版本号。同步更新 README 中的手动下载地址。用 `npm pack --dry-run` 核对包中包含 `web.tsx`、`web.module.css` 和各个 `.ts` 模块。创建标签为 `v<版本>` 的 GitHub Release，`publish.yml` 将运行检查和测试，核对版本后通过 npm Trusted Publishing 发布。工作流文件名必须与 npm 的绑定一致。

## 用户定时消息

`web.tsx` 在输入框的 `controls` 插槽注册时钟。`draft.ts` 从编辑器取文本，展开长粘贴和引用，遇到文件、提及或未知的块时拒绝发送。预约成功后仅清除本次读取的草稿。新建任务时，插槽只提供工作区，因此在面板内用 Roam 的模型和目录选择器确认设置。建会话和预约是两次调用；第二步失败后保留空会话，在同一面板重试时复用。

`quota.ts` 从当前对话的失败记录中提取重置时间。相对时间以该对话的 `lastActivityAt` 为基准，只供人确认。表中存的是最终发送时刻的 Unix 毫秒数。`power.ts` 不依赖其他插件。在 Windows 上由隐藏的 PowerShell 进程持有系统和执行请求，在 macOS 上用 `caffeinate -i`。同一插件的多条消息共用一个请求，只有本机所有者能开启。停用、退出或没有需要防睡眠的消息时放行。

`outbox.ts` 定义页面接口。`delivery.ts` 只允许人调用，从登录身份取用户 ID，按人隔离列表、写入和取消。服务端创建和投递时核对 `SessionAccess` 的 `send` 权限及目标对话，投递时按 ID 读当前用户名，固定会话和对话编号，调用 `SessionControl.send`。本人消息使用 `followUp`。Agent 工具不能读写待发送消息。

`mail-store.ts` 将消息保存在独立的 `outgoing` 表，和代理的 `jobs` 表分开。正文是服务端数据，备份也可能包含它，不要写入日志。每 2 秒按时间扫描到期消息，同一对话同时最多投递一条。每 15 秒清理归档或移除的会话。修改、取消、领取和清理都核对版本号，以免旧快照覆盖新正文或改期。开始投递后，重试沿用原文和 `posvdm.wakeup:<消息编号>` 请求号，由 Roam 在该对话内按作者和请求号去重。

- `pending`：允许编辑。关闭补发且错过超过 1 分钟时，转入 `expired`，可以改期或立即发送。
- `sending`：停止重试只清理登记，发送可能已经生效。一次投递限时 30 秒，出错隔 30 秒重试。连续 3 次失败，或不补发的消息在重试前超过时限，转入 `failed`。此时不能编辑，只能按原请求重试或移除。

## 主代理提醒和监控协议

`worker.ts` 只向主代理提供工具；`server.ts` 从调用者取会话，`store.ts` 用 Roam 的事务表保存登记。服务端投递前复查登记号和时间，持久化原因，再通过 `SessionControl.send` 投到该会话的主对话。繁忙时在下一步接收。成功后清理，失败时隔 30 秒用原登记号作为 `requestId` 重试，由同一对话按插件作者和请求号去重。

`signals.ts` 和 `autopilot/scripts/wakeup.mjs` 共用 `~/.agents/autopilot/wakeup/<id>`。脚本每轮用同目录临时文件原子替换信号。`alive` 表示心跳，`done` 静默清理，`quota` 仅用于额度预警，`error` 或其他异常均提示核查。启动超过 3 分钟无文件、读文件失败或心跳中断 12 分钟时，连续三次异常才提醒。服务检查间隔超过 1 分钟时给过期心跳 6 分钟恢复时间，明确的终态不延后。这是同一用户下的协作协议，不是安全边界。提醒不携带文件内容，不赋予额外权限。修改协议时需同步调整 Skill 的脚本和测试。
