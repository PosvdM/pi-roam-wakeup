import { Button } from "@earendil-works/elanor-react";
import type { Context, JsonObject, SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { ErrorLine, plugin, useAction, useLinks, useMessageText, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { LocationPicker, useConversationLocation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { TranscriptColumn } from "@earendil-works/pi-roam/v1/web/transcript";
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Box, isStuck, keyOf, PlaceName, problemOf, stateOf, useBox, useNow, usePi } from "./box.ts";
import { Editor, type EditorHandle } from "./editor.tsx";
import { type Chat, type Message, type Start, said } from "./outbox.ts";
import { wakeup } from "./plugin.ts";
import { type Choice, folderOf, machineOf, type Options, Switches, useStart } from "./start.tsx";
import { dayTime, type Fields, fieldsOf, minute, parseFields, sameFields, second, timeError } from "./time.ts";
import styles from "./web.module.css";
import { TimeFields } from "./when.tsx";

const MAIN = ["main"] as const;
const SUBAGENTS = ["subagents"] as const;
const READ = ["entries", "sent", "canKeepAwake"] as const;

type Editing = Choice & {
	/** 打开编辑时的样子。提及的 `subject` 类型是 `unknown`，它从服务端读来，一定是 JSON。 */
	readonly item: Message & JsonObject;
	readonly options: Options;
	readonly fields: Fields;
};
/** 正在改的几条，按编号记。去别的页面再回来，还停在编辑里。 */
const Editing = plugin(wakeup.name).pageSlot<Readonly<Record<string, Editing>>>("editing", { initial: {} });

/** 内容和设置，不含投递状态。 */
const contentOf = ({ to, parts, at, awake, catchUp }: Message) => JSON.stringify([to, parts, at, awake, catchUp]);
/** 点过的按钮没了，焦点交给换上来的第一个。正在别处打字就不动。 */
function focusFirst(acts: HTMLElement | null) {
	if (document.activeElement === document.body) acts?.querySelector("button")?.focus();
}

type Props = { readonly start: () => void };
export function Manage(props: Props) {
	const box = useBox(READ);
	return box.kind === "ready" ? <Lists {...props} box={box.held} /> : <ErrorLine text={problemOf(box)} />;
}
function Lists({ box, start }: Props & { readonly box: Box<typeof READ> }) {
	const { entries, sent, canKeepAwake } = box.data;
	// 刚取消的留在原处，离开页面前都能撤销。版本号已经是取消以后的。
	const [cancelled, setCancelled] = useState<readonly Message[]>([]);
	const [editing, setEditing] = usePageSlot(Editing);
	const [changed, setChanged] = useState<string>();
	const [keyed, setKeyed] = useState<string>();
	const [seen] = useState(() => new Set(sent.map(({ id }) => id)));
	const gone = cancelled.filter(
		(item) => !entries.some(({ id, revision }) => id === item.id && revision >= item.revision),
	);
	// 撤销后又在列表里，就不再记着。否则等它发出去，会变回「已取消」。
	useEffect(() => {
		if (gone.length < cancelled.length) setCancelled(gone);
	}, [gone, cancelled]);
	const rows = [
		...entries
			.filter(({ id }) => !gone.some((item) => item.id === id))
			// 正在改的一直留在原来那一组，挪走的话输入框会重新打开。
			.map((item) => editing[item.id]?.item ?? item),
		...gone,
	].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
	const row = (item: Message) => {
		// 用键盘操作时，焦点要跟到换上来的按钮。鼠标点的不用，免得多出一圈焦点框。
		const acted = () => setKeyed(document.activeElement?.matches(":focus-visible") ? item.id : undefined);
		const value = editing[item.id];
		if (value?.item === item)
			return (
				<EditRow
					key={item.id}
					box={box}
					canKeepAwake={canKeepAwake}
					value={value}
					live={entries.find(({ id }) => id === item.id) ?? item}
					acted={acted}
					close={(saved) => {
						setEditing(({ [item.id]: _, ...others }) => others);
						if (saved) setChanged(item.id);
					}}
				/>
			);
		return (
			<Row
				key={item.id}
				box={box}
				item={item}
				gone={gone.includes(item)}
				fresh={changed === item.id}
				keyed={keyed === item.id}
				acted={acted}
				edit={() => {
					const { status, at, awake, catchUp } = item;
					const fields = fieldsOf(status === "pending" ? at : Date.now() + 30 * minute);
					const value = { item: item as Editing["item"], options: { awake, catchUp }, fields };
					setEditing((now) => ({ ...now, [item.id]: value }));
				}}
				cancel={(on) =>
					setCancelled((list) => {
						const others = list.filter(({ id }) => id !== item.id);
						return on ? [...others, { ...item, revision: item.revision + 1 }] : others;
					})
				}
				restored={() => setChanged(item.id)}
			/>
		);
	};
	const stuck = rows.filter(isStuck);
	const waiting = rows.filter((item) => !isStuck(item));
	return (
		<TranscriptColumn>
			<div className={styles.manage} data-wakeup-manage="">
				{stuck.length > 0 && <Group name="需要处理">{stuck.map(row)}</Group>}
				{waiting.length > 0 ? (
					<Group name="待发送">{waiting.map(row)}</Group>
				) : (
					<p className={styles.empty}>
						没有待发送的消息。
						<button type="button" className={styles.act} onClick={start}>
							安排一个新对话
						</button>
					</p>
				)}
				{sent.length > 0 && (
					<Group name="最近发出">
						{sent.map(({ id, at, text, session }) => (
							<SentRow key={id} at={at} text={text} session={session} fresh={!seen.has(id)} />
						))}
					</Group>
				)}
			</div>
		</TranscriptColumn>
	);
}

function Group({ name, children }: { readonly name: string; readonly children: ReactNode }) {
	return (
		<section className={styles.group}>
			<h2>{name}</h2>
			<ul>{children}</ul>
		</section>
	);
}

type RowProps = {
	readonly box: Box;
	readonly item: Message;
	readonly gone: boolean;
	readonly fresh: boolean;
	/** 刚用键盘操作过这一条。 */
	readonly keyed: boolean;
	readonly acted: () => void;
	readonly edit: () => void;
	readonly cancel: (on: boolean) => void;
	readonly restored: () => void;
};
function Row({ box, item, gone, fresh, keyed, acted, edit, cancel, restored }: RowProps) {
	const now = useNow();
	const action = useAction(box);
	const text = useMessageText();
	const { status, to, at, problem, words } = item;
	const stuck = isStuck(item);
	const state = gone ? undefined : stateOf(item, now);
	// 等结果时不设 `disabled`，否则按钮会丢掉焦点。
	const act = (label: string, onClick: () => void, className?: string) => (
		<button
			type="button"
			className={className}
			aria-disabled={action.pending}
			onClick={() => action.pending || onClick()}
		>
			{label}
		</button>
	);
	const remove = async () => {
		acted();
		cancel(true);
		const result = await action.run((ctx) => box.plain.cancel(keyOf(item), ctx));
		if (result.kind !== "done") cancel(false);
	};
	const undo = async () => {
		acted();
		const result = await action.run((ctx) => box.plain.restore(keyOf(item), ctx));
		if (result.kind === "done") restored();
	};
	const acts = () => {
		if (gone)
			return (
				<>
					<span>已{stuck ? "删除" : status === "sending" ? "停止" : "取消"}</span>
					{act("撤销", undo, styles.act)}
				</>
			);
		// 正在投递的不能取消。失败后等着重试的可以停下。
		if (status === "sending") return problem ? act("停止重试", remove) : null;
		return (
			<>
				{(status !== "failed" || to.kind === "new") && act("编辑", edit)}
				{act("立即发送", () => action.run((ctx) => box.plain.now(keyOf(item), ctx)))}
				{act(stuck ? "删除" : "取消", remove)}
			</>
		);
	};
	const facts = [
		state && <b key="state">{state}</b>,
		!gone && problem && (
			<span key="why" title={problem}>
				{(words ? text(words) : problem).replace(/。$/, "")}
			</span>
		),
		to.kind === "new" ? <NewChatFacts key="to" start={to} /> : <ChatName key="to" chat={to} />,
		!item.catchUp && !stuck && "错过不补发",
	].filter(Boolean);
	return (
		<li
			className={styles.row}
			data-gone={gone ? "" : undefined}
			data-fresh={fresh ? "" : undefined}
			data-wakeup-row={gone ? "cancelled" : status}
		>
			<Time at={at} now={now} precise={!stuck} />
			<p className={styles.what}>{said(item.parts)}</p>
			<div key={gone ? "gone" : "here"} ref={keyed ? focusFirst : undefined} className={styles.acts}>
				{acts()}
			</div>
			<p className={styles.meta}>
				{facts.map((fact, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: 只是一串文字，没有自己的状态。
					<Fragment key={index}>
						{index > 0 && " · "}
						{fact}
					</Fragment>
				))}
			</p>
			<ErrorLine text={action.error} />
		</li>
	);
}

function Time({ at, now, precise }: { readonly at: number; readonly now: number; readonly precise: boolean }) {
	return (
		<time dateTime={new Date(at).toISOString()}>
			{dayTime(at, now)}
			{precise && <small>{second(at)}</small>}
		</time>
	);
}

type SentRowProps = {
	readonly at: number;
	readonly text: string;
	readonly session: SessionId;
	readonly fresh: boolean;
};
function SentRow({ at, text, session, fresh }: SentRowProps) {
	const links = useLinks();
	const now = useNow();
	return (
		<li className={styles.row} data-fresh={fresh ? "" : undefined} data-wakeup-row="sent">
			<Time at={at} now={now} precise={false} />
			<p className={styles.what}>{text}</p>
			<div className={styles.acts}>
				<a href={links.href({ kind: "workspace", workspace: session })}>打开对话</a>
			</div>
		</li>
	);
}

function ChatName({ chat: { session, conversation } }: { readonly chat: Chat }) {
	const links = useLinks();
	const agent = useSessionAgent(session, MAIN);
	const main = agent.kind === "ready" ? agent.held.data.main : null;
	return (
		<>
			发到{" "}
			<a href={links.href({ kind: "workspace", workspace: session })}>
				<PlaceName workspace={session} />
			</a>
			{main !== null && main !== conversation && <HelperName session={session} conversation={conversation} />}
		</>
	);
}
function HelperName({ session, conversation }: Pick<Chat, "session" | "conversation">) {
	const agent = useSessionAgent(session, SUBAGENTS);
	if (agent.kind !== "ready") return null;
	const name = agent.held.data.subagents.rows.find((row) => row.conversation === conversation)?.name;
	return name ? ` 的子代理「${name}」` : null;
}
function NewChatFacts({ start: { workspace, model, location } }: { readonly start: Start }) {
	const pi = usePi();
	const offered = useSessionModels(workspace, "new");
	const name =
		offered.kind === "ready"
			? offered.rows
					.find(({ provider }) => provider === model.provider)
					?.models.find((item) => item.model === model.model)?.name
			: undefined;
	return (
		<>
			{pi && workspace !== pi ? (
				<>
					在「
					<PlaceName workspace={workspace} />
					」新建对话
				</>
			) : (
				"新对话"
			)}
			{` · ${name ?? model.model} · `}
			<LocationPicker workspace={workspace} look="phrase" takes="choice" value={location ?? null} />
		</>
	);
}

type EditRowProps = {
	readonly box: Box;
	readonly canKeepAwake: boolean;
	readonly value: Editing;
	/** 这一条现在的样子。 */
	readonly live: Message;
	readonly change: (part: Partial<Editing>) => void;
	readonly acted: () => void;
	readonly close: (saved: boolean) => void;
};
function EditRow(row: Omit<EditRowProps, "change">) {
	const { id, to } = row.value.item;
	const [, setEditing] = usePageSlot(Editing);
	const change = useCallback(
		(part: Partial<Editing>) => setEditing((now) => (now[id] ? { ...now, [id]: { ...now[id], ...part } } : now)),
		[setEditing, id],
	);
	const props = { ...row, change };
	return to.kind === "new" ? <EditNew {...props} to={to} /> : <EditChat {...props} to={to} />;
}
function EditNew({ to, ...props }: EditRowProps & { readonly to: Start }) {
	const { start, location, pickers } = useStart(to.workspace, props.value, props.change, to);
	return (
		<EditForm
			{...props}
			to={start ?? to}
			machine={machineOf(location)}
			folder={folderOf(location)}
			pickers={pickers}
		/>
	);
}
function EditChat({ to, ...props }: EditRowProps & { readonly to: Chat }) {
	const place = useConversationLocation(to.session, to.conversation);
	const location = place.kind === "ready" ? place.chosen : undefined;
	return <EditForm {...props} to={to} machine={location?.machine} folder={location} />;
}

type EditFormProps = EditRowProps & {
	readonly to: Message["to"];
	readonly machine: MachineId | undefined;
	readonly folder: Location | null | undefined;
	readonly pickers?: ReactNode;
};
function EditForm({ box, canKeepAwake, value, live, change, acted, close, ...props }: EditFormProps) {
	const { to, machine, folder, pickers } = props;
	const { item, options, fields } = value;
	const editor = useRef<EditorHandle>(null);
	const kept = item.status === "pending" ? item.at : undefined;
	const [empty, setEmpty] = useState(false);
	// 没改时间就保留原来的秒。
	const due = kept !== undefined && sameFields(fields, fieldsOf(kept)) ? kept : parseFields(fields);
	const footer = useMemo(
		() => (
			<>
				{pickers}
				<Switches value={options} change={(options) => change({ options })} canKeepAwake={canKeepAwake} />
			</>
		),
		[pickers, options, canKeepAwake, change],
	);
	const save = async (parts: Message["parts"], ctx: Context) => {
		acted();
		const issue = timeError(due, Date.now());
		if (issue) throw new Error(issue);
		const plan = { to, parts, at: due, ...options, awake: options.awake && canKeepAwake };
		// 只是投递状态变了，照常保存。内容在别处改过，就交打开时的版本号，由服务端拒绝。
		const base = contentOf(live) === contentOf(item) ? live : item;
		await box.plain.edit({ ...keyOf(base), ...plan }, ctx);
		close(true);
	};
	return (
		<li className={styles.row} data-wakeup-row="editing">
			<EditTime at={item.at} precise={!isStuck(item)} />
			<div className={styles.edit}>
				<Editor
					ref={editor}
					// 带上版本号。上次没改完的草稿，只在内容没变时接着用。
					draft={`${wakeup.name}/edit/${item.id}/${item.revision}`}
					workspace={to.kind === "new" ? to.workspace : to.session}
					machine={machine}
					folder={folder}
					initial={item.parts}
					footer={footer}
					change={setEmpty}
					send={save}
				/>
				<div className={styles.line}>
					<EditFields value={fields} change={(fields) => change({ fields })} at={due}>
						{(bad) => (
							<span className={styles.buttons}>
								<Button
									hierarchy="primary"
									disabled={empty || bad !== undefined}
									onClick={() => editor.current?.submit()}
								>
									保存
								</Button>
								<Button
									hierarchy="tertiary"
									onClick={() => {
										acted();
										editor.current?.clear();
										close(false);
									}}
								>
									不改了
								</Button>
							</span>
						)}
					</EditFields>
				</div>
			</div>
		</li>
	);
}
/** 下面两个每秒重画，单独拆开，不影响正在写的内容。 */
function EditTime({ at, precise }: { readonly at: number; readonly precise: boolean }) {
	return <Time at={at} now={useNow()} precise={precise} />;
}
type EditFieldsProps = {
	readonly value: Fields;
	readonly change: (value: Fields) => void;
	readonly at: number;
	/** 时间不能用时，`bad` 是原因。 */
	readonly children: (bad: string | undefined) => ReactNode;
};
function EditFields({ value, change, at, children }: EditFieldsProps) {
	const now = useNow();
	const bad = timeError(at, now);
	return (
		<>
			<TimeFields value={value} change={change} now={now} />
			{children(bad)}
			{bad && <span className={styles.bad}>{bad}</span>}
		</>
	);
}
