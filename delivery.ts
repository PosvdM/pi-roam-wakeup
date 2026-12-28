import {
	type Context,
	type Ctx,
	checkValue,
	type FacetHost,
	forbidden,
	type Host,
	type JsonValue,
	type MessageData,
	type PersonId,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	type StoreSelf,
	sessionOf,
	until,
	Workspace,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { callerKey, People, ServerRuntime, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	defaultPresets,
	limit,
	type Mail,
	MailStore,
	perPerson,
	ready,
	recent,
	StoredWords,
	serveMailStore,
	visible,
} from "./mail-store.ts";
import { type Chat, type Message, Outbox } from "./outbox.ts";
import { resetTime } from "./quota.ts";
import { Resume } from "./resume.ts";
import { comparePresets } from "./time.ts";

type Root = Ctx<PiRoamPrincipal>;
type Person = Extract<PiRoamPrincipal, { kind: "person" }>;

/**
 * 对话能不能收 `person` 的消息。归档、删除、换主对话或失去权限后返回 undefined，不把消息改投别处。
 * `interrupted` 表示上次因为额度用完而中断，现在已经过了重置时间。
 */
async function look(
	{ session, conversation }: Pick<Chat, "session" | "conversation">,
	{ person, name }: Pick<Person, "person" | "name">,
	ctx: Root,
) {
	const caller = callerKey({ kind: "person", person, name });
	const { answer } = await ctx.get(SessionAccess, { session, callerKey: caller });
	const access = await until(answer, () => true, ctx);
	if (!access?.ticks.includes("send")) return undefined;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: access.agentThing });
	const main = await until(agent.main, (key) => key !== null, ctx);
	const { rows } = await until(main === conversation ? agent.conversations : agent.subagents, () => true, ctx);
	const row = rows.find((item) => item.conversation === conversation);
	if (main !== conversation && !row) return undefined;
	const reset =
		row?.run.kind === "failed" && row.run.detail ? resetTime(row.run.detail, row.lastActivityAt) : undefined;
	return { interrupted: reset !== undefined && reset <= Date.now() };
}

async function nameOf(person: PersonId, ctx: Root) {
	return (await (await ctx.get(People, {})).named({ person }, ctx))?.name;
}

/** 以本人身份新建对话，权限、模型和目录都由 Roam 按本人平时操作的规则核对。 */
async function make({ workspace, model, location, shared }: NonNullable<Mail["start"]>, ctx: Root) {
	const place = withTicks(await ctx.get(Workspace, { workspace }), "make");
	if (!place) throw forbidden("没有在这里新建对话的权限");
	const made = await place.makeWorkspace(
		{
			kind: SessionWorkspace.name,
			// 第一条消息会给对话重新起名。
			name: "定时任务",
			input: {
				model,
				nameFromFirstMessage: true,
				// 没选目录就是本机的临时目录。不写的话，Roam 会换成到点时的默认目录。
				location: location ?? null,
				...(shared === false ? { shared } : {}),
			},
		},
		ctx,
	);
	return sessionOf(made.workspace);
}

/** 以本人身份发送，和在输入框里按发送是同一个接口，提示模板、提及和附件都在这时展开。 */
async function submit({ session, conversation, id, text, parts }: Mail, ctx: Root) {
	const chat = withTicks(await ctx.get(AgentConversation, { session, conversation }), "send");
	if (!chat) throw forbidden("没有向这个对话发送消息的权限");
	await chat.submit({ parts: parts ?? [text], whenBusy: "followUp", requestId: `posvdm.wakeup:${id}` }, ctx);
}

