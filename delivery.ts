import {
	type Context,
	type Ctx,
	contribute,
	type FacetHost,
	forbidden,
	type PersonId,
	type PiRoamPrincipal,
	reportError,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { callerKey, People, ServerRuntime, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { limit, type Mail, MailStore, perPerson, ready, serveMailStore, visible } from "./mail-store.ts";
import { type Destination, Outbox } from "./outbox.ts";
import { wakeup } from "./plugin.ts";
import { acquirers, powerGuard } from "./power.ts";

type Root = Ctx<PiRoamPrincipal>;
const acquire = acquirers[process.platform];
const sends = (answer: { ticks: readonly string[] } | null) => answer?.ticks.includes("send") === true;

/** 预约和投递都核对本人的权限。归档、删除、换主对话后不把消息改投其他人。 */
async function target(
	{ session, conversation, person }: Destination & { person: PersonId },
	ctx: Root,
	deliver?: Mail,
) {
	const who = await (await ctx.get(People, {})).named({ person }, ctx);
	if (!who) return false;
	const author = { kind: "person", person, name: who.name } as const;
	const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(author) });
	const answer = await until(access.answer, () => true, ctx);
	if (!answer || !sends(answer)) return false;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: answer.agentThing });
	const main = await until(agent.main, (key) => key !== null, ctx);
	if (
		main !== conversation &&
		!(await until(agent.subagents, () => true, ctx)).rows.some((row) => row.conversation === conversation)
	)
		return false;
	if (!deliver) return true;
	const control = await ctx.get(SessionControl, { session });
	// worker 启动可能很慢，等待它时撤销 Send 也应该阻止投递。
	const lost = new AbortController();
	const watching = new AbortController();
	try {
		if (!sends(access.answer.value ?? null)) return false;
		void until(access.answer, (value) => !sends(value), withAbortSignal(watching.signal, ctx)).then(
			() => lost.abort(),
			() => {
				if (!watching.signal.aborted) lost.abort();
			},
		);
		await control.send(
			{ conversation, author, text: deliver.text, requestId: `posvdm.wakeup:${deliver.id}`, whenBusy: "followUp" },
			withAbortSignal(lost.signal, ctx),
		);
		return true;
	} finally {
		watching.abort();
	}
}

const keyOf = ({ person, id, revision }: Mail) => ({ person, id, revision });
export function serveOutbox(host: FacetHost<PiRoamPrincipal>) {
	serveMailStore(host);
	host.serve(Outbox, (_, principal, self) => {
		if (principal.kind !== "person") throw forbidden("只有登录用户能管理定时消息");
		const { person } = principal;
		const runtime = self.registry(ServerRuntime);
		const store = self.get(MailStore, {});
		const things = self.get(Things, {});
		const mine = self.liveQuery(store.rows.mine, { person }, { first: perPerson });
		const canHold = async (ctx: Context) => !!acquire && (await things.owner({}, ctx)) === person;
		const canKeepAwake = self.writable(false);
		self.open(
			async (ctx) => canKeepAwake.set(await canHold(ctx)),
			() => {},
		);
		return {
			entries: self.derive([mine], ([{ rows }]) =>
				rows.map(visible).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
			),
			pending: self.derive([mine], ([{ rows }]) =>
				rows.map(({ session, conversation }) => ({ session, conversation })),
			),
			canKeepAwake: self.derive([canKeepAwake], ([available]) => available),
			create: async (args, ctx) => {
				if (args.awake && !(await canHold(ctx))) throw forbidden("当前账户或系统不支持防睡眠");
				if (!(await runtime.value.host.root((root) => target({ ...args, person }, root), ctx)))
					throw forbidden("对话不可用或没有发送权限");
				return store.create({ ...args, person }, ctx);
			},
			edit: async (args, ctx) => {
				if (args.awake && !(await canHold(ctx))) throw forbidden("当前账户或系统不支持防睡眠");
				return store.edit({ ...args, person }, ctx);
			},
			now: (args, ctx) => store.now({ ...args, person }, ctx),
			cancel: (args, ctx) => store.cancel({ ...args, person }, ctx),
		};
	});
	contribute(host, wakeup.id("delivery"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const store = self.get(MailStore, {});
		const things = self.get(Things, {});
		const all = self.liveQuery(store.rows.all, {}, { first: limit });
		const busy = new Set<string>();
		const power = powerGuard(acquire, (err) => reportError("定时发送无法阻止睡眠，1 分钟后重试", err));
		const update = () =>
			power(all.value?.rows.some((m) => m.awake && (m.status === "pending" || m.status === "sending")) ?? false);
		self.on(all, async () => update());
		self.open(
			async (context) => {
				const tick = () => {
					if (context.abortSignal?.aborted) return;
					update();
					const now = Date.now();
					const rows = all.value?.rows ?? [];
					const ordered = rows
						.filter((row) => ready(row, now))
						.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
					for (const item of ordered) {
						const lane = `${item.session}/${item.conversation}`;
						if (busy.has(lane)) continue;
						busy.add(lane);
						const send = async () => {
							const mail = await store.claim(keyOf(item), context);
							if (!mail) return;
							try {
								const signal = AbortSignal.any([context.abortSignal!, AbortSignal.timeout(30_000)]);
								await runtime.value.host.root(
									(root) => target(mail, root, mail),
									withAbortSignal(signal, context),
								);
							} catch {
								if (!context.abortSignal?.aborted) await store.fail(keyOf(mail), context);
								return;
							}
							await store.drop(keyOf(mail), context);
						};
						send()
							.catch((err) => {
								if (!context.abortSignal?.aborted) reportError("更新定时投递状态失败", err, context);
							})
							.finally(() => busy.delete(lane));
					}
				};
				const prune = async () => {
					const rows = all.value?.rows;
					if (!rows?.length) return;
					const list = await things.archivedOf(
						{ workspaces: [...new Set(rows.map((row) => row.session))] },
						context,
					);
					const active = new Set(list.filter((row) => !row.archived).map((row) => row.workspace));
					for (const row of rows) if (!active.has(row.session)) await store.drop(keyOf(row), context);
				};
				return [
					setInterval(tick, 2000),
					setInterval(() => {
						prune().catch((err) => {
							if (!context.abortSignal?.aborted) reportError("清理已归档会话的定时消息失败", err, context);
						});
					}, 15_000),
				];
			},
			(timers) => {
				for (const timer of timers) clearInterval(timer);
				power(false);
			},
		);
	});
}
