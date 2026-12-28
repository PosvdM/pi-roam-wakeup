import { Button, Composer, IconButton } from "@earendil-works/elanor-react";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	Popover,
	useAction,
	useLinks,
	usePageSlot,
	usePopup,
	ViewAgendaIcon,
} from "@earendil-works/pi-roam/v1/web";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type MouseEvent, type ReactNode, useRef, useState } from "react";
import {
	type Box,
	isStuck,
	keyOf,
	manage,
	problemOf,
	stateOf,
	useBox,
	useNow,
	usePage,
	usePi,
	useReset,
} from "./box.ts";
import { readDraft, writeDraft } from "./draft.ts";
import { Attach, type Chip, clearDraft, putFirst, useAttach } from "./editor.tsx";
import { Carried } from "./new-chat.tsx";
import { type Chat, type Message, said } from "./outbox.ts";
import {
	type Fields,
	parseFields,
	presetAt,
	presetHint,
	presetKey,
	presetName,
	sendAt,
	timeError,
	tomorrowMorning,
} from "./time.ts";
import styles from "./web.module.css";
import { resetHint, TimeFields } from "./when.tsx";

type Target = Pick<Chat, "session" | "conversation">;
const isTouch = () => !matchMedia("(pointer: fine)").matches;

export function ClockIcon() {
	return (
		<svg
			aria-hidden="true"
			width="1.25em"
			height="1.25em"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
		>
			<circle cx="12" cy="12" r="9" />
			<path d="M12 7v5l3.2 2" />
		</svg>
	);
}

/**
 * 插在每个输入框里的按钮。「定时任务」页面里是「添加附件」，别处是时钟。
 * 手机上每个输入框只直接显示两个按钮，分成两个部件会白占一个。
 */
export function ComposerButton({ where: { workspace, session, conversation } }: ComposerButtonProps) {
	const attach = useAttach();
	if (attach) return <Attach {...attach} />;
	if (session && conversation) return <Clock session={session} conversation={conversation} />;
	return <Carry workspace={workspace} />;
}

/** 新会话页的时钟：带着写好的内容去「定时任务」页面。 */
function Carry({ workspace }: { readonly workspace: WorkspaceId }) {
	const page = usePage(workspace);
	const links = useLinks();
	const actions = Composer.useActions<Chip>();
	const [, setCarried] = usePageSlot(Carried, workspace);
	if (!page) return null;
	const go = () => {
		const draft = actions.getValue();
		const value = draft.filter((segment) => typeof segment === "string" || segment.kind !== "upload");
		const files = value.length < draft.length;
		setCarried({ value, files });
		// 附件带不过去，就把原来的草稿留着。
		if (!files) clearDraft(actions);
		links.open(page);
	};
	return (
		<IconButton aria-label="定时发送" title="定时发送" hierarchy="tertiary" data-wakeup-clock="" onClick={go}>
			<ClockIcon />
		</IconButton>
	);
}

/** 已有对话的时钟：点开选时间，选好就定下来。 */
function Clock(target: Target) {
	const popup = usePopup();
	const actions = Composer.useActions<Chip>();
	const button = useRef<HTMLSpanElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	const close = () => {
		popup.onOpenChange(false);
		// 手机上时钟可能在「更多」里，点一下它所在的那一行，「更多」就会收起。
		button.current?.closest<HTMLElement>("[data-composer-more-popup] > *")?.click();
	};
	// 弹层里的点击会沿组件冒泡到输入框和「更多」，前者会抢走焦点，后者会把这里一起卸载。
	// 链接要放行，由 Roam 在页面内跳转，拦下来就会整页刷新。
	const stop = (event: MouseEvent) => {
		if (!(event.target as Element).closest("a")) event.stopPropagation();
	};
	return (
		<span ref={button} className={styles.clock}>
			<Popover.Root popup={popup}>
				<Popover.Trigger
					onClick={stop}
					render={<IconButton aria-label="定时发送" title="定时发送" hierarchy="tertiary" data-wakeup-clock="" />}
				>
					<ClockIcon />
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Positioner align="end" side="top" sideOffset={4}>
						<Popover.Popup
							ref={menu}
							aria-label="定时发送"
							className={styles.menu}
							data-wakeup-menu=""
							// 焦点要离开输入框，否则按 Esc 会停掉正在工作的 Agent，按回车会马上发送。
							// 鼠标点开时放在整个菜单上，第一项不会多一圈框，像是已经选中。
							// 触屏上留着不动，键盘不会收起来又弹出去。
							initialFocus={(how) => !isTouch() && (how === "keyboard" || menu.current)}
							finalFocus={() => {
								if (!isTouch()) actions.focus({ at: "caret" });
								return false;
							}}
							onClick={stop}
							onMouseDown={(event) => {
								event.stopPropagation();
								if (!(event.target as Element).closest("input")) event.preventDefault();
							}}
						>
							<Menu target={target} close={close} />
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
		</span>
	);
}