/** 投递一次。返回 false 表示对话已经不能收这条消息，或者这条消息已经由别的投递接手。 */
async function deliver(
	mail: Mail,
	host: Host<PiRoamPrincipal>,
	began: (session: SessionId) => Promise<Mail | null>,
	ctx: Context,
) {
	const name = await host.root((root) => nameOf(mail.person, root), ctx);
	if (name === undefined) return false;
	const person: Person = { kind: "person", person: mail.person, name };
	let target: Mail | null = mail;
	if (mail.start) {
		const { start } = mail;
		target = await began(await host.root((root) => make(start, root), ctx, { principal: person }));
		if (!target) return false;
	} else {
		const found = await host.root((root) => look(mail, person, root), ctx);
		if (!found) return false;
		const { session, conversation } = mail;
		// 说明只是辅助。两次都没发成，最后一次就只发用户的消息。
		if (found.interrupted && mail.failures < 2)
			await host.root(async (root) => (await root.get(Resume, { session })).note({ conversation }, root), ctx);
	}
	const letter = target;
	await host.root((root) => submit(letter, root), ctx, { principal: person });
	return true;
}

/** 失败原因。Roam 的报错正文写给开发者，给人看的说明在 `details.message` 里。 */
function explain(err: unknown) {
	const details = typeof err === "object" && err !== null && "details" in err ? err.details : undefined;
	const words = typeof details === "object" && details !== null && "message" in details ? details.message : undefined;
	return {
		problem: (err instanceof Error ? err.message : String(err)).slice(0, 300),
		// 按库里的结构检查。存不进去的话，这次失败就记不下来，会一直重投。
		...(checkValue(StoredWords, words) === undefined ? { words: words as MessageData } : {}),
	};
}

const keyOf = ({ person, id, revision }: Mail) => ({ person, id, revision });
export function serveOutbox(host: FacetHost<PiRoamPrincipal>, supported: boolean) {
	serveMailStore(host);
	host.serve(Outbox, (_, principal, self) => {
		if (principal.kind !== "person") throw forbidden("只有登录用户能管理定时消息");
		const { person, name } = principal;
		const runtime = self.registry(ServerRuntime);
		const store = self.get(MailStore, {});
		const things = self.get(Things, {});
		const mine = self.liveQuery(store.rows.mine, { person }, { first: perPerson });
		const sent = self.liveQuery(store.sent.mine, { person }, { first: recent });
		const presets = self.liveQuery(store.presets.mine, { person }, { first: 1 });
		const canHold = async (ctx: Context) => supported && (await things.owner({}, ctx)) === person;
		const canKeepAwake = self.writable(false);
		self.open(
			async (ctx) => canKeepAwake.set(await canHold(ctx)),
			() => {},
		);
		const checkAwake = async (awake: boolean, ctx: Context) => {
			if (awake && !(await canHold(ctx))) throw forbidden("当前账户或系统不支持防睡眠");
		};
		return {
			// 提及的 `subject` 类型是 `unknown`，它从表里读出来，一定是 JSON。
			entries: self.derive(
				[mine],
				([{ rows }]) =>
					rows.map(visible).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)) as (Message & JsonValue)[],
			),
			sent: self.derive([sent], ([{ rows }]) => rows.map(({ person: _, ...row }) => row)),
			// 排好再给页面。没选过时间就用第一个，显示和发送要取到同一个。
			presets: self.derive([presets], ([{ rows }]) => [...(rows[0]?.items ?? defaultPresets)].sort(comparePresets)),
			canKeepAwake: self.derive([canKeepAwake], ([available]) => available),
			create: async (args, ctx) => {
				const { to } = args;
				await checkAwake(args.awake, ctx);
				if (to.kind === "chat") {
					if (!(await runtime.value.host.root((root) => look(to, { person, name }, root), ctx)))
						throw forbidden("对话不可用或没有发送权限");
				} else if (!withTicks(await ctx.get(Workspace, { workspace: to.workspace }), "make"))
					throw forbidden("没有在这里新建对话的权限");
				return store.create({ ...args, person }, ctx);
			},
			edit: async (args, ctx) => {
				await checkAwake(args.awake, ctx);
				return store.edit({ ...args, person }, ctx);
			},
			now: (args, ctx) => store.now({ ...args, person }, ctx),
			cancel: (args, ctx) => store.cancel({ ...args, person }, ctx),
			restore: (args, ctx) => store.restore({ ...args, person }, ctx),
			addPreset: (preset, ctx) => store.addPreset({ person, preset }, ctx),
			removePreset: (preset, ctx) => store.removePreset({ person, preset }, ctx),
		};
	});
}

