import { horizon, type Preset } from "./outbox.ts";

export const minute = 60_000;
const day = 86_400_000;
/** 报错里的重置时间会有几秒误差，多等 30 秒再发。 */
export const afterReset = 30_000;

export type Picked = Preset | "reset" | "custom";
/** 日期和时间输入框里的值，只到分钟。 */
export type Fields = { readonly date: string; readonly time: string };

const pad = (value: number) => String(value).padStart(2, "0");
const midnight = (at: number) => new Date(at).setHours(0, 0, 0, 0);

export const hourMinute = (at: number) => `${pad(new Date(at).getHours())}:${pad(new Date(at).getMinutes())}`;
export const second = (at: number) => `:${pad(new Date(at).getSeconds())}`;
export function dayName(at: number, now: number) {
	// 夏令时会让一天多出或少掉一小时，取整后才是相差的天数。
	const days = Math.round((midnight(at) - midnight(now)) / day);
	const date = new Date(at);
	return { "-1": "昨天", "0": "今天", "1": "明天" }[days] ?? `${date.getMonth() + 1}月${date.getDate()}日`;
}
export const dayTime = (at: number, now: number) => `${dayName(at, now)} ${hourMinute(at)}`;
export function sendAt(at: number, now: number) {
	const time = dayTime(at, now);
	return `预计${/^\d/.test(time) ? " " : ""}${time}${second(at)} 发送`;
}

export function fieldsOf(at: number): Fields {
	const date = new Date(at);
	return {
		date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
		time: hourMinute(at),
	};
}
export const sameFields = (a: Fields, b: Fields) => a.date === b.date && a.time === b.time;
/** 没填全，或者夏令时跳过了这个时间，返回 NaN。 */
export function parseFields(fields: Fields) {
	const at = Date.parse(`${fields.date}T${fields.time}`);
	return Number.isFinite(at) && sameFields(fieldsOf(at), fields) ? at : Number.NaN;
}
export function tomorrowMorning(now: number) {
	const date = new Date(now);
	date.setDate(date.getDate() + 1);
	date.setHours(9, 0, 0, 0);
	return fieldsOf(date.getTime());
}
export function timeError(at: number, now: number) {
	if (!Number.isFinite(at)) return "请填好日期和时间";
	if (at <= now) return "这个时间已经过了";
	if (at - now > horizon) return "最多排到 30 天后";
	return undefined;
}

export const presetKey = (preset: Preset) =>
	preset.kind === "after" ? `after ${preset.minutes}` : `clock ${preset.time}`;
export function presetName(preset: Preset) {
	if (preset.kind === "clock") return preset.time;
	const hours = Math.floor(preset.minutes / 60);
	const rest = preset.minutes % 60;
	if (!hours) return `${rest} 分钟后`;
	return `${hours} 小时${rest ? ` ${rest} 分` : ""}后`;
}
/** 按下的那一刻才定时间。几点已经过了就算明天。 */
export function presetAt(preset: Preset, now: number) {
	if (preset.kind === "after") return now + preset.minutes * minute;
	const [hours, minutes] = preset.time.split(":").map(Number);
	const date = new Date(now);
	date.setHours(hours!, minutes, 0, 0);
	if (date.getTime() <= now) date.setDate(date.getDate() + 1);
	return date.getTime();
}
/** 写在选项后面的小字。 */
export function presetHint(preset: Preset, now: number) {
	const at = presetAt(preset, now);
	return preset.kind === "after" ? hourMinute(at) : dayName(at, now);
}
/** 时长从短到长，几点排在后面。 */
export function comparePresets(a: Preset, b: Preset) {
	if (a.kind === "after") return b.kind === "after" ? a.minutes - b.minutes : -1;
	return b.kind === "clock" ? a.time.localeCompare(b.time) : 1;
}
/** 时间框里的值。`02:00` 可以是两小时后，也可以是凌晨两点。 */
export function toPreset(kind: Preset["kind"], value: string): Preset | undefined {
	const [hours, minutes] = value.split(":").map(Number);
	if (hours === undefined || minutes === undefined || Number.isNaN(hours + minutes)) return undefined;
	if (kind === "clock") return { kind, time: `${pad(hours)}:${pad(minutes)}` };
	return hours + minutes ? { kind, minutes: hours * 60 + minutes } : undefined;
}

/** 选中的常用时间可能在别处删掉了，额度重置时间也可能读不到了，这时改选第一个。 */
export function currentPick(picked: Picked | undefined, presets: readonly Preset[], reset: number | undefined): Picked {
	if (picked === "custom" || (picked === "reset" && reset !== undefined)) return picked;
	const kept =
		typeof picked === "object" ? presets.find((preset) => presetKey(preset) === presetKey(picked)) : undefined;
	return kept ?? presets[0] ?? "custom";
}
export function dueAt(picked: Picked, custom: Fields, reset: number | undefined, now: number) {
	if (picked === "custom") return parseFields(custom);
	return picked === "reset" ? (reset ?? Number.NaN) : presetAt(picked, now);
}
