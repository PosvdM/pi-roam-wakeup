# 定时发送与会话唤醒

在 [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) 中定时给已有对话发消息，或安排到点才开始的新对话。消息保存在 Roam 服务端，安排时不调用模型，关闭浏览器后仍能发送。不需要安装其他第三方插件。插件名为 `posvdm.wakeup`。

主代理也可以给自己设定时提醒。人的消息和代理的提醒分开管理。

## 安装

需要 Pi Roam 1.11 或更高的 1.x 版本。如果 Roam 支持从 npm 安装插件，运行：

```sh
pi-roam plugin install npm:pi-roam-wakeup
```

如果 Roam 没有附带 npm（如 Windows 版或 macOS App），可从 npm 下载包，解压到 `~/.config/pi/plugins/pi-roam-wakeup/`，让 `plugin.json` 位于这个目录的顶层。不需要在目录中运行 `npm install`。只用一种安装方式。手动更新时，先把原目录备份到插件目录以外，再重新安装。

升级时会迁移数据，保留已有的定时消息和提醒。迁移后不能只换回旧插件。如需保留回退能力，请先停服并备份整个 Pi 数据目录。

- 从 0.3.0 或更早版本升级后，没有确认送达的定时消息会列在「管理」页的「需要处理」中。请先检查对话是否已经收到，再选择发送或删除。
- 从 0.2.0 或更早版本升级后，旧提醒默认不防睡眠，需要时可改期。用过 `watch` 的用户请在升级前停止看门狗并取消监控登记，0.3.0 及更高版本不处理这类登记。

### Windows（PowerShell）

```powershell
$folder = "$HOME/.config/pi/plugins/pi-roam-wakeup"
if (Test-Path $folder) { throw "目录已存在，请先移出备份：$folder" }
$pkg = Invoke-RestMethod 'https://registry.npmjs.org/pi-roam-wakeup/latest'
$archive = Join-Path $env:TEMP "pi-roam-wakeup-$([guid]::NewGuid()).tgz"
try {
  Invoke-WebRequest $pkg.dist.tarball -OutFile $archive -ErrorAction Stop
  New-Item -Type Directory -Path $folder -ErrorAction Stop | Out-Null
  & "$env:SystemRoot/System32/tar.exe" -xzf $archive -C $folder --strip-components=1
  if ($LASTEXITCODE) { throw '解压失败' }
} finally {
  Remove-Item $archive -ErrorAction SilentlyContinue
}
```

### macOS 和 Linux（手动安装）

```sh
(
  set -e
  dest="$HOME/.config/pi/plugins/pi-roam-wakeup"
  archive=$(mktemp)
  trap 'rm -f "$archive"' EXIT
  curl -fsSL https://registry.npmjs.org/pi-roam-wakeup/-/pi-roam-wakeup-0.4.0.tgz -o "$archive"
  mkdir -p "$HOME/.config/pi/plugins"
  mkdir "$dest"
  tar -xzf "$archive" -C "$dest" --strip-components=1
)
```

### 确认安装

手动安装后，如果 Roam 已在运行，执行 `pi-roam apply` 加载插件。否则下次启动时自动加载。确认侧栏出现「定时任务」，对话的发送按钮旁边出现时钟。主代理可用 `api("posvdm__wakeup__tools")` 确认 `create`、`update`、`list` 和 `cancel` 四个工具可用。

## 定时发送

- **新对话**：点侧栏的「定时任务」，或在新会话页的输入框旁点时钟，写好的内容会一起带过去。模型和目录默认沿用所在工作区的设置，以页面显示的为准。到点才新建对话，使用安排时选定的模型和目录。
- **已有对话**：写好消息，点输入框旁的时钟，选择时间后即完成定时。可以发给主代理或子代理，使用该对话发送时的模型和目录。
- **管理**：「定时任务」的「管理」页列出自己在这台 Roam 上的定时消息，可编辑、取消或立即发送。编辑时不会暂停发送，到点仍按原内容发出。错过时间和发送失败的消息列在「需要处理」中。

模型收到的是你本人发送的原文。若 Agent 还在工作，消息排在本轮结束后。定时消息面向 Agent，即使输入框处于聊天模式，也不会发成给其他人的聊天消息。

### 内容

- 正文最多 32,768 个字符，附件和 `@` 提及合计最多 100 个。
- 附件在添加时上传到工作目录所在的机器。连接了多台机器时，请先选好目录再添加附件。
- `@` 提及的文件和以 `/` 开头的提示模板在发送时才读取，使用当时的内容。`/compact` 等由输入框执行的命令不会执行，只作为文字发送。