/** 取消后还能撤销的时间，超过就删掉内容。 */
const undoable = 3_600_000;

export function scheduleMail(self: StoreSelf<PiRoamPrincipal>, delivered: () => void) {
	const runtime = self.registry(ServerRuntime);
	const store = self.get(MailStore, {});
	const things = self.get(Things, {});
	const all = self.liveQuery(store.rows.all, {}, { first: limit });
	const sent = self.liveQuery(store.sent.all, {}, { first: limit * recent });
	const busy = new Set<string>();
	self.open(
		async (context) => {
			const tick = () => {
				if (context.abortSignal?.aborted) return;
				const now = Date.now();
				const rows = all.value?.rows ?? [];
				const ordered = rows
					.filter((row) => ready(row, now))
					.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
				for (const item of ordered) {
					// 同一对话一次只投一条。新对话建好后会换成真实的会话，所以也按消息编号占位。
					const lanes = item.start ? [item.id] : [item.id, `${item.session}/${item.conversation}`];
					if (lanes.some((lane) => busy.has(lane))) continue;
					for (const lane of lanes) busy.add(lane);
					const send = async () => {
						let mail = await store.claim(keyOf(item), context);
						if (!mail) return;
						const began = async (session: SessionId) => {
							const next = await store.began({ ...keyOf(mail as Mail), session }, context);
							if (next) mail = next;
							return next;
						};
						// 新对话要建目录、启动会话进程，多给些时间。
						const time = AbortSignal.timeout(mail.start ? 120_000 : 30_000);
						try {
							const signal = AbortSignal.any([context.abortSignal!, time]);
							const ok = await deliver(mail, runtime.value.host, began, withAbortSignal(signal, context));
							if (ok && mail.awake) delivered();
							await (ok ? store.done : store.drop)(keyOf(mail), context);
						} catch (err) {
							if (context.abortSignal?.aborted) return;
							const why = time.aborted ? { problem: "等了太久，没有完成" } : explain(err);
							await store.fail({ ...keyOf(mail), ...why }, context);
						}
					};
					send()
						.catch((err) => {
							if (!context.abortSignal?.aborted) reportError("更新定时投递状态失败", err, context);
						})
						.finally(() => {
							for (const lane of lanes) busy.delete(lane);
						});
				}
			};
			const prune = async () => {
				await store.purge({ before: Date.now() - undoable }, context);
				const rows = (all.value?.rows ?? []).filter((row) => !row.start);
				const past = sent.value?.rows ?? [];
				const workspaces = [...new Set([...rows, ...past].map((row) => row.session))];
				if (!workspaces.length) return;
				const list = await things.archivedOf({ workspaces }, context);
				const active = new Set<string>(list.filter((row) => !row.archived).map((row) => row.workspace));
				for (const row of rows) if (!active.has(row.session)) await store.drop(keyOf(row), context);
				for (const { person, id, session } of past)
					if (!active.has(session)) await store.forget({ person, id }, context);
			};
			return [
				setInterval(tick, 2000),
				setInterval(() => {
					prune().catch((err) => {
						if (!context.abortSignal?.aborted) reportError("清理定时消息失败", err, context);
					});
				}, 15_000),
			];
		},
		(timers) => {
			for (const timer of timers) clearInterval(timer);
		},
	);
	return self.derive([all], ([{ rows }]) =>
		rows.some((m) => m.awake && (m.status === "pending" || m.status === "sending")),
	);
}
