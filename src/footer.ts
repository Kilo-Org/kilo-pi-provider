import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatTokens } from "./format.ts";

type UsageTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };

/** The Pi extension surface consumed by the custom footer. */
export type FooterContext = {
	model: ExtensionContext["model"];
	ui: Pick<ExtensionContext["ui"], "setFooter">;
	sessionManager: Pick<ExtensionContext["sessionManager"], "getEntries" | "getSessionName"> & {
		/** Only on senpi-based hosts, where getEntries() is asynchronous and render() cannot sum the entries. */
		getUsageTotals?: () => UsageTotals;
	};
	getContextUsage: ExtensionContext["getContextUsage"];
	modelRegistry: Pick<ExtensionContext["modelRegistry"], "isUsingOAuth">;
};
export type FooterExtensionAPI = Pick<ExtensionAPI, "getThinkingLevel">;

export function usesCustomFooter(): boolean {
	const value = process.env.KILO_PI_CUSTOM_FOOTER?.trim().toLowerCase();
	return !["0", "false", "no"].includes(value ?? "");
}

function sumUsage(entries: ReturnType<FooterContext["sessionManager"]["getEntries"]>): UsageTotals {
	const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			totals.input += entry.message.usage.input;
			totals.output += entry.message.usage.output;
			totals.cacheRead += entry.message.usage.cacheRead;
			totals.cacheWrite += entry.message.usage.cacheWrite;
			totals.cost += entry.message.usage.cost.total;
		}
	}
	return totals;
}

export function installCustomFooter(pi: FooterExtensionAPI, ctx: FooterContext, creditsEnabled: boolean): void {
	ctx.ui.setFooter((tui, theme, footerData) => {
		const unsubBranch = footerData.onBranchChange(() => tui.requestRender());

		return {
			dispose() {
				unsubBranch();
			},
			invalidate() {},
			render(width: number): string[] {
				const model = ctx.model;

				const usage = ctx.sessionManager.getUsageTotals?.() ?? sumUsage(ctx.sessionManager.getEntries());

				const contextUsage = ctx.getContextUsage();
				const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
				const contextPercentValue = contextUsage?.percent ?? 0;
				const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";

				let pwd = process.cwd();
				const home = process.env.HOME || process.env.USERPROFILE;
				if (home && pwd.startsWith(home)) pwd = `~${pwd.slice(home.length)}`;
				const branch = footerData.getGitBranch();
				if (branch) pwd = `${pwd} (${branch})`;
				const sessionName = ctx.sessionManager.getSessionName();
				if (sessionName) pwd = `${pwd} • ${sessionName}`;

				if (pwd.length > width) {
					const half = Math.floor(width / 2) - 2;
					if (half > 1) {
						pwd = `${pwd.slice(0, half)}...${pwd.slice(-(half - 1))}`;
					} else {
						pwd = pwd.slice(0, Math.max(1, width));
					}
				}

				const statsParts: string[] = [];
				if (usage.input) statsParts.push(`↑${formatTokens(usage.input)}`);
				if (usage.output) statsParts.push(`↓${formatTokens(usage.output)}`);
				if (usage.cacheRead) statsParts.push(`R${formatTokens(usage.cacheRead)}`);
				if (usage.cacheWrite) statsParts.push(`W${formatTokens(usage.cacheWrite)}`);

				const usingSubscription = model ? ctx.modelRegistry.isUsingOAuth(model) : false;
				if (usage.cost || usingSubscription) {
					statsParts.push(`$${usage.cost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
				}

				const autoIndicator = " (auto)";
				const contextPercentDisplay =
					contextPercent === "?"
						? `?/${formatTokens(contextWindow)}${autoIndicator}`
						: `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`;

				let contextPercentStr: string;
				if (contextPercentValue > 90) {
					contextPercentStr = theme.fg("error", contextPercentDisplay);
				} else if (contextPercentValue > 70) {
					contextPercentStr = theme.fg("warning", contextPercentDisplay);
				} else {
					contextPercentStr = contextPercentDisplay;
				}
				statsParts.push(contextPercentStr);

				const extensionStatuses = footerData.getExtensionStatuses();
				const creditsStatus = extensionStatuses.get("kilo-credits");
				if (creditsEnabled && creditsStatus) statsParts.push(creditsStatus);
				for (const period of ["day", "week", "month", "year"]) {
					const usageStatus = extensionStatuses.get(`kilo-usage-${period}`);
					if (usageStatus) statsParts.push(usageStatus);
				}

				let statsLeft = statsParts.join(" ");
				let statsLeftWidth = visibleWidth(statsLeft);

				const modelName = model?.id || "no-model";
				let rightSideWithoutProvider = modelName;
				if (model?.reasoning) {
					const thinkingLevel = pi.getThinkingLevel() || "off";
					rightSideWithoutProvider =
						thinkingLevel === "off" ? `${modelName} • thinking off` : `${modelName} • ${thinkingLevel}`;
				}

				let rightSide = rightSideWithoutProvider;
				if (footerData.getAvailableProviderCount() > 1 && model) {
					rightSide = `(${model.provider}) ${rightSideWithoutProvider}`;
					if (statsLeftWidth + 2 + visibleWidth(rightSide) > width) {
						rightSide = rightSideWithoutProvider;
					}
				}

				if (statsLeftWidth > width) {
					const plainStatsLeft = statsLeft.replace(/\x1b\[[0-9;]*m/g, "");
					statsLeft = `${plainStatsLeft.substring(0, width - 3)}...`;
					statsLeftWidth = visibleWidth(statsLeft);
				}

				const rightSideWidth = visibleWidth(rightSide);
				const totalNeeded = statsLeftWidth + 2 + rightSideWidth;

				let statsLine: string;
				if (totalNeeded <= width) {
					const padding = " ".repeat(width - statsLeftWidth - rightSideWidth);
					statsLine = statsLeft + padding + rightSide;
				} else {
					const availableForRight = width - statsLeftWidth - 2;
					if (availableForRight > 3) {
						const plainRight = rightSide.replace(/\x1b\[[0-9;]*m/g, "");
						const truncatedRight = plainRight.substring(0, availableForRight);
						const padding = " ".repeat(width - statsLeftWidth - truncatedRight.length);
						statsLine = statsLeft + padding + truncatedRight;
					} else {
						statsLine = statsLeft;
					}
				}

				const dimStatsLeft = theme.fg("dim", statsLeft);
				const remainder = statsLine.slice(statsLeft.length);
				const dimRemainder = theme.fg("dim", remainder);

				return [theme.fg("dim", pwd), dimStatsLeft + dimRemainder];
			},
		};
	});
}
