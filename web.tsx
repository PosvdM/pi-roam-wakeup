import { Button, Composer, IconButton } from "@earendil-works/elanor-react";
import { type Context, defineFacet, type SessionId, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { type LocationChoice, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ErrorLine,
	type Held,
	SheetFrame,
	useAction,
	useHeld,
	useLinks,
	useSheet,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { firstOffered, ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { LocationPicker, useNearestDefaults, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useState } from "react";
import { localTime, missedMinutes, parseTime, readDraft, timeError } from "./draft.ts";
import { type Destination, type Message, maxText, Outbox } from "./outbox.ts";
import { wakeup } from "./plugin.ts";
import { resetTime } from "./quota.ts";
import styles from "./web.module.css";

export default defineFacet((_, self) => {
	composerPart(self, { slot: "controls", part: wakeup.id("schedule"), component: Clock });
});

type Where = ComposerButtonProps["where"];
const details = ["entries", "canKeepAwake"] as const;
type Box = Held<typeof Outbox, typeof details>;
const dateLabel = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });
const keyOf = ({ id, revision }: Message) => ({ id, revision });

function Clock({ where }: ComposerButtonProps) {
	const sheet = useSheet();
	const box = useHeld(Outbox, {}, ["pending"]);
	const count =
		box.kind === "ready"
			? box.held.data.pending.filter(
					(item) => !where.session || (item.session === where.session && item.conversation === where.conversation),
				).length
			: 0;
	const title = count ? `定时发送 · ${count} 条待处理` : "定时发送";
	return (
		<>
			<IconButton
				aria-label={title}
				title={title}
				hierarchy="tertiary"
				onClick={(event) => {
					// 窄屏上按钮可能在“更多”里。点击冒泡会连同面板一起卸载。
					event.stopPropagation();
					sheet.open("schedule");
				}}
				data-wakeup-clock=""
			>
				<svg
					aria-hidden="true"
					width="19"
					height="19"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
				>
					<circle cx="12" cy="12" r="9" />
					<path d="M12 6.5V12l3.5 2" />
					{count > 0 && <circle cx="19.5" cy="4.5" r="3.2" fill="currentColor" stroke="none" />}
				</svg>
			</IconButton>
			{sheet.isOpen("schedule") && (
				<Panel key={`${where.workspace}/${where.conversation}`} where={where} onClose={sheet.close} />
			)}
		</>
	);
}

function Panel({ where, onClose }: { where: Where; onClose: () => void }) {
	const hold = useHeld(Outbox, {}, details);
	const actions = Composer.useActions();
	const [draft] = useState(() => readDraft(actions.getValue()));
	const saved = () => {
		// 只清掉打开面板时读到的草稿，不覆盖等待中写入的新内容。
		// 中文输入法上屏会产生新的数组，按正文和编辑器长度比较。
		const current = readDraft(actions.getValue());
		if (draft?.length && current?.text === draft.text && current.length === draft.length) {
			actions.insert([], { at: { start: 0, end: draft.length } });
			actions.clearHistory();
		}
		onClose();
	};
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: React 弹层事件仍向输入框冒泡，须在标题栏和正文的共同外层拦截。
		// biome-ignore lint/a11y/useKeyWithClickEvents: 容器不执行操作。
		<span
			style={{ display: "contents" }}
			onClick={(event) => event.stopPropagation()}
			onMouseDown={(event) => event.stopPropagation()}
		>
			<SheetFrame title="定时发送" onClose={onClose}>
				<div className={styles.popup} data-wakeup-panel="">
					{hold.kind === "ready" ? (
						<Mailbox box={hold.held} where={where} draft={draft?.text} saved={saved} />
					) : (
						<p>
							{hold.kind === "loading"
								? "正在读取待发送消息…"
								: hold.kind === "failed"
									? hold.error
									: "无法读取待发送消息"}
						</p>
					)}
				</div>
			</SheetFrame>
		</span>
	);
}

