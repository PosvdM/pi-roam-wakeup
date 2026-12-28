import { type ComposerActions, Composer as Field, IconButton } from "@earendil-works/elanor-react";
import { type Context, type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { Files } from "@earendil-works/pi-roam/v1/files";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import type { MentionTypeName } from "@earendil-works/pi-roam/v1/mentions";
import { AddIcon, plugin, useAction, useHeld, usePageSlot, useThings } from "@earendil-works/pi-roam/v1/web";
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
import { wakeup } from "./plugin.ts";
import styles from "./web.module.css";

type Parts = Message["parts"];
export type Chip = Exclude<Segment, string>;
type Actions = ComposerActions<Chip>;
export type EditorHandle = {
	/** 把内容放到最前面，已经写的留在后面。 */
	readonly put: (value: readonly Segment[]) => void;
	/** 不要这份草稿了，没传完的附件和报错也不要。 */
	readonly clear: () => void;
	readonly submit: () => void;
};

const DEVICE = { kind: ThisDevice } as const;
const NOTHING = [] as const;
const SLOTS = ["controls", "suggestions"] as const;

type Uploads = {
	readonly left: number;
	readonly failed?: string;
	/** 这份草稿放弃过几次。 */
	readonly dropped?: number;
};
/** 每份草稿的附件传得怎么样。离开页面会中断上传，回来时靠它提醒。 */
const Uploads = plugin(wakeup.name).pageSlot<Uploads>("uploads", { initial: { left: 0 } });

/** 触屏上获得焦点会弹出键盘，所以不动。 */
function focusEnd(actions: Actions) {
	if (matchMedia("(pointer: fine)").matches) actions.focus({ at: "end" });
}
/** 在开头加入内容，和后面已经写的隔一个空行。 */
export function putFirst(actions: Actions, value: readonly Segment[]) {
	const written = actions.getValue().length > 0;
	if (value.length) actions.insert(written ? [...value, "\n\n"] : value, { at: { start: 0, end: 0 } });
	focusEnd(actions);
}
export function clearDraft(actions: Actions) {
	actions.insert([], { at: { start: 0, end: draftLength(actions.getValue()) } });
	actions.clearHistory();
}

/** 会话外，Roam 自带的附件要等会话建好才上传。定时消息到点才建会话，所以先传到要用它的机器上。 */
function useUploads(
	draft: string,
	workspace: WorkspaceId,
	machine: MachineId | undefined,
	insert: (chip: Chip) => void,
) {
	const devices = useThings(workspace, DEVICE);
	const device = devices.kind === "ready" ? (devices.rows[0]?.thing as MachineId | undefined) : undefined;
	const at = machine ?? device;
	const files = useHeld(Files, at === undefined ? undefined : { workspace, machine: at }, NOTHING);
	const action = useAction(files.kind === "ready" ? files.held : undefined);
	const [{ left, failed, dropped = 0 }, setUploads] = usePageSlot(Uploads, draft);
	const fail = (failed: string) => setUploads((now) => ({ ...now, failed }));
	const life = useRef<AbortController>(undefined);
	useLayoutEffect(() => {
		const open = new AbortController();
		life.current = open;
		// 打开时就有没传完的，是上次离开时中断的。
		setUploads((now) => (now.left ? { ...now, left: 0, failed: "有附件没传完，请重新添加" } : now));
		return () => open.abort();
	}, [setUploads]);
	const upload = async (list: readonly File[]) => {
		const signal = life.current?.signal;
		if (files.kind !== "ready" || at === undefined || !signal) return fail("现在不能添加附件");
		const { plain } = files.held;
		setUploads(({ failed: _, ...now }) => ({ ...now, left: now.left + list.length }));
		for (const file of list) {
			const result = await action.overlap(async (ctx) => {
				const { url, path } = await plain.attach({ name: file.name }, withAbortSignal(signal, ctx));
				const { ok, status } = await fetch(url, { method: "PUT", body: file, signal });
				if (!ok) throw new Error(`服务端返回 ${status}`);
				return path;
			});
			// 页面已经关了，或者不再编辑这条消息。
			if (signal.aborted) return;
			setUploads((now) => ({ ...now, left: now.left - 1 }));
			if (result.kind === "failed") fail(`「${file.name}」没有传上去：${result.error}`);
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
	return {
		left,
		failed,
		dropped,
		disabled: files.kind !== "ready",
		upload,
		/** 去掉上一条的提醒，后来加的照常传。 */
		sent: () => setUploads(({ failed: _, ...now }) => now),
		drop: () => setUploads({ left: 0, dropped: dropped + 1 }),
	};
}

type AttachState = Pick<ReturnType<typeof useUploads>, "left" | "failed" | "disabled"> & { readonly pick: () => void };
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
	/** 打开时放进去的内容。改到一半的草稿还在，就接着用草稿。 */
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
	const uploads = useUploads(draft, workspace, machine, (chip) => composer.current?.insert([chip as never]));
	const { left, failed, disabled, dropped } = uploads;
	const attach = useMemo<AttachState>(
		() => ({ left, failed, disabled, pick: () => input.current?.click() }),
		[left, failed, disabled],
	);
	const where = useMemo(() => ({ workspace }), [workspace]);
	const row = useMemo(() => {
		const bind = (actions: Actions) => {
			field.current = actions;
			const { initial } = latest.current;
			if (initial && !actions.getValue().length) {
				actions.insert(writeDraft(initial), { at: { start: 0, end: 0 } });
				actions.clearHistory();
				focusEnd(actions);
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
	useImperativeHandle(ref, () => ({
		put: (value) => {
			if (field.current) putFirst(field.current, value);
			else waiting.current.push(value);
		},
		clear: () => {
			uploads.drop();
			if (field.current) clearDraft(field.current);
		},
		submit: () => field.current?.submit(),
	}));
	const take = (event: ClipboardEvent | DragEvent, data: DataTransfer) => {
		setOver(false);
		if (!data.files.length) return;
		event.preventDefault();
		event.stopPropagation();
		void uploads.upload([...data.files]);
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
						void uploads.upload([...(event.target.files ?? [])]);
						event.target.value = "";
					}}
				/>
				<Composer
					// 保存失败的原因 Roam 按草稿名记着，放弃过就换一个名字，免得下次打开还在。
					draft={dropped ? `${draft}/${dropped}` : draft}
					ref={composer}
					where={where}
					location={folder}
					slots={SLOTS}
					placeholder="写给 Agent 的消息…"
					footer={foot}
					send={async (parts, _, ctx) => {
						if (left > 0) throw new Error("附件还在上传，传完再试");
						await latest.current.send([...parts], ctx);
						uploads.sent();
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
