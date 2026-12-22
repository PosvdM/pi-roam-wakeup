import { lstat, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { invalid } from "@earendil-works/pi-roam/v1";

const minute = 60_000;
export function due(iso: string, now = Date.now()) {
	const ms = Date.parse(iso);
	if (
		!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(iso) ||
		!Number.isFinite(ms) ||
		// Date.parse 会把 2 月 30 日等无效日期自动滚到下个月。
		new Date(`${iso.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== iso.slice(0, 10) ||
		iso.slice(11, 13) === "24" ||
		ms <= now ||
		ms - now > 30 * 1440 * minute
	)
		throw invalid("args", "请传入未来 30 天内带时区的 ISO 8601 时间");
	return ms;
}

// 只接受服务端生成的登记号和固定信号，不将脚本输出或报告正文送入模型。
export function pathOf(id: string) {
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw Error("无效的登记号");
	return join(homedir(), ".agents", "autopilot", "wakeup", id);
}
export async function clearSignal(id: string) {
	await unlink(pathOf(id)).catch((e: NodeJS.ErrnoException) => {
		if (e.code !== "ENOENT") throw e;
	});
}
const stale = "看门狗超过 12 分钟没有心跳";
const missing = "看门狗未启动或心跳文件丢失";
const unreadable = "无法读取看门狗信号";
type Watched = { id: string; kind: string; at: number };
export async function signal(job: Watched, now: number) {
	if (job.kind === "timer") return now >= job.at ? "定时提醒" : null;
	const path = pathOf(job.id);
	try {
		const stat = await lstat(path);
		if (!stat.isFile() || stat.size > 16) return "看门狗信号异常";
		const value = await readFile(path, "utf8");
		if (value === "done") return "done";
		if (value === "quota" && job.kind === "quota") return "额度预警，请用 list_quotas 复核";
		if (value === "alive") return now - stat.mtimeMs >= 12 * minute ? stale : null;
		return "看门狗异常，请检查对应终端";
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return now - job.at >= 3 * minute ? missing : null;
		return unreadable;
	}
}

// 防止一次文件占用或机器刚从睡眠恢复就解除登记。明确的终态和定时提醒不等待。
export class Monitor {
	#last: number;
	#graceUntil = 0;
	#failures = new Map<string, number>();
	constructor(now = Date.now()) {
		this.#last = now;
	}
	tick(now: number, entries: readonly Watched[]) {
		if (now - this.#last > minute) this.#graceUntil = now + 6 * minute;
		this.#last = now;
		for (const id of this.#failures.keys()) if (!entries.some((e) => e.id === id)) this.#failures.delete(id);
	}
	async check(job: Watched, now: number) {
		const reason = await signal(job, now);
		if (reason === missing || reason === unreadable || reason === stale) {
			const n = (this.#failures.get(job.id) ?? 0) + 1;
			this.#failures.set(job.id, n);
			if (n < 3 || (reason === stale && now < this.#graceUntil)) return null;
		} else this.#failures.delete(job.id);
		return reason;
	}
}