type Props = { box: Box; where: Where; draft: string | undefined; saved: () => void };
function Mailbox({ box, where, draft, saved }: Props) {
	const entries = box.data.entries;
	const [view, setView] = useState<"compose" | "list" | Message>(() =>
		entries.length && draft !== undefined && !draft.trim() ? "list" : "compose",
	);
	const action = useAction(box);
	const edit = typeof view === "object" ? view : undefined;
	const target =
		where.session && where.conversation ? { session: where.session, conversation: where.conversation } : undefined;
	const form: FormProps = { box, initial: draft ?? "", done: saved, action };
	return (
		<>
			<div className={styles.tabs}>
				<Button
					disabled={action.pending}
					hierarchy={view === "compose" ? "secondary" : "tertiary"}
					onClick={() => setView("compose")}
				>
					{where.session ? "发给 Agent" : "新建任务"}
				</Button>
				<Button
					disabled={action.pending}
					data-wakeup-list=""
					hierarchy={view === "list" ? "secondary" : "tertiary"}
					onClick={() => setView("list")}
				>
					待发送 · {entries.length}
				</Button>
			</div>
			{/* 切到列表后仍保留未提交的正文、目录和模型。 */}
			<div hidden={view !== "compose"}>
				{draft === undefined ? (
					<p>定时发送只支持文本。请先移除附件和 @ 提及，输入框里的草稿已保留。</p>
				) : target ? (
					<Existing {...form} target={target} />
				) : (
					<Start {...form} workspace={where.workspace} />
				)}
			</div>
			{view === "list" && <Queue box={box} edit={setView} action={action} />}
			{edit && <Existing {...form} edit={edit} target={edit} initial={edit.text} done={() => setView("list")} />}
			<ErrorLine text={action.error} />
		</>
	);
}

function Name({ session }: { session: SessionId }) {
	const workspace = useWorkspace(session, ["info"]);
	return workspace.kind === "ready" ? workspace.held.data.info.name : `会话 …${session.slice(-6)}`;
}

function Queue({
	box,
	edit,
	action,
}: {
	box: Box;
	edit: (item: Message) => void;
	action: ReturnType<typeof useAction>;
}) {
	const links = useLinks();
	const entries = box.data.entries;
	if (!entries.length) return <p className={styles.note}>没有待发送的消息。</p>;
	return (
		<div className={styles.queue}>
			{entries.map((item) => (
				<article key={item.id} className={styles.card}>
					<div className={styles.row}>
						<strong>{dateLabel(item.at)}</strong>
						<button
							className={styles.link}
							type="button"
							onClick={() => links.open({ kind: "workspace", workspace: item.session })}
						>
							<Name session={item.session} />
						</button>
					</div>
					<div className={styles.preview}>{item.text}</div>
					<div className={styles.note}>
						{item.status === "expired"
							? "已错过，未发送"
							: item.status === "failed"
								? "未确认送达，请检查对话后重试"
								: item.status === "sending"
									? "投递中，停止重试不能撤回已发出的消息"
									: `${item.awake ? "等待时防睡眠 · " : ""}${item.catchUp ? "错过后补发" : "错过不补发"}`}{" "}
						· 对话 #{item.conversation}
					</div>
					<div className={styles.buttons}>
						{(item.status === "pending" || item.status === "expired") && (
							<Button hierarchy="tertiary" disabled={action.pending} onClick={() => edit(item)}>
								编辑
							</Button>
						)}
						{item.status !== "sending" && (
							<Button
								hierarchy="secondary"
								disabled={action.pending}
								onClick={() => void action.run((ctx) => box.plain.now(keyOf(item), ctx))}
							>
								{item.status === "failed" ? "重试" : "立即发送"}
							</Button>
						)}
						<Button
							hierarchy="tertiary"
							semantic="negative"
							disabled={action.pending}
							onClick={() => void action.run((ctx) => box.plain.cancel(keyOf(item), ctx))}
						>
							{item.status === "sending" ? "停止重试" : "取消"}
						</Button>
					</div>
				</article>
			))}
		</div>
	);
}

