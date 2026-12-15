// Per-account quota across nlauncher container profiles.
//
// Two sources, both account-level (a Google account's quota is shared by
// every conversation it runs):
//
//  1. herdr-agent-usage statusLine snapshots (passive, instant, no spawn):
//     agy's configured statusLine writes
//     ~/.gemini/antigravity-cli/herdr-usagebar/sessions/<id>.json on every
//     status update, carrying quota buckets, email and plan tier. Each
//     container profile has its own HOME, so each profile's snapshot file
//     describes that account. Freshness bound matches herdr's (4 hours).
//  2. `agy --print /usage --output-format json` through the profile's
//     nlauncher entry (live, ~2-10s, zero tokens) when no snapshot is fresh
//     or the user asks for a profile that never ran the statusLine.
//
// `/agy quota` keeps the active account's live report; `/agy quota all`
// renders every discovered profile, `/agy quota <profile>` one of them.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activeProfile, listAgyProfiles, profileGeminiHome, profileLauncherBin } from "./agy-profile.js";
import { fetchAgyQuota, quotaBar, resetLabel, type AgyQuotaReport } from "./usage.js";

/** Same bound as herdr-agent-usage's SnapshotFreshnessMs. */
export const SNAPSHOT_FRESH_MS = 4 * 60 * 60 * 1000;

export interface ProfileQuotaBucket {
	id: string;
	label: string;
	rank: number;
	remainingFraction: number;
	resetTime?: string;
}

export interface ProfileQuota {
	profile: string;
	email?: string;
	planTier?: string;
	source: "snapshot" | "live" | "snapshot-stale" | "none";
	ageMs?: number;
	buckets: ProfileQuotaBucket[];
	error?: string;
}

interface HerdrSnapshotFile {
	email?: string;
	plan_tier?: string;
	updated_at_ms?: number;
	quota?: Record<string, { remaining_fraction?: number; reset_time?: string }>;
}

/** ~/kontainer-config/agy-<profile>/.gemini/antigravity-cli/herdr-usagebar/sessions */
export function snapshotSessionsDir(profile: string, home?: string): string {
	return path.join(profileGeminiHome(profile, home ?? os.homedir()), "antigravity-cli", "herdr-usagebar", "sessions");
}

const SNAPSHOT_LABELS: Record<string, { label: string; rank: number }> = {
	"gemini-5h": { label: "Gemini · 5h", rank: 0 },
	"gemini-weekly": { label: "Gemini · weekly", rank: 1 },
	"3p-5h": { label: "Claude/GPT · 5h", rank: 2 },
	"3p-weekly": { label: "Claude/GPT · weekly", rank: 3 },
};

function readJsonFile(file: string): HerdrSnapshotFile | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as HerdrSnapshotFile;
	} catch {
		/* unreadable or malformed: skip */
	}
	return undefined;
}

/** Newest statusLine snapshot for one profile (regardless of freshness). */
export function readHerdrSnapshot(
	profile: string,
	nowMs: number = Date.now(),
): { email?: string; planTier?: string; updatedAtMs?: number; buckets: ProfileQuotaBucket[]; fresh: boolean } | undefined {
	let dir: string;
	try {
		dir = snapshotSessionsDir(profile);
	} catch {
		return undefined;
	}
	let entries: string[];
	try {
		entries = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return undefined;
	}
	let best: { file: string; snap: HerdrSnapshotFile; updatedAtMs: number } | undefined;
	for (const name of entries) {
		const file = path.join(dir, name);
		const snap = readJsonFile(file);
		if (!snap) continue;
		const updatedAtMs = typeof snap.updated_at_ms === "number" ? snap.updated_at_ms : 0;
		if (!best || updatedAtMs > best.updatedAtMs) best = { file, snap, updatedAtMs };
	}
	if (!best) return undefined;

	const buckets: ProfileQuotaBucket[] = [];
	const quota = best.snap.quota && typeof best.snap.quota === "object" ? best.snap.quota : {};
	for (const [id, raw] of Object.entries(quota)) {
		const fraction = typeof raw?.remaining_fraction === "number" ? raw.remaining_fraction : undefined;
		if (fraction === undefined) continue;
		const meta = SNAPSHOT_LABELS[id] ?? { label: id, rank: 9 };
		buckets.push({
			id,
			label: meta.label,
			rank: meta.rank,
			remainingFraction: Math.max(0, Math.min(1, fraction)),
			...(typeof raw.reset_time === "string" && raw.reset_time !== "" ? { resetTime: raw.reset_time } : {}),
		});
	}
	buckets.sort((a, b) => a.rank - b.rank);
	const updatedAtMs = best.updatedAtMs > 0 ? best.updatedAtMs : undefined;
	const fresh = updatedAtMs !== undefined && nowMs - updatedAtMs >= 0 && nowMs - updatedAtMs <= SNAPSHOT_FRESH_MS;
	return {
		...(typeof best.snap.email === "string" && best.snap.email !== "" ? { email: best.snap.email } : {}),
		...(typeof best.snap.plan_tier === "string" && best.snap.plan_tier !== "" ? { planTier: best.snap.plan_tier } : {}),
		...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
		buckets,
		fresh,
	};
}

