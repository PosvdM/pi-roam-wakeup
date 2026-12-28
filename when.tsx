import { Button, SegmentedControl } from "@earendil-works/elanor-react";
import { AddIcon, CheckIcon, CloseSmallIcon, ErrorLine, useAction } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { type Box, useNow } from "./box.ts";
import { horizon, type Preset } from "./outbox.ts";
import {
	currentPick,
	dayTime,
	dueAt,
	type Fields,
	fieldsOf,
	hourMinute,
	minute,
	type Picked,
	presetHint,
	presetKey,
	presetName,
	sendAt,
	timeError,
	toPreset,
} from "./time.ts";
import styles from "./web.module.css";

type TimeFieldsProps = {
	readonly value: Fields;
	readonly change: (value: Fields) => void;
	readonly now: number;
};
export function TimeFields({ value, change, now }: TimeFieldsProps) {
	return (
		<>
			<input
				className={styles.input}
				type="date"
				aria-label="日期"
				value={value.date}
				min={fieldsOf(now).date}
				max={fieldsOf(now + horizon).date}
				onChange={(event) => change({ ...value, date: event.target.value })}
			/>
			<input
				className={styles.input}
				type="time"
				aria-label="时间"
				value={value.time}
				onChange={(event) => change({ ...value, time: event.target.value })}
			/>
		</>
	);
}

/** 重置时间在一天以后的，小字里带上日期。 */
export const resetHint = (at: number, now: number) => (at - now < 1440 * minute ? hourMinute(at) : dayTime(at, now));

type PickerProps = {
	readonly box: Box<readonly ["presets"]>;
	readonly picked: Picked | undefined;
	readonly custom: Fields;
	/** 预计的额度恢复时间，读不到就没有这个选项。 */
	readonly reset: number | undefined;
	readonly pick: (picked: Picked) => void;
	readonly edit: (custom: Fields) => void;
	/** 刚排好的消息，代替预计发送时间。 */
	readonly note: ReactNode;
};
/** 每秒重画一次，所以不能包住输入框。 */
export function TimePicker({ box, custom, reset, pick, edit, note, ...props }: PickerProps) {
	const now = useNow();
	const [adding, setAdding] = useState(false);
	const toggle = useRef<HTMLButtonElement>(null);
	const adds = useAction(box);
	const removes = useAction(box);
	const { presets } = box.data;
	const picked = currentPick(props.picked, presets);
	const at = dueAt(picked, custom, now);
	const bad = timeError(at, now);
	const coming = reset !== undefined && reset > now ? reset : undefined;
	// 选中以后过了时间也留着，让人看到为什么不能安排。又读到新的重置时间，就换成新的，等人来选。
	const chosen = picked !== "custom" && picked.kind === "reset" && (picked.at > now || coming === undefined);
	const shown = chosen ? picked.at : coming;
	const choose = (next: Picked) => {
		setAdding(false);
		pick(next);
	};
	const finish = () => {
		setAdding(false);
		toggle.current?.focus();
	};
	return (
		<div className={styles.pickers} data-wakeup-bad={bad ? "" : undefined}>
			{/* biome-ignore lint/a11y/useSemanticElements: 一组按钮，不是表单字段。 */}
			<div className={styles.when} role="group" aria-label="什么时候开始">
				{presets.map((preset) => {
					const name = presetName(preset);
					const on = picked === preset;
					return (
						<span className={styles.option} key={presetKey(preset)} data-on={on || undefined}>
							<button type="button" aria-pressed={on} onClick={() => choose(preset)}>
								{name}
								{adding ? null : <small>{presetHint(preset, now)}</small>}
							</button>
							{adding && (
								<button
									type="button"
									className={styles.remove}
									aria-label={`删除「${name}」`}
									title="删除"
									onClick={() => void removes.overlap((ctx) => box.plain.removePreset(preset, ctx))}
								>
									<CloseSmallIcon />
								</button>
							)}
						</span>
					);
				})}
				<button
					ref={toggle}
					type="button"
					className={styles.square}
					aria-expanded={adding}
					aria-label={adding ? "完成" : "添加或删除常用时间"}
					title={adding ? "完成" : "添加或删除常用时间"}
					onClick={() => setAdding(!adding)}
				>
					{adding ? <CheckIcon /> : <AddIcon />}
				</button>
				{shown !== undefined && (
					<span className={styles.option} data-on={chosen || undefined}>
						<button type="button" aria-pressed={chosen} onClick={() => choose({ kind: "reset", at: shown })}>
							额度重置后<small>{resetHint(shown, now)}</small>
						</button>
					</span>
				)}
				<span className={styles.option} data-on={picked === "custom" || undefined}>
					<button type="button" aria-pressed={picked === "custom"} onClick={() => choose("custom")}>
						自定义时间
					</button>
				</span>
			</div>
			{adding ? (
				<AddPreset
					close={finish}
					pending={adds.pending}
					add={async (preset) => {
						const result = await adds.run((ctx) => box.plain.addPreset(preset, ctx));
						if (result.kind !== "done") return;
						pick(preset);
						finish();
					}}
				/>
			) : (
				picked === "custom" && (
					<div className={styles.line}>
						<TimeFields value={custom} change={edit} now={now} />
					</div>
				)
			)}
			<ErrorLine text={adds.error ?? removes.error} />
			{note ?? (
				<p className={styles.status} data-bad={bad ? "" : undefined} data-wakeup-at={bad ? undefined : at}>
					{bad ?? sendAt(at, now)}
				</p>
			)}
		</div>
	);
}

type AddPresetProps = {
	readonly pending: boolean;
	readonly add: (preset: Preset) => void;
	readonly close: () => void;
};
function AddPreset({ pending, add, close }: AddPresetProps) {
	const [kind, setKind] = useState<Preset["kind"]>("after");
	const [values, setValues] = useState({ after: "02:00", clock: "08:00" });
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (matchMedia("(pointer: fine)").matches) input.current?.focus();
	}, []);
	const preset = toPreset(kind, values[kind]);
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: 只接住里面控件冒泡出来的 Esc。
		<div
			className={styles.line}
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				event.preventDefault();
				close();
			}}
		>
			<SegmentedControl.Root
				aria-label="常用时间的类型"
				value={[kind]}
				onValueChange={([next]) => next && setKind(next as Preset["kind"])}
			>
				<SegmentedControl.Item value="after">多久以后</SegmentedControl.Item>
				<SegmentedControl.Item value="clock">几点</SegmentedControl.Item>
			</SegmentedControl.Root>
			<input
				ref={input}
				className={styles.input}
				type="time"
				aria-label={kind === "after" ? "多久以后，几小时几分" : "几点"}
				value={values[kind]}
				onChange={(event) => setValues({ ...values, [kind]: event.target.value })}
				onKeyDown={(event) => {
					if (event.key === "Enter" && preset && !pending) add(preset);
				}}
			/>
			<Button
				hierarchy="primary"
				disabled={!preset}
				pending={pending}
				data-wakeup-add=""
				onClick={() => preset && add(preset)}
			>
				添加{preset && <span className={styles.which}>&nbsp;{presetName(preset)}</span>}
			</Button>
		</div>
	);
}
