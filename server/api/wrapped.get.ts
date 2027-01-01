import { defineHandler, HTTPError } from "nitro";
import type { Wrapped } from "../../shared/utils/wrapped";
import { readTextAsset } from "../utils/read-text-asset";

/** The year in numbers, gathered ahead of time by scripts/build-wrapped.ts. */
export default defineHandler(async () => {
	try {
		return JSON.parse(await readTextAsset("wrapped-2026.json")) as Wrapped;
	} catch (error) {
		console.error("Wrapped fetch error:", error);
		throw new HTTPError({
			status: 500,
			message: "Failed to fetch the 2026 wrapped",
		});
	}
});
