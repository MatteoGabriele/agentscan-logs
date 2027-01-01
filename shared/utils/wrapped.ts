import type { ClassificationLabel } from "@unveil/identity";
import type {
	EcosystemHealthCategory,
	EcosystemHealthItem,
} from "../types/ecosystem-health";
import type { DailyScanEntry } from "./daily-rollup";
import { classifyByScore } from "./health-stats";
import { round } from "./numbers";
import { getTimezoneSummary } from "./timezones";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOURS_PER_DAY = 24;
/** What one repo may contribute to one hour, see MAX_PRS_PER_REPO in the scan. */
const PRS_PER_REPO_HOUR_CAP = 30;
/** Below this a repo's shares say more about luck than about the repo. */
const MIN_PRS_FOR_REPO_RANKING = 300;
const TOP_REPOS = 20;
const RANKED_REPOS = 10;
const TOP_ACCOUNTS = 10;
const WEEKDAYS = [
	"monday",
	"tuesday",
	"wednesday",
	"thursday",
	"friday",
	"saturday",
	"sunday",
];

/** Repos GitHub renamed while both names were, or had been, on the list. */
const RENAMED_REPOS: Record<string, string> = {
	"ggerganov/llama.cpp": "ggml-org/llama.cpp",
	"lobehub/lobe-chat": "lobehub/lobehub",
	"comfyanonymous/comfyui": "comfy-org/comfyui",
	"prisma/prisma": "prisma/orm",
};

/** Scanned alongside its new name, so every row of it is a second copy. */
const DUPLICATED_REPOS = new Set(["facebook/react-native"]);

/**
 * Spans scored by one major tuning of @unveil/identity. The days it was bumped
 * on are left out, as they hold both.
 */
const CLASSIFIER_PERIODS = [
	{ version: "2.0.x", from: "2026-08-27", to: "2026-10-31" },
	{ version: "3.0 - 3.2", from: "2026-11-02", to: "2026-11-14" },
	{ version: "3.3.0", from: "2026-11-16", to: "2026-12-31" },
];

const HOLIDAY_WEEK = { from: "2026-12-21", to: "2026-12-27" };
const HOLIDAY_BASELINE_WEEK = { from: "2026-12-07", to: "2026-12-13" };

const NOTES = [
	"Not a full year: daily data starts on 2026-05-26 and hourly scanning on 2026-08-09.",
	"`sampled` days are fixed-size samples. Read their shares, never their counts, and do not add them to `totals`.",
	"Shares are percentages of scored PRs, which leaves out insufficient-data. PRs opened by GitHub Apps are not scanned at all.",
	"The tracked repo list doubled to 400 on 2026-09-04, so monthly counts do not measure growth.",
	"The classifier was re-tuned on 2026-11-01 and again between 11-11 and 11-15. Compare shares within one `classifierPeriods` entry, not across them.",
	"A repo contributes at most 30 PRs per hour. Counts for repos with `cappedHours` are minimums.",
	"PR status is read within about an hour of opening, so no merge rate can be derived from this data.",
	"`repos`, `categories`, `accounts` and `hoursUtc` come from PR-level rows, which start on 2026-08-26 and miss some hours.",
	"Accounts are told apart by their creation second, so their number is approximate. They are anonymous on purpose.",
	"Timezones are estimated from activity hours, from 2026-11-28 on. They are region-level tendencies and undercount the Americas and Asia.",
	"`descriptions` covers October only. It counts text consistent with agent writing, calibrated on 2021-22 PRs, and is not a measured share of AI-written PRs.",
];

type Counts = Record<ClassificationLabel, number>;

export type WrappedShares = Record<EcosystemHealthCategory, number>;

type DayWithText = DailyScanEntry & {
	text?: { count: number; verdicts: { ai: number; human: number } };
};

type DateRange = { from: string; to: string };

function createCounts(): Counts {
	return { organic: 0, mixed: 0, automation: 0, "insufficient-data": 0 };
}

