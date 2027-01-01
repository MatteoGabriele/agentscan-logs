/// <reference types="node" />
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { libraryCategories } from "../shared/daily-scan";
import type { EcosystemHealthItem } from "../shared/types/ecosystem-health";
import { unpack } from "../shared/utils/compactor";
import type { DailyScanEntry } from "../shared/utils/daily-rollup";
import { buildWrapped, groupBy } from "../shared/utils/wrapped";

/**
 * Gathers the year into the file /api/wrapped serves.
 *
 * The hourly log only keeps its last 30 hours, so the PR-level rows are read
 * back from the git history of that file. That needs a full clone, which is why
 * this runs by hand and commits its result instead of running in the endpoint.
 *
 * Usage: pnpm wrapped
 */

const YEAR = 2026;
const HOURLY_FILE = "data/hourly-window-scan-results.txt";
const DAILY_FILE = "data/daily-scan-results.json";
const OUTPUT_FILE = `data/wrapped-${YEAR}.json`;
/** Well under the 30 hours one snapshot holds, so neighbours always overlap. */
const COMMITS_PER_SNAPSHOT = 6;
const CONCURRENT_READS = 4;
const MAX_BUFFER = 64 * 1024 * 1024;

const execFileAsync = promisify(execFile);

async function git(...args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		encoding: "utf-8",
		maxBuffer: MAX_BUFFER,
	});
	return stdout;
}

async function readSnapshots(commits: string[]): Promise<string[]> {
	const snapshots: string[] = [];

	for (let i = 0; i < commits.length; i += CONCURRENT_READS) {
		const batch = commits.slice(i, i + CONCURRENT_READS);
		snapshots.push(
			...(await Promise.all(
				batch.map((commit) => git("show", `${commit}:${HOURLY_FILE}`)),
			)),
		);
	}

	return snapshots;
}

async function recoverRows(): Promise<EcosystemHealthItem[]> {
	if ((await git("rev-parse", "--is-shallow-repository")).trim() === "true") {
		throw new Error("This needs the full git history: git fetch --unshallow");
	}

	const log = await git("log", "--reverse", "--format=%H", "--", HOURLY_FILE);
	const snapshots = await readSnapshots(
		log
			.split("\n")
			.filter(Boolean)
			.filter((_, index) => index % COMMITS_PER_SNAPSHOT === 0),
	);
	snapshots.push(readFileSync(HOURLY_FILE, "utf-8"));

	// The same hour sits in several snapshots. Keep its fullest copy.
	const rowsByHour = new Map<string, EcosystemHealthItem[]>();
	for (const snapshot of snapshots) {
		for (const [hour, rows] of groupBy(
			unpack(snapshot),
			(row) => row.created_at,
		)) {
			if (rows.length >= (rowsByHour.get(hour)?.length ?? 0)) {
				rowsByHour.set(hour, rows);
			}
		}
	}

	return [...rowsByHour.values()].flat();
}

async function main() {
	const entries: DailyScanEntry[] = JSON.parse(
		readFileSync(DAILY_FILE, "utf-8"),
	);
	const wrapped = buildWrapped({
		year: YEAR,
		entries,
		rows: await recoverRows(),
		categories: libraryCategories,
		generatedAt: new Date().toISOString(),
	});

	writeFileSync(OUTPUT_FILE, `${JSON.stringify(wrapped, null, 2)}\n`);
	console.log(
		`${OUTPUT_FILE}: ${wrapped.totals.prs} PRs, ${wrapped.period.from} to ${wrapped.period.to}${wrapped.isFinal ? "" : " (not final)"}`,
	);
}

await main();
