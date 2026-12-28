import { Button } from "@earendil-works/elanor-react";
import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { ErrorLine, useAction, useLinks, useMessageText, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { LocationPicker, useConversationLocation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { TranscriptColumn } from "@earendil-works/pi-roam/v1/web/transcript";
import { Fragment, type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { type Box, isStuck, keyOf, problemOf, stateOf, useBox, useNow, usePi } from "./box.ts";
import { Editor, type EditorHandle } from "./editor.tsx";
import { type Chat, type Message, type Start, said } from "./outbox.ts";
import { wakeup } from "./plugin.ts";
import { type Choice, folderOf, machineOf, type Options, Switches, useStart } from "./start.tsx";
import { dayTime, fieldsOf, minute, parseFields, sameFields, second, timeError } from "./time.ts";
import styles from "./web.module.css";
import { TimeFields } from "./when.tsx";

const INFO = ["info"] as const;
const MAIN = ["main"] as const;
const SUBAGENTS = ["subagents"] as const;

const READ = ["entries", "sent", "canKeepAwake"] as const;
type Props = { readonly start: () => void };
export function Manage(props: Props) {
	const box = useBox(READ);
	return box.kind === "ready" ? <Lists {...props} box={box.held} /> : <ErrorLine text={problemOf(box)} />;
}
function Lists({ box, start }: Props & { readonly box: Box<typeof READ> }) {
	const { entries, sent, canKeepAwake } = box.data;
	// 刚取消的留在原处，离开页面前都能撤销。版本号已经是取消以后的。
	const [cancelled, setCancelled] = useState<readonly Message[]>([]);
	const [editing, setEditing] = useState<string>();
	const [changed, setChanged] = useState<string>();
	const [seen] = useState(() => new Set(sent.map(({ id }) => id)));
	const gone = cancelled.filter(
		(item) => !entries.some(({ id, revision }) => id === item.id && revision >= item.revision),
	);
	const rows = [...entries.filter(({ id }) => !gone.some((item) => item.id === id)), ...gone].sort(
		(a, b) => a.at - b.at || a.id.localeCompare(b.id),
	);
	const row = (item: Message) => {
		const off = gone.includes(item);
		if (editing === item.id && !off)
			return (
				<EditRow
					key={item.id}
					box={box}
					canKeepAwake={canKeepAwake}
					item={item}
					close={(saved) => {
						setEditing(undefined);
						if (saved) setChanged(item.id);
					}}
				/>
			);
		return (
			<Row
				key={item.id}
				box={box}
				item={item}
				gone={off}
				fresh={changed === item.id}
				edit={() => setEditing(item.id)}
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
	readonly edit: () => void;
	readonly cancel: (on: boolean) => void;
	readonly restored: () => void;
};
function Row({ box, item, gone, fresh, edit, cancel, restored }: RowProps) {
	const now = useNow();
	const action = useAction(box);
	const text = useMessageText();
	const { status, to, at, problem, words } = item;
	const stuck = isStuck(item);
	const state = gone ? undefined : stateOf(item, now);
	const act = (label: string, onClick: () => void) => (
		<button type="button" disabled={action.pending} onClick={onClick}>
			{label}
		</button>
	);
	const remove = async () => {
		cancel(true);
		const result = await action.run((ctx) => box.plain.cancel(keyOf(item), ctx));
		if (result.kind !== "done") cancel(false);
	};
	const undo = async () => {
		const result = await action.run((ctx) => box.plain.restore(keyOf(item), ctx));
		if (result.kind === "done") restored();
	};
	const acts = () => {
		if (gone)
			return (
				<>
					<span>已{stuck ? "删除" : status === "sending" ? "停止" : "取消"}</span>
					<button type="button" className={styles.act} disabled={action.pending} onClick={undo}>
						撤销
					</button>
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
			<div className={styles.acts}>{acts()}</div>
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

function PlaceName({ workspace }: { readonly workspace: Start["workspace"] }) {
	const place = useWorkspace(workspace, INFO);
	return place.kind === "ready" ? place.held.data.info.name : null;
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
	readonly item: Message;
	readonly close: (saved: boolean) => void;
};
function EditRow({ item, ...props }: EditRowProps) {
	const { to } = item;
	return to.kind === "new" ? <EditNew {...props} item={item} to={to} /> : <EditChat {...props} item={item} to={to} />;
}
function EditNew({ to, ...props }: EditRowProps & { readonly to: Start }) {
	const [choice, setChoice] = useState<Choice>({});
	const change = useCallback((part: Choice) => setChoice((now) => ({ ...now, ...part })), []);
	const { start, location, pickers } = useStart(to.workspace, choice, change, to);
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
function EditForm({ box, canKeepAwake, item, close, to, machine, folder, pickers }: EditFormProps) {
	const editor = useRef<EditorHandle>(null);
	const { status, at, awake, catchUp } = item;
	const kept = status === "pending" ? at : undefined;
	const [options, setOptions] = useState<Options>({ awake, catchUp });
	const [fields, setFields] = useState(() => fieldsOf(kept ?? Date.now() + 30 * minute));
	const [empty, setEmpty] = useState(false);
	// 没改时间就保留原来的秒。
	const due = kept !== undefined && sameFields(fields, fieldsOf(kept)) ? kept : parseFields(fields);
	const footer = useMemo(
		() => (
			<>
				{pickers}
				<Switches value={options} change={setOptions} canKeepAwake={canKeepAwake} />
			</>
		),
		[pickers, options, canKeepAwake],
	);
	const save = async (parts: Message["parts"], ctx: Context) => {
		const issue = timeError(due, Date.now());
		if (issue) throw new Error(issue);
		const plan = { to, parts, at: due, ...options, awake: options.awake && canKeepAwake };
		await box.plain.edit({ ...keyOf(item), ...plan }, ctx);
		close(true);
	};
	return (
		<li className={styles.row} data-wakeup-row="editing">
			<EditTime at={at} precise={!isStuck(item)} />
			<div className={styles.edit}>
				<Editor
					ref={editor}
					draft={`${wakeup.name}/edit/${item.id}`}
					workspace={to.kind === "new" ? to.workspace : to.session}
					machine={machine}
					folder={folder}
					initial={item.parts}
					footer={footer}
					change={setEmpty}
					send={save}
				/>
				<div className={styles.line}>
					<EditFields value={fields} change={setFields} at={due}>
						<span className={styles.buttons}>
							<Button hierarchy="primary" disabled={empty} onClick={() => editor.current?.submit()}>
								保存
							</Button>
							<Button
								hierarchy="tertiary"
								onClick={() => {
									editor.current?.clear();
									close(false);
								}}
							>
								不改了
							</Button>
						</span>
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
	readonly value: ReturnType<typeof fieldsOf>;
	readonly change: (value: ReturnType<typeof fieldsOf>) => void;
	readonly at: number;
	readonly children: ReactNode;
};
function EditFields({ value, change, at, children }: EditFieldsProps) {
	const now = useNow();
	const bad = timeError(at, now);
	return (
		<>
			<TimeFields value={value} change={change} now={now} />
			{children}
			{bad && <span className={styles.bad}>{bad}</span>}
		</>
	);
}
