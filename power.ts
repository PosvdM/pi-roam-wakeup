import { spawn } from "node:child_process";
import { join } from "node:path";

export type Acquire = (onLost: (error: Error) => void) => () => void;

/** 在 `command` 运行期间阻止睡眠，结束这个进程就是放行。 */
export function holdWith(command: string, args: readonly string[], env = process.env): Acquire {
	return (onLost) => {
		const child = spawn(command, args, { env, stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
		let ended = false;
		let output = "";
		const lost = (error: Error) => {
			if (ended) return;
			ended = true;
			onLost(error);
		};
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			output = (output + text).slice(-500);
		});
		child.on("error", lost);
		child.on("close", (code, signal) => lost(new Error(`${command} 已退出（${signal ?? code}）。${output.trim()}`)));
		return () => {
			ended = true;
			child.kill();
		};
	};
}

/** 用 Windows PowerShell 运行 `script` 的命令、参数和环境变量。 */
export function powershell(script: string) {
	// 从 PowerShell 7 启动 Roam 时会继承它的 PSModulePath，Windows PowerShell 5.1 会因此加载错模块。
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PSModulePath$/i.test(name)));
	const command = join(
		process.env.SystemRoot ?? "C:\\Windows",
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);
	return [command, ["-NoProfile", "-NonInteractive", "-Command", script], env] as const;
}

// ReasonContext 末尾两个字段不用，只为与 Windows 的 REASON_CONTEXT 一样大。
// 请求类型 1 是 PowerRequestSystemRequired，用于 S3 睡眠；3 是 PowerRequestExecutionRequired，让程序在现代待机的
// 电脑上继续运行。请求属于这个进程，进程结束时由系统撤销。Roam 异常退出时标准输入关闭，脚本随之结束。
const windowsScript = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
Add-Type -Namespace KeepAwake -Name Power -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct ReasonContext { public uint Version; public uint Flags; public string Reason; public IntPtr Unused1; public IntPtr Unused2; }
[DllImport("kernel32.dll", SetLastError = true)]
public static extern IntPtr PowerCreateRequest(ref ReasonContext context);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool PowerSetRequest(IntPtr request, int type);
'@
$context = New-Object KeepAwake.Power+ReasonContext
$context.Flags = 1
$context.Reason = 'Pi Roam scheduled message'
$request = [KeepAwake.Power]::PowerCreateRequest([ref]$context)
foreach ($type in 1, 3) {
  if (-not [KeepAwake.Power]::PowerSetRequest($request, $type)) {
    throw "PowerSetRequest($type): $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
}
[void][Console]::In.ReadLine()
`;

/** 各系统阻止睡眠的方法，不支持的系统没有。屏幕照常关闭。 */
export const acquirers: Partial<Record<NodeJS.Platform, Acquire>> = {
	win32: holdWith(...powershell(windowsScript)),
	// -w：Roam 异常退出时 caffeinate 随之结束。
	darwin: holdWith("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)]),
};

/** 同一个调度器只持有一个请求。成功投递后留一分钟供会话启动；取消或丢弃不延长。 */
export function powerGuard(acquire: Acquire | undefined, report: (err: Error) => void, now = () => performance.now()) {
	let release: (() => void) | undefined;
	let retryAt = 0;
	let graceUntil = 0;
	return {
		delivered() {
			graceUntil = now() + 60_000;
		},
		update(needed: boolean) {
			if (!needed && now() >= graceUntil) {
				release?.();
				release = undefined;
			} else if (acquire && !release && now() >= retryAt) {
				const lost = (err: Error) => {
					release = undefined;
					retryAt = now() + 60_000;
					report(err);
				};
				try {
					release = acquire(lost);
				} catch (err) {
					lost(err instanceof Error ? err : new Error(String(err)));
				}
			}
		},
		close() {
			release?.();
			release = undefined;
		},
	};
}
