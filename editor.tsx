import { type ComposerActions, Composer as Field, IconButton } from "@earendil-works/elanor-react";
import { type Context, type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { Files } from "@earendil-works/pi-roam/v1/files";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import type { MentionTypeName } from "@earendil-works/pi-roam/v1/mentions";
import { AddIcon, useAction, useHeld, useThings } from "@earendil-works/pi-roam/v1/web";
import { Composer, type ComposerHandle } from "@earendil-works/pi-roam/v1/web/transcript";
import {
	type ClipboardEvent,
	createContext,
	type DragEvent,
	type ReactNode,
	type Ref,
	useContext,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { draftLength, type Segment, writeDraft } from "./draft.ts";
import type { Message } from "./outbox.ts";
import styles from "./web.module.css";

type Parts = Message["parts"];
export type Chip = Exclude<Segment, string>;
type Actions = ComposerActions<Chip>;
export type EditorHandle = {
	/** 把内容放到最前面，已经写的留在后面。 */
	readonly put: (value: readonly Segment[]) => void;
	readonly clear: () => void;
	readonly submit: () => void;
};

const DEVICE = { kind: ThisDevice } as const;
const NOTHING = [] as const;
const SLOTS = ["controls", "suggestions"] as const;

/** 在开头加入内容，和后面已经写的隔一个空行。 */
export function putFirst(actions: Actions, value: readonly Segment[]) {
	const written = actions.getValue().length > 0;
	actions.insert(written ? [...value, "\n\n"] : value, { at: { start: 0, end: 0 } });
	// 触屏上获得焦点会弹出键盘。
	if (matchMedia("(pointer: fine)").matches) actions.focus({ at: "end" });
}
export function clearDraft(actions: Actions) {
	actions.insert([], { at: { start: 0, end: draftLength(actions.getValue()) } });
	actions.clearHistory();
}

/** 会话外，Roam 自带的附件要等会话建好才上传。定时消息到点才建会话，所以先传到要用它的机器上。 */
function useUploads(workspace: WorkspaceId, machine: MachineId | undefined, insert: (chip: Chip) => void) {
	const devices = useThings(workspace, DEVICE);
	const device = devices.kind === "ready" ? (devices.rows[0]?.thing as MachineId | undefined) : undefined;
	const at = machine ?? device;
	const files = useHeld(Files, at === undefined ? undefined : { workspace, machine: at }, NOTHING);
	const action = useAction(files.kind === "ready" ? files.held : undefined);
	const [left, setLeft] = useState(0);
	const [failed, setFailed] = useState<string>();
	const life = useRef<AbortController>(undefined);
	useEffect(() => {
		const open = new AbortController();
		life.current = open;
		return () => open.abort();
	}, []);
	const upload = async (list: readonly File[]) => {
		const signal = life.current?.signal;
		if (files.kind !== "ready" || at === undefined || !signal) return setFailed("现在不能添加附件");
		const { plain } = files.held;
		setFailed(undefined);
		setLeft((count) => count + list.length);
		for (const file of list) {
			const result = await action.overlap(async (ctx) => {
				const { url, path } = await plain.attach({ name: file.name }, withAbortSignal(signal, ctx));
				const { ok, status } = await fetch(url, { method: "PUT", body: file, signal });
				if (!ok) throw new Error(`服务端返回 ${status}`);
				return path;
			});
			// 页面已经关了，或者不再编辑这条消息。
			if (signal.aborted) return;
			setLeft((count) => count - 1);
			if (result.kind === "failed") setFailed(`「${file.name}」没有传上去：${result.error}`);
			else
				insert({
					kind: "mention",
					id: crypto.randomUUID(),
					type: "pi.files.file" as MentionTypeName,
					subject: { machine: at, path: result.value },
					label: file.name,
				});
		}
	};
	return { left, failed, disabled: files.kind !== "ready", upload, forget: () => setFailed(undefined) };
}

type AttachState = Omit<ReturnType<typeof useUploads>, "upload" | "forget"> & { readonly pick: () => void };
/** 「添加附件」靠它找到所在的编辑器。不在「定时任务」页面里时没有值。 */
const AttachContext = createContext<AttachState | undefined>(undefined);
export const useAttach = () => useContext(AttachContext);

type EditorProps = {
	/** 草稿存在这台设备上用的名字。 */
	readonly draft: string;
	readonly workspace: WorkspaceId;
	/** 对话工作的机器和目录：附件传到这台机器，`@` 在这个目录里找文件。 */
	readonly machine: MachineId | undefined;
	readonly folder: Location | null | undefined;
	/** 打开时放进去的内容，代替留下的草稿。 */
	readonly initial?: Parts;
	readonly footer: ReactNode;
	/** 抛出的错误会显示在输入框上方，内容也会放回去。 */
	readonly send: (parts: Parts, ctx: Context) => Promise<unknown>;
	/** 输入框变空，或者写了内容。 */
	readonly change?: (empty: boolean) => void;
	readonly ref?: Ref<EditorHandle>;
};
/** Roam 自己的输入框，加上在建会话之前就能用的附件。 */
export function Editor(props: EditorProps) {
	const { draft, workspace, machine, folder, footer, ref } = props;
	const latest = useRef(props);
	useLayoutEffect(() => {
		latest.current = props;
	});
	const composer = useRef<ComposerHandle>(null);
	const input = useRef<HTMLInputElement>(null);
	const field = useRef<Actions>(undefined);
	const waiting = useRef<(readonly Segment[])[]>([]);
	const [over, setOver] = useState(false);
	const { upload, forget, left, failed, disabled } = useUploads(workspace, machine, (chip) =>
		composer.current?.insert([chip as never]),
	);
	const attach = useMemo<AttachState>(
		() => ({ left, failed, disabled, pick: () => input.current?.click() }),
		[left, failed, disabled],
	);
	const where = useMemo(() => ({ workspace }), [workspace]);
	const row = useMemo(() => {
		const bind = (actions: Actions) => {
			field.current = actions;
			const { initial } = latest.current;
			if (initial) {
				actions.insert(writeDraft(initial), { at: { start: 0, end: draftLength(actions.getValue()) } });
				actions.clearHistory();
			}
			for (const value of waiting.current.splice(0)) putFirst(actions, value);
		};
		return { bind: <Bind bind={bind} change={(empty) => latest.current.change?.(empty)} /> };
	}, []);
	const foot = useMemo(
		() => (
			<>
				{row.bind}
				{footer}
			</>
		),
		[row, footer],
	);
	useImperativeHandle(
		ref,
		() => ({
			put: (value) => {
				if (field.current) putFirst(field.current, value);
				else waiting.current.push(value);
			},
			clear: () => field.current && clearDraft(field.current),
			submit: () => field.current?.submit(),
		}),
		[],
	);
	const take = (event: ClipboardEvent | DragEvent, data: DataTransfer) => {
		setOver(false);
		if (!data.files.length) return;
		event.preventDefault();
		event.stopPropagation();
		void upload([...data.files]);
	};
	return (
		<AttachContext.Provider value={attach}>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: 只接住粘贴和拖进来的文件，键盘用「添加附件」按钮。 */}
			<div
				className={styles.editor}
				data-over={over ? "" : undefined}
				data-uploading={left > 0 ? "" : undefined}
				onPasteCapture={(event) => take(event, event.clipboardData)}
				onDropCapture={(event) => take(event, event.dataTransfer)}
				onDragOverCapture={(event) => {
					if (!event.dataTransfer.types.includes("Files")) return;
					event.preventDefault();
					setOver(true);
				}}
				onDragLeave={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
				}}
			>
				{/* 手机上「添加附件」可能收进「更多」，点完就卸载，所以文件框放在外面。 */}
				<input
					ref={input}
					type="file"
					multiple
					hidden
					data-wakeup-file=""
					onChange={(event) => {
						void upload([...(event.target.files ?? [])]);
						event.target.value = "";
					}}
				/>
				<Composer
					draft={draft}
					ref={composer}
					where={where}
					location={folder}
					slots={SLOTS}
					placeholder="写给 Agent 的消息…"
					footer={foot}
					send={async (parts, _, ctx) => {
						if (left > 0) throw new Error("附件还在上传，传完再试");
						await latest.current.send([...parts], ctx);
						// 没传上去的是上一条的附件，和接下来写的无关。
						forget();
					}}
				/>
			</div>
		</AttachContext.Provider>
	);
}

/** 画在输入框内部，取得它的操作方法。 */
function Bind({ bind, change }: { bind: (actions: Actions) => void; change: (empty: boolean) => void }) {
	const actions = Field.useActions<Chip>();
	const { empty } = Field.useStatus();
	useLayoutEffect(() => bind(actions), [bind, actions]);
	useEffect(() => change(empty), [empty, change]);
	return null;
}

/** 输入框左下角的「添加附件」。 */
export function Attach({ left, failed, disabled, pick }: AttachState) {
	return (
		<span className={styles.attach}>
			<IconButton
				aria-label="添加附件"
				title="添加附件"
				hierarchy="tertiary"
				disabled={disabled}
				data-wakeup-attach=""
				onClick={pick}
			>
				<AddIcon />
			</IconButton>
			<output className={styles.upload} data-bad={failed ? "" : undefined}>
				{left > 0 ? `正在上传 ${left} 个附件…` : failed}
			</output>
		</span>
	);
}
