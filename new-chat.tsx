import { Heading } from "@earendil-works/elanor-react";
import { mayMake, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	CheckIcon,
	ErrorLine,
	plugin,
	useAction,
	usePageSlot,
	useSelection,
	useWatch,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { TranscriptColumn } from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Box, keyOf, PlaceName, problemOf, useBox, usePi, useReset } from "./box.ts";
import { type Segment, writeDraft } from "./draft.ts";
import { Editor, type EditorHandle } from "./editor.tsx";
import type { Message } from "./outbox.ts";
import { Failed } from "./page-kind.ts";
import { wakeup } from "./plugin.ts";
import { type Choice, folderOf, machineOf, type Options, Switches, useStart } from "./start.tsx";
import { currentPick, dueAt, type Fields, type Picked, sendAt, timeError, tomorrowMorning } from "./time.ts";
import styles from "./web.module.css";
import { TimePicker } from "./when.tsx";

const page = plugin(wakeup.name);
type Carried = {
	readonly value: readonly Segment[];
	/** 那边还有没上传的附件，带不过来。 */
	readonly files: boolean;
};
/** 在 Roam 的新会话页点时钟，带过来的内容。每个工作区各一份。 */
export const Carried = page.pageSlot<Carried | null>("carried", { initial: null });

type Choices = Choice & { readonly options: Options; readonly picked?: Picked; readonly custom?: Fields };
/** 选好的模型、目录和时间，去别的页面再回来还在。每个工作区各一份。 */
const Choices = page.pageSlot<Choices>("choices", { initial: { options: { awake: true, catchUp: true } } });

const NOTHING = [] as const;
const READ = ["entries", "presets", "canKeepAwake"] as const;
type Props = { readonly workspace: WorkspaceId; readonly manage: () => void };
export function NewChat(props: Props) {
	const place = useWorkspace(props.workspace, NOTHING);
	const { make, present } = place.kind === "ready" ? place.held.can : {};
	const makes = useWatch(present?.makes);
	if (place.kind === "loading") return null;
	if (place.kind === "failed") return <ErrorLine text={place.error} />;
	if (!make || (makes && !mayMake(makes, SessionWorkspace)))
		return <p className={styles.empty}>你在这里不能新建对话。</p>;
	return <Allowed key={props.workspace} {...props} />;
}
/** 能新建对话的人才读发件箱。读了不用，Roam 会报警告。 */
function Allowed(props: Props) {
	const box = useBox(READ);
	return box.kind === "ready" ? <Compose {...props} box={box.held} /> : <ErrorLine text={problemOf(box)} />;
}

type ComposeProps = Props & { readonly box: Box<typeof READ> };
function Compose({ box, workspace, manage }: ComposeProps) {
	const editor = useRef<EditorHandle>(null);
	const [choices, setChoices] = usePageSlot(Choices, workspace);
	const change = useCallback((part: Partial<Choices>) => setChoices((now) => ({ ...now, ...part })), [setChoices]);
	const { options, picked } = choices;
	const [morning] = useState(() => tomorrowMorning(Date.now()));
	const custom = choices.custom ?? morning;
	const { start, location, pickers, problem } = useStart(workspace, choices, change);
	const [reset, resets] = useResets(workspace);
	const [note, setNote] = useState<Message>();
	const [carried, setCarried] = usePageSlot(Carried, workspace);
	const [files, setFiles] = useState(false);
	const pi = usePi();
	const action = useAction(box);
	const { canKeepAwake, entries, presets } = box.data;
	useEffect(() => {
		if (!carried) return;
		editor.current?.put(carried.value);
		setFiles(carried.files);
		setCarried(null);
	}, [carried, setCarried]);
	const footer = useMemo(
		() => (
			<>
				{pickers}
				<Switches value={options} change={(options) => change({ options })} canKeepAwake={canKeepAwake} />
			</>
		),
		[pickers, options, canKeepAwake, change],
	);
	const planned = note && entries.find(({ id, revision }) => id === note.id && revision === note.revision);
	const pick = (part: Partial<Choices>) => {
		change(part);
		setNote(undefined);
	};
	return (
		<TranscriptColumn>
			<div className={styles.start} data-wakeup-new="">
				<div className={styles.head}>
					<Heading level={2}>安排一个新对话</Heading>
					{pi && workspace !== pi && (
						<p>
							在「
							<PlaceName workspace={workspace} />
							」里新建
						</p>
					)}
					{files && <p data-bad="">附件没有带过来，请在这里重新添加。</p>}
				</div>
				<Editor
					ref={editor}
					draft={`${wakeup.name}/new/${workspace}`}
					workspace={workspace}
					machine={machineOf(location)}
					folder={folderOf(location)}
					footer={footer}
					change={(empty) => {
						if (!empty) setNote(undefined);
					}}
					send={async (parts, ctx) => {
						const now = Date.now();
						// 按下的那一刻才算时间，和下面显示的一样。
						const at = dueAt(currentPick(picked, presets, reset), custom, reset, now);
						const issue = timeError(at, now) ?? problem;
						if (issue || !start) throw new Error(issue ?? "正在读取模型和目录，请稍等");
						const plan = { to: start, parts, at, ...options, awake: options.awake && canKeepAwake };
						setNote(await box.plain.create(plan, ctx));
						setFiles(false);
					}}
				/>
				<ErrorLine text={problem} />
				<TimePicker
					box={box}
					picked={picked}
					custom={custom}
					reset={reset}
					pick={(picked) => pick({ picked })}
					edit={(custom) => pick({ custom })}
					note={
						planned && (
							<div className={styles.status} data-wakeup-note="">
								<CheckIcon />
								<output>已安排，{sendAt(planned.at, Date.now())}</output>
								<button
									type="button"
									className={styles.act}
									disabled={action.pending}
									onClick={async () => {
										const result = await action.run((ctx) => box.plain.cancel(keyOf(planned), ctx));
										if (result.kind === "done") editor.current?.put(writeDraft(planned.parts));
									}}
								>
									撤回
								</button>
								<button type="button" className={styles.act} onClick={manage}>
									去管理
								</button>
							</div>
						)
					}
				/>
				<ErrorLine text={action.error} />
			</div>
			{resets}
		</TranscriptColumn>
	);
}

/** 最近失败的几个会话里，第一个还没到的额度恢复时间，以及负责读取的部件。 */
function useResets(workspace: WorkspaceId) {
	const failed = useSelection(Failed, { workspace });
	const [found, setFound] = useState<Readonly<Record<string, number | undefined>>>({});
	const tell = useCallback(
		(session: SessionId, at: number | undefined) =>
			setFound((now) => (now[session] === at ? now : { ...now, [session]: at })),
		[],
	);
	const sessions = failed.kind === "ready" ? failed.rows.slice(0, 5).map(({ row }) => row as string as SessionId) : [];
	const now = Date.now();
	const reset = sessions.map((session) => found[session]).find((at) => at !== undefined && at > now);
	return [reset, sessions.map((session) => <ReadReset key={session} session={session} tell={tell} />)] as const;
}
function ReadReset({ session, tell }: { session: SessionId; tell: (session: SessionId, at?: number) => void }) {
	const at = useReset(session);
	useEffect(() => tell(session, at), [session, at, tell]);
	return null;
}
