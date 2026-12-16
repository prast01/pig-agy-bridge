// Container profile support for nlauncher-isolated `agy` installs.
//
// On hosts where `agy` is run through `nlauncher` (https://github.com/...),
// every account lives in its own HOME sandbox:
//   launcher: ~/bin/agy-<profile>            (symlink to the nlauncher script)
//   HOME:     ~/kontainer-config/agy-<profile>/
//   gemini:   ~/kontainer-config/agy-<profile>/.gemini
// so credentials, conversations (brain/), settings and the OAuth token stay
// per profile.
//
// The bridge, however, resolves everything from os.homedir()/.gemini and
// spawns `agy` from PATH. Selecting a profile here makes BOTH sides agree:
// the spawned binary is the nlauncher entry (which sets HOME for the child)
// and every bridge path that used to read ~/.gemini reads the profile's
// .gemini instead.
//
// A profile can be chosen with `/agy change [profile]`, the `profile` key in
// <agentDir>/antigravity-bridge/config.json, or the AGY_PROFILE env var
// (env wins over the file). Without a profile the bridge behaves exactly like
// upstream: AGY_BIN || "agy" and ~/.gemini.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "./config.js";

/** Same character set nlauncher accepts for its app names. */
export const PROFILE_NAME_RE = /^[a-zA-Z0-9._-]+$/;

/** Trim + validate a raw profile name. Anything invalid (empty, separators,
 *  "..") returns undefined so it can never escape the kontainer-config root. */
export function sanitizeProfileName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const name = raw.trim();
	if (!name || name === "." || name === ".." || !PROFILE_NAME_RE.test(name)) return undefined;
	return name;
}

/** ~/kontainer-config */
export function profileContainerRoot(home: string = os.homedir()): string {
	return path.join(home, "kontainer-config");
}

/** ~/bin (where nlauncher puts its per-profile launcher symlinks). */
export function profileLauncherBinDir(home: string = os.homedir()): string {
	return path.join(home, "bin");
}

/** `alpha` -> ~/kontainer-config/agy-alpha */
export function profileContainerDir(profile: string, home: string = os.homedir()): string {
	return path.join(profileContainerRoot(home), `agy-${profile}`);
}

/** `alpha` -> ~/kontainer-config/agy-alpha/.gemini */
export function profileGeminiHome(profile: string, home: string = os.homedir()): string {
	return path.join(profileContainerDir(profile, home), ".gemini");
}

/** `alpha` -> ~/bin/agy-alpha (the nlauncher wrapper). */
export function profileLauncherBin(profile: string, home: string = os.homedir()): string {
	return path.join(profileLauncherBinDir(home), `agy-${profile}`);
}

/** Active profile: AGY_PROFILE env wins over the config file (including an
 *  explicit empty string set by `/agy change off`, which overrides the file
 *  back to host ~/.gemini for this session only). */
export function activeProfile(): string | undefined {
	if (process.env.AGY_PROFILE !== undefined) {
		return sanitizeProfileName(process.env.AGY_PROFILE);
	}
	return sanitizeProfileName(loadConfig().profile);
}

/** The gemini home agy works against: the active profile's container .gemini,
 *  else the host ~/.gemini. `home` stays injectable for tests. */
export function geminiHomeDir(home: string = os.homedir()): string {
	const profile = activeProfile();
	return profile ? profileGeminiHome(profile, home) : path.join(home, ".gemini");
}

/** Binary the bridge spawns. A selected profile points at the nlauncher
 *  entry (which rewrites HOME for the child); otherwise AGY_BIN, then bare
 *  `agy` on PATH - upstream behavior unchanged. */
export function resolveAgyBinaryPath(home: string = os.homedir()): string {
	const profile = activeProfile();
	if (profile) {
		const launcher = profileLauncherBin(profile, home);
		if (fs.existsSync(launcher)) return launcher;
	}
	return process.env.AGY_BIN || "agy";
}

/** Discover nlauncher container profiles: directories named `agy-*` under
 *  ~/kontainer-config that carry a .gemini dir. Sorted, unique. */
export function listAgyProfiles(home: string = os.homedir()): string[] {
	const root = profileContainerRoot(home);
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const entry of entries) {
		if (!entry.name.startsWith("agy-")) continue;
		const profile = entry.name.slice("agy-".length);
		if (!PROFILE_NAME_RE.test(profile)) continue;
		try {
			if (!fs.statSync(path.join(root, entry.name, ".gemini")).isDirectory()) continue;
		} catch {
			continue;
		}
		out.push(profile);
	}
	return out.sort();
}
