# 会话唤醒

让 [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) 的主代理在约定时间回到原会话继续工作。会话空闲时，提醒会启动新一轮模型调用；主代理还在工作时，会在下一步收到提醒。插件名为 `posvdm.wakeup`。

定时提醒可以独立使用。配合 [autopilot](https://github.com/PosvdM/Skills/tree/main/skills/autopilot) 的看门狗，还能在额度告急或监控异常时提醒主代理。插件本身不查询额度、不发送手机通知，不会唤醒休眠的电脑。

## 安装

需要 Pi Roam 1.10 或更高的 1.x 版本。如果 Roam 支持从 npm 安装插件，运行：

```sh
pi-roam plugin install npm:pi-roam-wakeup
```

如果 Roam 没有附带 npm（如 Windows 版或 macOS App），可从 npm 下载包，解压到 `~/.config/pi/plugins/pi-roam-wakeup/`，让 `plugin.json` 位于这个目录的顶层。不需要在目录中运行 `npm install`。只用一种安装方式。手动更新时，先把原目录备份到插件目录以外，再重新安装。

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
  curl -fsSL https://registry.npmjs.org/pi-roam-wakeup/-/pi-roam-wakeup-0.1.1.tgz -o "$archive"
  mkdir -p "$HOME/.config/pi/plugins"
  mkdir "$dest"
  tar -xzf "$archive" -C "$dest" --strip-components=1
)
```

### 确认安装

手动安装后，如果 Roam 已在运行，执行 `pi-roam apply` 加载插件。否则下次启动时自动加载。让主代理用 `api("posvdm__wakeup__tools")` 确认能看到以下五个工具。

## 使用

保持 Roam 服务运行。可以直接对主代理说：“用会话唤醒插件，十分钟后回来检查测试结果。”主代理也可以在 `codemode` 中这样创建提醒：

```js
return await tools.posvdm__wakeup__tools__create({
  label: "检查测试结果", at: new Date(Date.now() + 600000).toISOString()
})
```

- `create({label, at})` 接受带时区的 ISO 8601 时间，限未来 30 天。用途 `label` 用一行非敏感文字，同会话内未完成的用途不能重名。每会话最多 24 项，服务端共 256 项。提醒会启动模型，可能消耗额度。
- `list({})` 返回本会话的 `entries`，包括 `id`、用途、类型、UTC 时间和状态。按 `id` 用 `update({id, at})` 改期（仅 `pending` 定时提醒），或 `cancel({id})` 取消。`cancelled` 表示已取消，`missing` 表示没有这项，`inflight` 停止重试但可能已经送达。
- `watch({label, kind})` 登记 `quota` 或 `report`，`at` 为登记时间。3 分钟内在服务端同机、同用户下启动 `autopilot` 的对应脚本，传 `--wake <id>`。脚本运行、额度复核和重挂步骤见该 Skill。取消登记不会停止脚本。
- 服务每 5 秒检查一次。停机期间不投递，恢复后补投。发现归档或移除的会话就清理登记。禁用或卸载前先停掉看门狗并取消待办，避免恢复后触发。唤醒只表示投递输入，模型或网络故障仍可能中断任务。

## 维护和测试

开发使用 Node.js 26.15.1 或更高版本，开发依赖固定为 Pi Roam 1.11.0。运行以下命令：

```sh
npm ci --ignore-scripts
npm run check
npm test
```

测试、发布、投递去重和看门狗信号协议见[维护说明](https://github.com/PosvdM/pi-roam-wakeup/blob/main/docs/maintenance.md)。

## 许可证

[GNU AGPL-3.0-or-later](https://github.com/PosvdM/pi-roam-wakeup/blob/main/LICENSE)
