const HOUR_MS = 3_600_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CLOCK =
	/(?:until|(?:out of its allowance|rate limited): not asked again before) (?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}) )?(\d{2}):(\d{2})(?::(\d{2}))? UTC([+-])(\d{1,2})(?::(\d{2}))?/g;

/**
 * 报错里写的重置时间（毫秒）。字段和文字中都有时取晚的：Magpie 设置了等待上限时，`resets_at` 会早于实际的重置时间。
 */
export function resetTime(detail: string, at: number): number | undefined {
	const field = fieldTime(detail, at);
	const text = textTime(detail, at);
	return field === undefined || text === undefined ? (field ?? text) : Math.max(field, text);
}

/** OpenAI 和兼容接口的报错：{"resets_at":1798275904,"resets_in_seconds":5552,…} */
function fieldTime(detail: string, at: number): number | undefined {
	const seconds = /"resets_at":\s*(\d{10})\b/.exec(detail)?.[1];
	if (seconds !== undefined) return Number(seconds) * 1000;
	const wait = /"resets_in_seconds":\s*(\d+)/.exec(detail)?.[1];
	return wait === undefined ? undefined : at + Number(wait) * 1000;
}

/** 写在文字中的时间。 */
function textTime(detail: string, at: number): number | undefined {
	// Roam 中登录的 ChatGPT：… Try again in ~42 min.
	const minutes = /Try again in ~(\d+) min/.exec(detail)?.[1];
	if (minutes !== undefined) return at + Number(minutes) * 60_000;
	// Magpie 网关为每个账号写一个时间，最早的账号恢复后就能继续：
	// … until 09:05 UTC+0; … until Dec 28 11:00 UTC+5:30.
	// … (out of its allowance: not asked again before 09:05 UTC+0)
	const times = [...detail.matchAll(CLOCK)].map((match) => clockTime(match, at));
	return times.length > 0 ? Math.min(...times) : undefined;
}

/** `CLOCK` 匹配到的时间（毫秒）。没写日期的是当天，日期不带年份。 */
function clockTime(match: RegExpMatchArray, at: number): number {
	const [, month, day, hour, minute, second = "0", sign, zoneHour, zoneMinute = "0"] = match;
	const offset = (sign === "-" ? -1 : 1) * (Number(zoneHour) * 60 + Number(zoneMinute)) * 60_000;
	const failed = new Date(at + offset);
	const time = (years: number, days: number) =>
		Date.UTC(
			failed.getUTCFullYear() + years,
			month === undefined ? failed.getUTCMonth() : MONTHS.indexOf(month),
			(day === undefined ? failed.getUTCDate() : Number(day)) + days,
			Number(hour),
			Number(minute),
			Number(second),
		) - offset;
	// 重置时间不会比失败早很多。算出来早很多时，说明请求期间跨过了零点或新年。
	if (time(0, 0) > at - HOUR_MS) return time(0, 0);
	return month === undefined ? time(0, 1) : time(1, 0);
}
