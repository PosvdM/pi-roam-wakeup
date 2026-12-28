import {
	type Context,
	contribute,
	defineFacet,
	type FacetHost,
	forbidden,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	type Static,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { RolePersons, ServerRuntime, serveSelections, Things, thingServer } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { type Entry, type List, Wake } from "./contract.ts";
import { scheduleMail, serveOutbox } from "./delivery.ts";
import { Failed, PageKind } from "./page-kind.ts";
import { wakeup } from "./plugin.ts";
import { type Acquire, acquirers, powerGuard } from "./power.ts";
import { capacity, type Job, reason, Store, serveStore } from "./store.ts";

// 旧调用方不传 awake，使用默认策略；旧结果不能带新字段。
const legacy = ({ awake: _, ...row }: Static<typeof Entry>) => row;
const write = { args: <T>(args: T) => args, result: legacy };
const methods = {
	create: write,
	update: write,
	list: { result: ({ entries }: Static<typeof List>) => ({ entries: entries.map(legacy) }) },
};

// 投递出错可能无限重试。超过约定时间五分钟后继续重试，但不再为等待重试而阻止睡眠。
export const needsPower = (job: Pick<Job, "at" | "awake">, now: number) => job.awake && now < job.at + 5 * 60_000;

export default defineFacet((host) => serveWakeup(host, acquirers[process.platform]));

export function serveWakeup(host: FacetHost<PiRoamPrincipal>, acquire: Acquire | undefined) {
	serveStore(host);
	serveOutbox(host, !!acquire);
	thingServer(host, PageKind, { implement: () => ({}) });
	serveSelections(host, [Failed]);
	thingServer(host, Wake, {
		implement: ({ caller, self }) => {
			const store = self.get(Store, {});
			const session = (): SessionId => {
				if (caller.kind !== "agent") throw forbidden("只能由本会话的主代理使用");
				return caller.session;
			};
			// 工具调用只有会话身份，无法在多人实例里确认是谁指示代理阻止整机睡眠。
			const people = self.get(RolePersons, { workspace: PI_WORKSPACE }).persons;
			const setting = async (awake: boolean | undefined, ctx: Context) => {
				if (!acquire || awake === false || (await until(people, () => true, ctx)).length !== 1)
					return { awake: false };
				return awake === undefined ? {} : { awake };
			};
			return {
				create: async (args, ctx) =>
					store.add({ ...args, session: session(), ...(await setting(args.awake, ctx)) }, ctx),
				update: async (args, ctx) =>
					store.update({ ...args, session: session(), ...(await setting(args.awake, ctx)) }, ctx),
				list: (_, ctx) => store.list({ session: session() }, ctx),
				cancel: ({ id }, ctx) => store.remove({ id, session: session() }, ctx),
			};
		},
		accepts: {
			1: { methods: { ...methods, watch: "refuse" } },
			2: { methods },
		},
	});
	contribute(host, wakeup.id("scheduler"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const store = self.get(Store, {});
		const things = self.get(Things, {});
		const jobs = self.liveQuery(store.rows.all, {}, { first: capacity });
		const power = powerGuard(acquire, (err) => reportError("定时任务无法阻止睡眠，1 分钟后重试", err));
		const mail = scheduleMail(self, power.delivered);
		const refresh = () => {
			const now = Date.now();
			power.update(mail.value === true || !!jobs.value?.rows.some((job) => needsPower(job, now)));
		};
		self.on(mail, async () => refresh());
		self.on(jobs, async () => refresh());
		const busy = new Set<string>();
		const retry = new Map<string, number>();
		const check = async (job: Job, ctx: Context) => {
			const { id, session, at, label, kind } = job;
			const drop = () => store.remove({ session, id }, ctx);
			const status = async () => (await things.archivedOf({ workspaces: [session] }, ctx))[0];
			if ((await status())?.archived !== false) return drop();
			if (!job.reason && Date.now() < at) return;
			if (!(await store.claim({ session, id, at, awake: job.awake }, ctx))) return;
			if ((await status())?.archived !== false) return drop();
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
			if (job.awake) power.delivered();
			await drop();
		};
		// 每个登记最多一个在途投递；不同会话不互相等待。退出或重载时中止在途请求。
		self.open(
			async (context) => {
				const tick = () => {
					if (context.abortSignal?.aborted) return;
					refresh();
					const entries = jobs.value?.rows ?? [];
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
			(timer) => {
				clearInterval(timer);
				power.close();
			},
		);
	});
}