const MENU = ["entries", "presets", "canKeepAwake"] as const;
type MenuProps = { readonly target: Target; readonly close: () => void };
function Menu(props: MenuProps) {
	const box = useBox(MENU);
	if (box.kind !== "ready") return <p className={styles.hint}>{problemOf(box) ?? "正在读取…"}</p>;
	return <Choices {...props} box={box.held} />;
}
function Choices({ box, target, close }: MenuProps & { readonly box: Box<typeof MENU> }) {
	const { session, conversation } = target;
	const now = useNow();
	const actions = Composer.useActions<Chip>();
	const { empty } = Composer.useStatus();
	const reset = useReset(session, conversation);
	const action = useAction(box);
	const [custom, setCustom] = useState<Fields>();
	const [issue, setIssue] = useState<string>();
	const { entries, presets, canKeepAwake } = box.data;
	const schedule = async (at: number) => {
		const draft = actions.getValue();
		const { parts, unfinished } = readDraft(draft);
		const bad = unfinished ? "附件还没传好，传完再选时间" : timeError(at, Date.now());
		setIssue(bad);
		if (bad) return;
		const plan = { to: { kind: "chat", ...target }, parts, at, awake: canKeepAwake, catchUp: true } as const;
		const result = await action.run((ctx) => box.plain.create(plan, ctx));
		if (result.kind !== "done") return;
		// 等待时又写了别的，或者加了附件，就不清空。
		if (JSON.stringify(actions.getValue()) === JSON.stringify(draft)) clearDraft(actions);
		close();
	};
	const item = (key: string, label: string, hint: ReactNode, onClick: () => void) => (
		<button key={key} type="button" className={styles.item} disabled={empty || action.pending} onClick={onClick}>
			<ClockIcon />
			{label}
			{hint && <small>{hint}</small>}
		</button>
	);
	const at = custom ? parseFields(custom) : Number.NaN;
	const bad = custom && timeError(at, now);
	return (
		<>
			<p className={styles.hint}>{empty ? "先写好消息，再选时间" : "定时发送"}</p>
			{presets.map((preset) =>
				item(presetKey(preset), presetName(preset), presetHint(preset, now), () =>
					schedule(presetAt(preset, Date.now())),
				),
			)}
			{reset !== undefined &&
				reset > now &&
				item("reset", "额度重置后", resetHint(reset, now), () => schedule(reset))}
			{item("custom", "自定义时间…", undefined, () => setCustom(custom ? undefined : tomorrowMorning(now)))}
			{custom && (
				<div className={styles.line}>
					<TimeFields value={custom} change={setCustom} now={now} />
					<Button
						hierarchy="primary"
						disabled={!!bad || empty}
						pending={action.pending}
						onClick={() => schedule(at)}
					>
						定时
					</Button>
				</div>
			)}
			<ErrorLine text={bad || issue || action.error} />
			<hr />
			<ManageLink target={target} className={styles.item} onClick={close}>
				<ViewAgendaIcon />
				全部定时任务
				<small>{entries.length}</small>
			</ManageLink>
		</>
	);
}

type ManageLinkProps = {
	readonly target: Target;
	readonly className: string | undefined;
	readonly onClick?: () => void;
	readonly children: ReactNode;
};
/** 打开整页的管理页。只在某个项目里有权限的人看不到整台 Pi，从会话里打开。 */
function ManageLink({ target, ...props }: ManageLinkProps) {
	const pi = usePi();
	const page = usePage(pi ?? target.session);
	const links = useLinks();
	return page ? <a href={links.href(page, manage)} {...props} /> : null;
}

/** 输入框下面最多列出几条。 */
const shown = 3;
const ENTRIES = ["entries"] as const;
/** 已有对话里还没发出的消息，常驻在输入框下面。 */
export function Waiting({ where: { session, conversation } }: ComposerButtonProps) {
	return session && conversation ? <WaitingIn session={session} conversation={conversation} /> : null;
}
function WaitingIn({ session, conversation }: Target) {
	const box = useBox(ENTRIES);
	if (box.kind !== "ready") return null;
	const items = box.held.data.entries.filter(
		(item) =>
			!isStuck(item) &&
			item.to.kind === "chat" &&
			item.to.session === session &&
			item.to.conversation === conversation,
	);
	return items.length ? <WaitingList box={box.held} items={items} target={{ session, conversation }} /> : null;
}

type WaitingProps = { readonly box: Box; readonly items: readonly Message[]; readonly target: Target };
function WaitingList({ box, items, target }: WaitingProps) {
	const now = useNow();
	const actions = Composer.useActions<Chip>();
	const action = useAction(box);
	return (
		<div className={styles.waiting} data-wakeup-waiting="">
			{items.slice(0, shown).map((item) => (
				<div className={styles.pending} key={item.id}>
					<ClockIcon />
					<span>{stateOf(item, now) ?? sendAt(item.at, now)}</span>
					<span className={styles.name}>{said(item.parts)}</span>
					{/* 已经开始投递的可能已经送达，不能撤回。 */}
					{item.status === "pending" && (
						<button
							type="button"
							className={styles.act}
							title="取消定时，内容放回输入框"
							disabled={action.pending}
							onClick={async () => {
								const result = await action.run((ctx) => box.plain.cancel(keyOf(item), ctx));
								if (result.kind === "done") putFirst(actions, writeDraft(item.parts));
							}}
						>
							撤回
						</button>
					)}
				</div>
			))}
			{items.length > shown && (
				<ManageLink target={target} className={styles.act}>
					还有 {items.length - shown} 条
				</ManageLink>
			)}
			<ErrorLine text={action.error} />
		</div>
	);
}