### 时间

- 可安排未来 30 天内的时间，每人最多 32 条，整台 Roam 最多 128 条。
- 常用时间可以添加和删除，每人各有一份，保存在 Roam 服务端，电脑和手机上相同。
- 对话因额度用完而中断时，可以选择「额度重置后」。插件按报错中的重置时间再加 30 秒发送，不查询剩余额度，也不跟踪重置时间的变化。读不到重置时间时没有此选项。
- 向因额度用完而中断的对话发送时，如果已过重置时间且对话还没有继续，插件会先补一句“之前额度用完了，现在已重置，继续”，让模型知道中断的原因。其他插件已经让对话继续时，只发送你的消息。

### 睡眠和停机

- **等待时不睡眠**：在 Windows 和 macOS 上，Roam 实例所有者可使用此选项。默认开启，可逐条关闭。使用限制见[防睡眠](#防睡眠)。
- **错过后补发**：Roam 停机时不能发送，默认在恢复后补发。关闭后，超过约定时间 1 分钟的消息不再发送，列在「需要处理」中。

从已有对话定时的消息默认开启这两项，可在「管理」页修改。

### 发送结果

发送失败时自动重试，连续 3 次失败后列在「需要处理」中。提示「没有确认送达」时，请先检查对话是否已经收到，再决定是否重发。投递时会复查权限，已有对话已归档、不可用或没有发送权限时，插件不发送并删除这条消息。

送达只表示消息已交给 Roam，模型仍可能因额度或网络问题无法回答。消息排在正在运行的一轮后面时，如果那一轮失败，消息会留在对话的队列中，等对话收到下一条消息时再处理。停用或卸载前请先取消不再需要的消息，避免重新启用后补发。

## 主代理提醒

保持 Roam 服务运行。可以直接对主代理说：“用会话唤醒插件，十分钟后回来检查测试结果。”主代理也可以在 `codemode` 中这样创建提醒：

```js
return await tools.posvdm__wakeup__tools__create({
  label: "检查测试结果", at: new Date(Date.now() + 600000).toISOString()
})
```

- `create({label, at})` 接受带时区的 ISO 8601 时间，限未来 30 天。用途 `label` 用一行非敏感文字，同会话内未完成的用途不能重名。每会话最多 24 项，服务端共 256 项。提醒会启动模型，可能消耗额度。
- `list({})` 返回本会话的 `entries`，包括 `id`、用途、类型、UTC 时间、状态和防睡眠设置 `awake`。按 `id` 用 `update({id, at})` 改期（仅限 `pending`），或 `cancel({id})` 取消。`cancelled` 表示已取消，`missing` 表示没有这项，`inflight` 停止重试但可能已经送达。
- 服务每 5 秒检查一次。停机期间不投递，恢复后补投。发现归档或移除的会话就清理提醒。禁用或卸载前先取消待办，避免恢复后触发。唤醒只表示投递输入，模型或网络故障仍可能中断任务。

## 防睡眠

在 Windows 和 macOS 上，如果只有实例所有者有权使用这台 Roam，主代理可以在等待提醒时阻止电脑自动睡眠。创建或改期时，等待不超过 6 小时默认开启，超过 6 小时默认关闭。临近到期不会自动开启。

`create` 和 `update` 可传 `awake: true` 或 `awake: false`。改期时省略 `awake`，按新时间重新计算。多人共用的实例和不支持的系统仍会登记提醒，但返回 `awake: false`。`awake: true` 表示插件会请求防睡眠，不保证系统接受请求。

开启防睡眠的消息和提醒送达后，插件会再保持约 1 分钟，让会话启动。屏幕可以正常关闭。插件不能唤醒已经睡着的电脑，合盖、手动睡眠或电池省电策略仍可能中断任务。长时间等待建议接通电源。

## 维护和测试

开发使用 Node.js 26.15.1 或更高版本，开发依赖固定为 Pi Roam 1.11.0。运行以下命令：

```sh
npm ci --ignore-scripts
npm run check
npm test
```

测试、发布、投递去重和数据兼容见[维护说明](https://github.com/PosvdM/pi-roam-wakeup/blob/main/docs/maintenance.md)。

## 许可证

[GNU AGPL-3.0-or-later](https://github.com/PosvdM/pi-roam-wakeup/blob/main/LICENSE)
