import { Tabs } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { type RouteShape, type ThingViewProps, thingPage } from "@earendil-works/pi-roam/v1/web";
import { CodingRailRows } from "@earendil-works/pi-roam/v1/web/coding";
import { composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { isStuck, useBox } from "./box.ts";
import { ClockIcon, ComposerButton, Waiting } from "./clock.tsx";
import { Manage } from "./manage.tsx";
import { messages } from "./messages.ts";
import { NewChat } from "./new-chat.tsx";
import { PageKind, PageView } from "./page-kind.ts";
import { wakeup } from "./plugin.ts";
import styles from "./web.module.css";

type Tab = "new" | "manage";
/** 地址里「管理」多一段 `manage`，刷新和后退都停在原来的标签页。 */
const route: RouteShape<Tab> = {
	parse: ([tab, ...rest]) => {
		if (tab === undefined) return { value: "new", inner: [] };
		return tab === "manage" && !rest.length ? { value: "manage", inner: [] } : undefined;
	},
	format: (tab) => (tab === "new" ? [] : [tab]),
};

export default defineFacet((_, self) => {
	self.contribute(Translations, messages.translations);
	composerPart(self, { slot: "controls", part: wakeup.id("schedule"), component: ComposerButton });
	composerPart(self, { slot: "below", part: wakeup.id("waiting"), component: Waiting });
	self.contribute(CodingRailRows, [{ kind: PageKind.name, line: Count }]);
	const title = messages.message("page");
	thingPage(self, PageKind, {
		title,
		icon: ClockIcon,
		views: [{ id: PageView, title, area: "main", component: Page, route }],
	});
});

const ENTRIES = ["entries"] as const;
/** 还没发出的条数。有要处理的，前面加一个点。 */
function Count() {
	const box = useBox(ENTRIES);
	const entries = box.kind === "ready" ? box.held.data.entries : [];
	const stuck = entries.filter(isStuck).length;
	if (!entries.length) return null;
	return (
		<span className={styles.count} title={stuck ? `${stuck} 条需要处理` : undefined} data-wakeup-count="">
			{stuck > 0 && <i />}
			{entries.length}
		</span>
	);
}

function Page({ workspace, route: { value, go } }: ThingViewProps<typeof PageKind, readonly [], Tab>) {
	return (
		<Tabs.Root className={styles.page} value={value} onValueChange={(tab) => go(tab as Tab)}>
			<Tabs.List className={styles.tabs} aria-label="定时任务">
				<Tabs.Tab value="new">新对话</Tabs.Tab>
				<Tabs.Tab value="manage">
					管理
					<Count />
				</Tabs.Tab>
				<Tabs.Indicator />
			</Tabs.List>
			{/* 两页共用一个面板。各用一个时，切换的瞬间会上下叠在一起，列表先出现在下面再跳上来。 */}
			<Tabs.Panel value={value}>
				{value === "new" ? (
					<NewChat workspace={workspace} manage={() => go("manage")} />
				) : (
					<Manage start={() => go("new")} />
				)}
			</Tabs.Panel>
		</Tabs.Root>
	);
}