function reportToBuckets(report: AgyQuotaReport): ProfileQuotaBucket[] {
	const out: ProfileQuotaBucket[] = [];
	report.groups.forEach((group, gi) => {
		const prefix = group.name === "Gemini Models" ? "Gemini" : group.name === "Claude and GPT models" ? "Claude/GPT" : group.name;
		for (const bucket of group.buckets) {
			const window = bucket.window === "weekly" ? "weekly" : bucket.window;
			out.push({
				id: bucket.id ?? `${group.name}:${window}`,
				label: `${prefix} · ${window}`,
				rank: gi * 2 + (window === "5h" ? 0 : 1),
				remainingFraction: bucket.remainingFraction,
				...(bucket.resetTime ? { resetTime: bucket.resetTime } : {}),
			});
		}
	});
	out.sort((a, b) => a.rank - b.rank);
	return out;
}

/** Quota for one container profile: fresh statusLine snapshot when present,
 *  otherwise a live `/usage` call through that profile's launcher. */
export async function fetchProfileQuota(profile: string, nowMs: number = Date.now()): Promise<ProfileQuota> {
	const snapshot = readHerdrSnapshot(profile, nowMs);
	if (snapshot && snapshot.fresh && snapshot.buckets.length > 0) {
		return {
			profile,
			source: "snapshot",
			...(snapshot.email ? { email: snapshot.email } : {}),
			...(snapshot.planTier ? { planTier: snapshot.planTier } : {}),
			...(snapshot.updatedAtMs !== undefined ? { ageMs: nowMs - snapshot.updatedAtMs } : {}),
			buckets: snapshot.buckets,
		};
	}
	const report = await fetchAgyQuota(profileLauncherBin(profile));
	if (report) {
		return {
			profile,
			source: "live",
			...(snapshot?.email ? { email: snapshot.email } : {}),
			...(snapshot?.planTier ? { planTier: snapshot.planTier } : {}),
			buckets: reportToBuckets(report),
		};
	}
	if (snapshot && snapshot.buckets.length > 0) {
		return {
			profile,
			source: "snapshot-stale",
			...(snapshot.email ? { email: snapshot.email } : {}),
			...(snapshot.planTier ? { planTier: snapshot.planTier } : {}),
			...(snapshot.updatedAtMs !== undefined ? { ageMs: nowMs - snapshot.updatedAtMs } : {}),
			buckets: snapshot.buckets,
			error: "live /usage failed; showing the last statusLine snapshot",
		};
	}
	return { profile, source: "none", buckets: [], error: "no snapshot and /usage failed" };
}

/** Fetch several profiles concurrently (each spawns at most one agy). */
export async function fetchProfilesQuota(profiles: string[], nowMs: number = Date.now()): Promise<ProfileQuota[]> {
	return Promise.all(profiles.map((profile) => fetchProfileQuota(profile, nowMs)));
}

function ageLabel(ageMs: number): string {
	const minutes = Math.max(0, Math.round(ageMs / 60_000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

export function formatProfileQuota(result: ProfileQuota, active: string | undefined, now: Date = new Date()): string {
	const marker = result.profile === active ? ">" : " ";
	const identity = [result.email, result.planTier].filter(Boolean).join(" · ");
	const sourceNote =
		result.source === "snapshot"
			? `snapshot${result.ageMs !== undefined ? ` ${ageLabel(result.ageMs)}` : ""}`
			: result.source === "live"
				? "live"
				: result.source === "snapshot-stale"
					? `stale snapshot${result.ageMs !== undefined ? ` ${ageLabel(result.ageMs)}` : ""}`
					: "unavailable";
	const lines: string[] = [`${marker} agy-${result.profile}${identity ? ` · ${identity}` : ""}  (${sourceNote})`];
	if (result.buckets.length === 0) {
		lines.push(`    ${result.error ?? "no quota data"}`);
		return lines.join("\n");
	}
	const pad = Math.max(...result.buckets.map((b) => b.label.length));
	for (const bucket of result.buckets) {
		const pct = Math.round(bucket.remainingFraction * 100);
		const reset = bucket.resetTime ? ` · ${resetLabel(bucket.resetTime, now)}` : "";
		lines.push(`    ${bucket.label.padEnd(pad)}  ${quotaBar(bucket.remainingFraction)} ${String(pct).padStart(3)}%${reset}`);
	}
	if (result.error) lines.push(`    note: ${result.error}`);
	return lines.join("\n");
}

export function formatProfilesQuota(results: ProfileQuota[], active: string | undefined, now: Date = new Date()): string {
	const lines = ["Antigravity quota (per container profile)", ""];
	results.forEach((result, i) => {
		if (i > 0) lines.push("");
		lines.push(formatProfileQuota(result, active, now));
	});
	return lines.join("\n");
}
