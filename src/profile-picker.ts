// /agy change picker: choose which nlauncher container profile the bridge
// runs agy against. Mirrors engine-picker's framed choice modal.

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { dialogChoice, type ChoiceOption, type DialogContext } from "@estebanforge/pi-tui-dialogs";
import { profileContainerDir } from "./agy-profile.js";

export const PROFILE_PICKER_INTRO = [
	"Pick the containerized agy profile the bridge runs against.",
	"",
	"Each profile is an nlauncher sandbox under ~/kontainer-config with its own Google sign-in, conversations and quota.",
	"Applies immediately to this session only (survives /reload). New sessions keep the default in config.json.",
].join("\n");

export function profilePickerItems(profiles: string[], current: string | undefined): ChoiceOption[] {
	return profiles.map((profile) => ({
		value: profile,
		label: profile === current ? `${profile} (current)` : profile,
		description: `~/bin/agy-${profile} · ${profileContainerDir(profile)}`,
	}));
}

function asDialogContext(ui: ExtensionUIContext): DialogContext {
	return { hasUI: true, mode: "tui", ui: ui as unknown as DialogContext["ui"] };
}

export async function showProfilePicker(
	ui: ExtensionUIContext,
	profiles: string[],
	current: string | undefined,
): Promise<string | undefined> {
	const picked = await dialogChoice(asDialogContext(ui), "Antigravity Bridge: choose an agy profile", {
		description: PROFILE_PICKER_INTRO,
		options: profilePickerItems(profiles, current),
		footer: "↑↓ navigate · enter select · esc cancel",
	});
	if (picked === undefined) return undefined;
	return profiles.includes(picked) ? picked : undefined;
}