function percentage(part: number, whole: number): number {
	return whole === 0 ? 0 : round((part / whole) * 100, 1);
}

function describe(counts: Counts) {
	const scored = counts.organic + counts.mixed + counts.automation;

	return {
		prs: scored + counts["insufficient-data"],
		scored,
		counts,
		shares: {
			organic: percentage(counts.organic, scored),
			mixed: percentage(counts.mixed, scored),
			automation: percentage(counts.automation, scored),
		} satisfies WrappedShares,
	};
}

function sumDays(days: DailyScanEntry[]) {
	const counts = createCounts();

	for (const day of days) {
		for (const label of Object.keys(counts) as ClassificationLabel[]) {
			counts[label] += day.classifications[label]?.count ?? 0;
		}
	}

	return { days: days.length, ...describe(counts) };
}

function countBounties(days: DailyScanEntry[]): number {
	return days
		.flatMap((day) => Object.values(day.classifications))
		.reduce((sum, { bountyCount }) => sum + bountyCount, 0);
}

function inRange(days: DailyScanEntry[], { from, to }: DateRange) {
	return days.filter(({ date }) => date >= from && date <= to);
}

export function groupBy<T>(
	items: T[],
	getKey: (item: T) => string,
): Map<string, T[]> {
	const groups = new Map<string, T[]>();

	for (const item of items) {
		const key = getKey(item);
		const group = groups.get(key);
		if (group) {
			group.push(item);
		} else {
			groups.set(key, [item]);
		}
	}

	return groups;
}

function getMonths(days: DailyScanEntry[]) {
	return [...groupBy(days, ({ date }) => date.slice(0, 7))].map(
		([month, monthDays]) => ({ month, ...sumDays(monthDays) }),
	);
}

