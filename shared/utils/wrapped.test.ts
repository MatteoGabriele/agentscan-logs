import { describe, expect, it } from "vitest";
import type { EcosystemHealthItem } from "../types/ecosystem-health";
import type { DailyScanEntry } from "./daily-rollup";
import { buildWrapped, normalizeWrappedRows } from "./wrapped";

function day(
	date: string,
	hours: number,
	[organic, mixed, automation, insufficient]: number[],
): DailyScanEntry {
	const counts = (count = 0) => ({
		count,
		bountyCount: 0,
		prStatusCounts: { open: count, closed: 0, merged: 0 },
	});
	return {
		date,
		createdAt: `${date}T00:00:00.000Z`,
		hours,
		classifications: {
			organic: counts(organic),
			mixed: counts(mixed),
			automation: counts(automation),
			"insufficient-data": counts(insufficient),
		},
	};
}

function row(overrides: Partial<EcosystemHealthItem> = {}) {
	return {
		created_at: "2026-12-18T10:00:00.000Z",
		score: 100,
		pr: 1,
		pr_status: "open",
		user_created_at: "2010-01-01T00:00:00.000Z",
		user_public_repos_count: 1,
		events_count: 1,
		repo_name: "nuxt/nuxt",
		is_bounty: false,
		...overrides,
	} satisfies EcosystemHealthItem;
}

function build(entries: DailyScanEntry[], rows: EcosystemHealthItem[] = []) {
	return buildWrapped({
		year: 2026,
		entries,
		rows,
		categories: [{ name: "Meta", group: "Frontend", repos: ["nuxt/nuxt"] }],
		generatedAt: "2026-12-30T00:00:00.000Z",
	});
}

describe("buildWrapped", () => {
	// A Friday, a Saturday, and a partly scanned Sunday.
	const entries = [
		day("2026-07-01", 0, [90, 5, 5, 0]),
		day("2026-12-18", 24, [70, 10, 20, 10]),
		day("2026-12-19", 24, [30, 10, 60, 0]),
		day("2026-12-20", 12, [0, 0, 500, 0]),
	];

	it("keeps sampled days out of the totals", () => {
		const { totals, sampled } = build(entries);
		expect(totals.prs).toBe(710);
		expect(totals.scored).toBe(700);
		expect(sampled.months).toHaveLength(1);
	});

	it("only lets fully scanned days set records or weekly averages", () => {
		const { records, week } = build(entries);
		expect(records.busiestDay?.date).toBe("2026-12-18");
		expect(records.mostAutomatedDay?.date).toBe("2026-12-19");
		expect(week.weekend).toMatchObject({ days: 1, averagePrs: 100 });
		expect(week.workweek.shares.automation).toBe(20);
	});

	it("is final only once the last day of the year is in", () => {
		expect(build(entries).isFinal).toBe(false);
		expect(build([day("2026-12-31", 24, [1, 0, 0, 0])]).isFinal).toBe(true);
	});

	it("leaves out rows from days that are not rolled up yet", () => {
		const { rowCoverage, categories } = build(entries, [
			row(),
			row({ created_at: "2026-12-21T00:00:00.000Z" }),
		]);
		expect(rowCoverage.prs).toBe(1);
		expect(categories[0]?.prs).toBe(1);
	});

	it("counts the hours a repo hit the cap", () => {
		const { repos } = build(
			entries,
			Array.from({ length: 30 }, () => row()),
		);
		expect(repos.busiest[0]).toMatchObject({ prs: 30, cappedHours: 1 });
	});

	it("exposes accounts as counts, never as identifiers", () => {
		const { accounts } = build(entries, [row(), row()]);
		expect(accounts.busiestPrCounts).toEqual([2]);
		expect(JSON.stringify(accounts)).not.toContain("2010-01-01");
	});

	it("survives a year with nothing in it", () => {
		const wrapped = build([]);
		expect(wrapped.totals.prs).toBe(0);
		expect(wrapped.records.busiestDay).toBeNull();
	});
});

describe("normalizeWrappedRows", () => {
	it("folds casing and renames, and drops the double-scanned name", () => {
		const names = normalizeWrappedRows(
			["PostHog/posthog", "ggerganov/llama.cpp", "facebook/react-native"].map(
				(repo_name) => row({ repo_name }),
			),
		).map(({ repo_name }) => repo_name);
		expect(names).toEqual(["posthog/posthog", "ggml-org/llama.cpp"]);
	});
});