type FormProps = { box: Box; edit?: Message; initial: string; done: () => void; action: ReturnType<typeof useAction> };
function Existing({ target, ...form }: FormProps & { target: Destination }) {
	const agent = useSessionAgent(target.session, ["conversations", "archivedSubagents"]);
	const info =
		agent.kind === "ready"
			? agent.held.data.conversations.rows.find((row) => row.conversation === target.conversation)
			: undefined;
	const archived =
		agent.kind === "ready" &&
		agent.held.data.archivedSubagents.rows.some((row) => row.conversation === target.conversation);
	const reset =
		info?.run.kind === "failed" && info.run.detail ? resetTime(info.run.detail, info.lastActivityAt) : undefined;
	return (
		<Editor {...form} destination={async () => target} reset={reset} disabled={archived}>
			{archived && <ErrorLine text="子代理已归档，请先恢复再预约。" />}
			<div className={styles.note}>
				{form.edit ? "编辑待发消息：" : "发送至："}
				<Name session={target.session} />
				{info?.name ? ` · ${info.name}` : ""} · 对话 #{target.conversation}
			</div>
		</Editor>
	);
}

function Start({ workspace, ...form }: FormProps & { workspace: WorkspaceId }) {
	const [created, setCreated] = useState<SessionId>();
	const place = useWorkspace(workspace, ["info"]);
	const make = place.kind === "ready" ? place.held.can.make : undefined;
	const nearest = useNearestDefaults(workspace);
	const defaults = nearest.kind === "ready" ? nearest.defaults : undefined;
	const offered = useSessionModels(workspace, "new");
	const models = offered.kind === "ready" ? offered.rows : undefined;
	const [picked, setPicked] = useState<ModelChoice>();
	const [location, setLocation] = useState<LocationChoice>();
	const model = picked ?? defaults?.model ?? firstOffered(models);
	const problem = () => {
		if (place.kind === "failed") return place.error;
		if (place.kind === "unavailable" || (place.kind === "ready" && !make)) return "无法在这里创建会话。";
		if (nearest.kind === "failed") return nearest.error;
		if (offered.kind === "failed") return offered.error;
		if (offered.kind === "unavailable") return offered.why ?? "无法读取可用模型。";
		if (models && !model) return "没有可用的模型，请先配置模型。";
		return undefined;
	};
	const destination = async (ctx: Context, at: number) => {
		if (created) return { session: created, conversation: ROOT_MAIN };
		if (!make || !model || nearest.kind !== "ready") throw new Error("请确认工作区和模型");
		const result = await make.makeWorkspace(
			{
				kind: SessionWorkspace.name,
				name: `定时任务 · ${dateLabel(at)}`,
				input: {
					model,
					nameFromFirstMessage: true,
					...(defaults?.shared === false ? { shared: false } : {}),
					...(location ? { location } : {}),
				},
			},
			ctx,
		);
		const session = sessionOf(result.workspace);
		setCreated(session);
		return { session, conversation: ROOT_MAIN };
	};
	return (
		<Editor
			{...form}
			destination={destination}
			disabled={!created && (!make || !model || nearest.kind !== "ready" || !models)}
		>
			{created ? (
				<div className={styles.note}>
					会话已创建：
					<Name session={created} />
					。再次提交会使用这个会话。
				</div>
			) : (
				<>
					<div className={styles.note}>现在创建空会话，到点再发第一条消息。模型和目录以这里为准。</div>
					<div className={styles.picks}>
						<span>{place.kind === "ready" ? place.held.data.info.name : "工作区"}</span>
						<LocationPicker
							workspace={workspace}
							look="pill"
							takes="choice"
							value={location ?? defaults?.location ?? null}
							onChange={setLocation}
						/>
						<ModelPicker models={models} value={model} variant="ghost" onChange={setPicked} />
					</div>
					<ErrorLine text={problem()} />
				</>
			)}
		</Editor>
	);
}

