import { Switch } from "@earendil-works/elanor-react";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { LocationChoice } from "@earendil-works/pi-roam/v1/sessions";
import { firstOffered, ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { LocationPicker, useNearestDefaults } from "@earendil-works/pi-roam/v1/web/sessions";
import { useMemo } from "react";
import type { Message, Start } from "./outbox.ts";
import styles from "./web.module.css";

export const machineOf = (location: LocationChoice | undefined) =>
	location?.kind === "folder" ? location.location.machine : location?.machine;
export const folderOf = (location: LocationChoice | undefined) =>
	location?.kind === "folder" ? location.location : null;

/** 用户选的模型和目录，没选过的没有。 */
export type Choice = { readonly model?: Start["model"]; readonly location?: LocationChoice };
/**
 * 新对话用的模型和目录。没选过就用所在位置的默认值，`saved` 是已经排好的，用当时定下的。
 * `change` 每次渲染要是同一个函数。
 */
export function useStart(workspace: WorkspaceId, choice: Choice, change: (choice: Choice) => void, saved?: Start) {
	const nearest = useNearestDefaults(workspace);
	const defaults = nearest.kind === "ready" ? nearest.defaults : undefined;
	const offered = useSessionModels(workspace, "new");
	const models = offered.kind === "ready" ? offered.rows : undefined;
	const model = choice.model ?? saved?.model ?? defaults?.model ?? firstOffered(models) ?? undefined;
	const location = choice.location ?? (saved ?? defaults)?.location ?? undefined;
	const problem = () => {
		if (nearest.kind === "failed") return nearest.error;
		if (offered.kind === "failed") return offered.error;
		if (offered.kind === "unavailable") return offered.why;
		if (models && !model) return "没有可用的模型，请先在设置里添加。";
		return undefined;
	};
	const pickers = useMemo(
		() => (
			<>
				<ModelPicker
					addProvidersAt={workspace}
					models={models}
					value={model ?? null}
					variant="ghost"
					onChange={(model) => change({ model })}
				/>
				<LocationPicker
					workspace={workspace}
					look="pill"
					takes="choice"
					value={location ?? null}
					onChange={(location) => change({ location })}
				/>
			</>
		),
		[workspace, models, model, location, change],
	);
	const shared = saved ? saved.shared : defaults?.shared === false ? false : undefined;
	const start: Start | undefined =
		model && (saved || nearest.kind !== "loading")
			? {
					kind: "new",
					workspace,
					model,
					...(location ? { location } : {}),
					...(shared === undefined ? {} : { shared }),
				}
			: undefined;
	return { start, location, pickers, problem: problem() };
}

export type Options = Pick<Message, "awake" | "catchUp">;
type SwitchesProps = {
	readonly value: Options;
	readonly change: (value: Options) => void;
	/** 不支持防睡眠的系统或账户没有第一个开关。 */
	readonly canKeepAwake: boolean;
};
export function Switches({ value, change, canKeepAwake }: SwitchesProps) {
	return (
		<span className={styles.switches}>
			{canKeepAwake && (
				<Toggle
					label="等待时不睡眠"
					title="到点前不让电脑自动睡眠，屏幕照常关闭"
					checked={value.awake}
					change={(awake) => change({ ...value, awake })}
				/>
			)}
			<Toggle
				label="错过后补发"
				title="电脑关机或睡着错过了时间，恢复后接着发。关掉就留在「需要处理」"
				checked={value.catchUp}
				change={(catchUp) => change({ ...value, catchUp })}
			/>
		</span>
	);
}
type ToggleProps = { label: string; title: string; checked: boolean; change: (checked: boolean) => void };
function Toggle({ label, title, checked, change }: ToggleProps) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: 开关就在标签里。
		<label className={styles.toggle} title={title}>
			<Switch.Root checked={checked} onCheckedChange={change}>
				<Switch.Thumb />
			</Switch.Root>
			{label}
		</label>
	);
}