function getWeekdayIndex(date: string): number {
	return (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
}

function getMissingDates(days: DailyScanEntry[]): string[] {
	const dates = new Set(days.map(({ date }) => date));
	const [first, last] = [days[0], days.at(-1)];
	const missing: string[] = [];

	if (!first || !last) {
		return missing;
	}

	for (
		let time = Date.parse(first.date);
		time <= Date.parse(last.date);
		time += DAY_MS
	) {
		const date = new Date(time).toISOString().slice(0, 10);
		if (!dates.has(date)) {
			missing.push(date);
		}
	}

	return missing;
}

/** Records only compare days that were scanned from the first hour to the last. */
function getRecords(fullDays: DailyScanEntry[]) {
	const described = fullDays.map((day) => {
		const { prs, shares } = sumDays([day]);
		return { date: day.date, prs, shares };
	});
	type Day = (typeof described)[number];
	const highest = (getValue: (day: Day) => number): Day | null =>
		described.reduce<Day | null>(
			(top, day) => (!top || getValue(day) > getValue(top) ? day : top),
			null,
		);

	return {
		busiestDay: highest(({ prs }) => prs),
		mostAutomatedDay: highest(({ shares }) => shares.automation),
		mostOrganicDay: highest(({ shares }) => shares.organic),
	};
}

function getWeekRhythm(fullDays: DailyScanEntry[]) {
	const isWeekend = ({ date }: DailyScanEntry) => getWeekdayIndex(date) >= 5;
	const withAverage = (days: DailyScanEntry[]) => {
		const { days: count, prs, shares } = sumDays(days);
		return {
			days: count,
			averagePrs: count === 0 ? 0 : Math.round(prs / count),
			shares,
		};
	};

	return {
		weekdays: WEEKDAYS.map((weekday, index) => ({
			weekday,
			...withAverage(
				fullDays.filter(({ date }) => getWeekdayIndex(date) === index),
			),
		})),
		workweek: withAverage(fullDays.filter((day) => !isWeekend(day))),
		weekend: withAverage(fullDays.filter(isWeekend)),
	};
}

function countRows(rows: EcosystemHealthItem[]): Counts {
	const counts = createCounts();
	for (const row of rows) {
		counts[classifyByScore(row.score)] += 1;
	}
	return counts;
}

/** Lowercase, current names, and no row that is a copy of another. */
export function normalizeWrappedRows(
	rows: EcosystemHealthItem[],
): EcosystemHealthItem[] {
	return rows
		.map((row) => {
			const name = row.repo_name.toLowerCase();
			return { ...row, repo_name: RENAMED_REPOS[name] ?? name };
		})
		.filter((row) => !DUPLICATED_REPOS.has(row.repo_name));
}

function getRepos(rows: EcosystemHealthItem[]) {
	const repos = [...groupBy(rows, (row) => row.repo_name)]
		.map(([name, repoRows]) => ({
			name,
			...describe(countRows(repoRows)),
			cappedHours: [
				...groupBy(repoRows, (row) => row.created_at).values(),
			].filter((hour) => hour.length >= PRS_PER_REPO_HOUR_CAP).length,
		}))
		.sort((a, b) => b.prs - a.prs || a.name.localeCompare(b.name));
	const ranked = repos.filter(
		({ scored }) => scored >= MIN_PRS_FOR_REPO_RANKING,
	);
	const rankBy = (category: EcosystemHealthCategory) =>
		[...ranked]
			.sort((a, b) => b.shares[category] - a.shares[category])
			.slice(0, RANKED_REPOS);
	const [busiest] = repos;

	return {
		seen: repos.length,
		minPrsForRanking: MIN_PRS_FOR_REPO_RANKING,
		busiest: repos.slice(0, TOP_REPOS),
		mostOrganic: rankBy("organic"),
		mostAutomated: rankBy("automation"),
		/** One repo can carry the whole picture, so here it is without it. */
		withoutBusiest: busiest
			? {
					excluded: busiest.name,
					...describe(
						countRows(rows.filter((row) => row.repo_name !== busiest.name)),
					),
				}
			: null,
	};
}

type Category = { name: string; group: string; repos: readonly string[] };

function getCategories(
	rows: EcosystemHealthItem[],
	categories: readonly Category[],
) {
	const rowsByRepo = groupBy(rows, (row) => row.repo_name);

	return categories
		.map(({ name, group, repos }) => ({
			name,
			group,
			...describe(
				countRows(repos.flatMap((repo) => rowsByRepo.get(repo) ?? [])),
			),
		}))
		.sort((a, b) => b.prs - a.prs);
}

const ACCOUNT_AGES = [
	{ label: "under 30 days", maxDays: 30 },
	{ label: "30 days to 1 year", maxDays: 365 },
	{ label: "1 to 5 years", maxDays: 5 * 365.25 },
	{ label: "5 to 10 years", maxDays: 10 * 365.25 },
	{ label: "over 10 years", maxDays: Number.POSITIVE_INFINITY },
];

function getAgeLabel(row: EcosystemHealthItem): string {
	const days =
		(Date.parse(row.created_at) - Date.parse(row.user_created_at)) / DAY_MS;
	return ACCOUNT_AGES.find(({ maxDays }) => days < maxDays)?.label ?? "";
}

function getAccounts(rows: EcosystemHealthItem[]) {
	const accounts = [...groupBy(rows, (row) => row.user_created_at).values()];
	const busiest = accounts
		.sort((a, b) => b.length - a.length)
		.slice(0, TOP_ACCOUNTS);
	const rowsByAge = groupBy(rows, getAgeLabel);

	return {
		approximateCount: accounts.length,
		withOnePr: accounts.filter(({ length }) => length === 1).length,
		// Counts only: a repo or a date next to them would name the person.
		busiestPrCounts: busiest.map(({ length }) => length),
		busiestShare: percentage(
			busiest.reduce((sum, { length }) => sum + length, 0),
			rows.length,
		),
		byAge: ACCOUNT_AGES.map(({ label }) => {
			const described = describe(countRows(rowsByAge.get(label) ?? []));
			return {
				label,
				shareOfPrs: percentage(described.prs, rows.length),
				...described,
			};
		}),
	};
}

function getHoursUtc(rows: EcosystemHealthItem[]) {
	const rowsByHour = groupBy(rows, (row) => row.created_at.slice(11, 13));

	return Array.from({ length: HOURS_PER_DAY }, (_, hour) => ({
		hour,
		...describe(countRows(rowsByHour.get(String(hour).padStart(2, "0")) ?? [])),
	}));
}

function getDescriptions(days: DayWithText[]) {
	const measured = days.flatMap(({ date, text }) =>
		text ? [{ date, text }] : [],
	);
	const count = measured.reduce((sum, { text }) => sum + text.count, 0);
	const agentLike = measured.reduce(
		(sum, { text }) => sum + text.verdicts.ai,
		0,
	);

	return {
		from: measured[0]?.date ?? null,
		to: measured.at(-1)?.date ?? null,
		count,
		agentLike,
		agentLikeShare: percentage(agentLike, count),
	};
}

export function buildWrapped({
	year,
	entries,
	rows,
	categories,
	generatedAt,
}: {
	year: number;
	entries: DailyScanEntry[];
	/** Every PR-level row that could be recovered, one per PR. */
	rows: EcosystemHealthItem[];
	categories: readonly Category[];
	generatedAt: string;
}) {
	const days = entries
		.filter(({ date }) => date.startsWith(`${year}-`))
		.sort((a, b) => a.date.localeCompare(b.date));
	const measured = days.filter(({ hours }) => hours > 0);
	const fullDays = measured.filter(({ hours }) => hours === HOURS_PER_DAY);
	const sampled = days.filter(({ hours }) => hours === 0);
	const lastDate = days.at(-1)?.date ?? null;

	// Stop where the days stop, so no half-scanned day slips in.
	const yearRows = normalizeWrappedRows(rows).filter(({ created_at }) => {
		const date = created_at.slice(0, 10);
		return date.startsWith(`${year}-`) && lastDate !== null && date <= lastDate;
	});
	const { overall, localHours, dates } = getTimezoneSummary(days);

	return {
		year,
		generatedAt,
		/** False until the last day of the year has been scanned. */
		isFinal: lastDate === `${year}-12-31`,
		period: {
			from: days[0]?.date ?? null,
			to: lastDate,
			hourlyFrom: measured[0]?.date ?? null,
			missingDates: getMissingDates(days),
		},
		totals: { ...sumDays(measured), bountyPrs: countBounties(measured) },
		months: getMonths(measured),
		sampled: { months: getMonths(sampled) },
		classifierPeriods: CLASSIFIER_PERIODS.map((period) => ({
			...period,
			...sumDays(inRange(measured, period)),
		})),
		records: getRecords(fullDays),
		week: getWeekRhythm(fullDays),
		holidays: {
			baseline: {
				...HOLIDAY_BASELINE_WEEK,
				...sumDays(inRange(measured, HOLIDAY_BASELINE_WEEK)),
			},
			holidayWeek: {
				...HOLIDAY_WEEK,
				...sumDays(inRange(measured, HOLIDAY_WEEK)),
			},
		},
		rowCoverage: {
			from: yearRows.reduce<string | null>(
				(first, { created_at }) =>
					first === null || created_at < first ? created_at : first,
				null,
			),
			hours: new Set(yearRows.map(({ created_at }) => created_at)).size,
			prs: yearRows.length,
		},
		repos: getRepos(yearRows),
		categories: getCategories(yearRows, categories),
		accounts: getAccounts(yearRows),
		hoursUtc: getHoursUtc(yearRows),
		timezones: {
			from: dates[0] ?? null,
			to: dates.at(-1) ?? null,
			regions: overall,
			localHours,
		},
		descriptions: getDescriptions(days),
		notes: NOTES,
	};
}

export type Wrapped = ReturnType<typeof buildWrapped>;
