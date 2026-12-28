import { PI_WORKSPACE, type SessionId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type Destination,
	type Held,
	type Hold,
	useHeld,
	useThings,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { useEffect, useState } from "react";
import { type Message, Outbox } from "./outbox.ts";
import { PageKind } from "./page-kind.ts";
import { resetTime } from "./quota.ts";
import { afterReset } from "./time.ts";

const INFO = ["info"] as const;
const PAGE = { kind: PageKind } as const;
type Members = readonly ("entries" | "sent" | "presets" | "canKeepAwake")[];
export type Box<R extends Members = readonly []> = Held<typeof Outbox, R>;
/** `read` 只写用得到的。没用到的变化时也会重画，Roam 会报警告。 */
export const useBox = <const R extends Members>(read: R) => useHeld(Outbox, {}, read);
/** 读不到定时任务的原因。还在读就没有。 */
export const problemOf = (box: Exclude<Hold<typeof Outbox>, { kind: "ready" }>) =>
	box.kind === "failed" ? box.error : box.kind === "unavailable" ? box.why : undefined;

export const keyOf = ({ id, revision }: Message) => ({ id, revision });
/** 错过或发送失败，要用户处理。 */
export const isStuck = ({ status }: Message) => status === "expired" || status === "failed";
/** 正常等待时没有说明。 */
export function stateOf({ status, at, to, problem }: Message, now: number) {
	const failed = to.kind === "new" ? "没有发出去" : "没有确认送达";
	if (status === "expired") return "错过了，没有发送";
	if (status === "failed") return failed;
	if (status === "sending" && problem) return `${failed}，稍后重试`;
	return status === "sending" || at <= now ? "正在发送" : undefined;
}

export function useNow() {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

/** 整台 Pi 的编号。没有那里权限的人得不到。 */
export function usePi(): WorkspaceId | undefined {
	const hold = useWorkspace(PI_WORKSPACE, INFO);
	const info = hold.kind === "ready" ? hold.held.data.info : undefined;
	return info?.present ? info.workspace : undefined;
}
export function PlaceName({ workspace }: { readonly workspace: WorkspaceId }) {
	const place = useWorkspace(workspace, INFO);
	return place.kind === "ready" ? place.held.data.info.name : null;
}
/** 从 `workspace` 看到的「定时任务」页面，看不到就没有。 */
export function usePage(workspace: WorkspaceId) {
	const things = useThings(workspace, PAGE);
	const thing = things.kind === "ready" ? things.rows.find((row) => row.letIn)?.thing : undefined;
	return thing && ({ kind: "thing", workspace, thing } as const);
}
export const manage: Destination = { kind: "piece", piece: ["manage"] };

/** 会话因为额度用完而失败时，恢复后可以发送的时间。不给 `conversation` 就看会话里的全部对话。 */
export function useReset(session: SessionId, conversation?: ConversationKey) {
	const agent = useSessionAgent(session, ["conversations"]);
	if (agent.kind !== "ready") return undefined;
	for (const { conversation: key, run, lastActivityAt } of agent.held.data.conversations.rows) {
		if (run.kind !== "failed" || !run.detail || (conversation && key !== conversation)) continue;
		const at = resetTime(run.detail, lastActivityAt);
		if (at !== undefined) return at + afterReset;
	}
	return undefined;
}