function Editor({
	box,
	edit,
	initial,
	done,
	action,
	children,
	destination,
	disabled,
	reset,
}: FormProps & {
	children: ReactNode;
	destination: (ctx: Context, at: number) => Promise<Destination>;
	disabled?: boolean;
	reset?: number;
}) {
	const [text, setText] = useState(initial);
	const [value, setValue] = useState(() => localTime(edit?.at ?? Date.now() + 30 * 60_000));
	const [quota, setQuota] = useState(false);
	const [awake, setAwake] = useState(box.data.canKeepAwake && (edit?.awake ?? true));
	const [catchUp, setCatchUp] = useState(edit?.catchUp ?? true);
	const [error, setError] = useState<string>();
	const at = parseTime(value, quota);
	const choose = (minutes: number) => {
		setQuota(minutes === 0);
		setValue(
			minutes
				? localTime(Date.now() + minutes * 60_000)
				: reset && !timeError(reset + 30_000, Date.now())
					? localTime(reset)
					: "",
		);
		setError(undefined);
	};
	const save = async () => {
		const issue = timeError(at, Date.now());
		setError(issue);
		if (issue) return;
		const result = await action.run(async (ctx) => {
			const draft = { text, at, awake, catchUp };
			if (edit) return box.plain.edit({ ...keyOf(edit), ...draft }, ctx);
			return box.plain.create({ ...(await destination(ctx, at)), ...draft }, ctx);
		});
		if (result.kind === "done") done();
	};
	return (
		<fieldset disabled={action.pending} className={styles.editor}>
			{children}
			<textarea
				className={styles.text}
				disabled={action.pending}
				value={text}
				onChange={(e) => setText(e.target.value)}
				aria-label="消息内容"
				placeholder="写给 Agent 的消息…"
				rows={4}
			/>
			{text.startsWith("/") && (
				<output className={styles.note}>定时发送会保留原文，不展开提示模板，也不执行斜杠命令。</output>
			)}
			<div className={styles.picks}>
				<Button hierarchy="secondary" onClick={() => choose(30)}>
					30 分钟后
				</Button>
				<Button hierarchy="secondary" onClick={() => choose(60)}>
					1 小时后
				</Button>
				<Button
					aria-pressed={quota}
					hierarchy={quota ? "primary" : "secondary"}
					onClick={() => (quota ? setQuota(false) : choose(0))}
				>
					额度重置后
				</Button>
			</div>
			<label className={styles.row}>
				{quota ? "额度重置时间" : "发送时间"}
				<input
					className={styles.date}
					aria-label={quota ? "额度重置时间" : "发送时间"}
					type="datetime-local"
					step="1"
					value={value}
					onChange={(e) => {
						setValue(e.target.value);
						setError(undefined);
					}}
				/>
			</label>
			<div className={styles.note}>
				{quota && !value ? "请输入重置时间。" : ""}
				{quota ? "重置后 30 秒发送。" : ""}
				{Number.isFinite(at) ? `预计 ${dateLabel(at)} 发送` : ""}（
				{Intl.DateTimeFormat().resolvedOptions().timeZone}）
			</div>
			{box.data.canKeepAwake && (
				<label className={styles.check}>
					<input type="checkbox" checked={awake} onChange={(e) => setAwake(e.target.checked)} />
					等待期间阻止电脑自动睡眠
				</label>
			)}
			<label className={styles.check}>
				<input type="checkbox" checked={catchUp} onChange={(e) => setCatchUp(e.target.checked)} />
				错过超过 {missedMinutes} 分钟，恢复后仍补发
			</label>
			<ErrorLine text={text.length > maxText ? `内容最多 ${maxText} 个字符` : error} />
			<div className={styles.row}>
				<span className={styles.note}>以你的身份发给 Agent</span>
				<Button
					data-wakeup-save=""
					hierarchy="primary"
					pending={action.pending}
					disabled={disabled || !text.trim() || text.length > maxText}
					onClick={() => void save()}
				>
					{edit ? "保存修改" : "确认定时发送"}
				</Button>
			</div>
		</fieldset>
	);
}
