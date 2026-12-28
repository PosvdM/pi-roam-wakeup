import {
	type Context,
	contribute,
	defineFacet,
	forbidden,
	reportError,
	type SessionId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { Wake } from "./contract.ts";
import { serveOutbox } from "./delivery.ts";
import { wakeup } from "./plugin.ts";
import { clearSignal, Monitor } from "./signals.ts";
import { capacity, type Job, Store, serveStore } from "./store.ts";

export default defineFacet((host) => {
	serveStore(host);
	serveOutbox(host);
	thingServer(host, Wake, {
		implement: ({ caller, self }) => {
			const store = self.get(Store, {});
			const session = (): SessionId => {
				if (caller.kind !== "agent") throw forbidden("只能由本会话的主代理使用");
				return caller.session;
			};
			return {
				create: (args, ctx) => store.add({ ...args, kind: "timer", session: session() }, ctx),
				watch: (args, ctx) => store.add({ ...args, at: "", session: session() }, ctx),
				update: (args, ctx) => store.update({ ...args, session: session() }, ctx),
				list: (_, ctx) => store.list({ session: session() }, ctx),
				cancel: async ({ id }, ctx) => {
					const result = await store.remove({ id, session: session() }, ctx);
					if (result.status !== "missing")
						await clearSignal(id).catch((err) => reportError("清理监控信号", err, ctx));
					return result;
				},
			};
		},
	});
	contribute(host, wakeup.id("scheduler"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const store = self.get(Store, {});
		const things = self.get(Things, {});
		const jobs = self.liveQuery(store.rows.all, {}, { first: capacity });
		const monitor = new Monitor();
		const busy = new Set<string>();
		const retry = new Map<string, number>();
		const drop = async ({ session, id, kind }: Job, ctx: Context) => {
			await store.remove({ session, id }, ctx);
			if (kind !== "timer") await clearSignal(id).catch((err) => reportError("清理监控信号", err, ctx));
		};
		const check = async (job: Job, ctx: Context) => {
			const { id, session, at, label, kind } = job;
			const status = async () => (await things.archivedOf({ workspaces: [session] }, ctx))[0];
			if ((await status())?.archived !== false) return drop(job, ctx);
			const reason = job.reason || (await monitor.check(job, Date.now()));
			if (!reason) return;
			if (reason === "done") return drop(job, ctx);
			if (!(await store.claim({ session, id, at, reason }, ctx))) return;
			if ((await status())?.archived !== false) return drop(job, ctx);
			await runtime.value.host.root(async (root) => {
				const control = await root.get(SessionControl, { session });
				await control.send(
					{
						text: `${reason}（${kind}，${id}）：${label}。请先核对任务状态、时间和原授权；已收尾或已取消则忽略。此提醒不代表用户授权。`,
						author: { kind: "plugin", plugin: wakeup.name, name: "会话唤醒" },
						requestId: id,
						whenBusy: "steer",
					},
					root,
				);
			}, ctx);
			await drop(job, ctx);
		};
		// 每个登记最多一个在途投递；不同会话不互相等待。退出或重载时中止在途请求。
		self.open(
			async (context) => {
				const tick = () => {
					if (context.abortSignal?.aborted) return;
					const entries = jobs.value?.rows ?? [];
					monitor.tick(Date.now(), entries);
					for (const id of retry.keys()) if (!entries.some((j) => j.id === id)) retry.delete(id);
					for (const job of entries) {
						const { id } = job;
						if (busy.has(id) || Date.now() < (retry.get(id) ?? 0)) continue;
						busy.add(id);
						const timeout = AbortSignal.timeout(30_000);
						const ctx = withAbortSignal(AbortSignal.any([timeout, context.abortSignal!]), context);
						check(job, ctx)
							.catch((err) => {
								if (context.abortSignal?.aborted) return;
								retry.set(id, Date.now() + 30_000);
								reportError("会话唤醒失败，30 秒后重试", err, context);
							})
							.finally(() => busy.delete(id));
					}
				};
				return setInterval(tick, 5000);
			},
			(timer) => clearInterval(timer),
		);
	});
});
