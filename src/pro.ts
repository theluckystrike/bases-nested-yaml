// Pro through GitHub Sponsors. product.yaml pro: holds the same values; fx check compares them.
// Every Pro check in the plugin calls isPro(); views redraw through onProChange(). main.ts binds the manager in onload.
import type { SponsorsConfig, SponsorsManager } from './license/index';
import { showProNoticeWithWhatPro } from './license/github-obsidian';

export const SPONSORS: SponsorsConfig = {
	// Public client id of the seller's OAuth App (device flow on, no client secret anywhere).
	clientId: 'Ov23lic5UPGPZqhBlBGg',
	sponsorLogin: 'theluckystrike',
	minMonthlyUsd: 9,
	oneTimeUsd: 29,
	// 0 = a one-time sponsorship turns Pro on for life.
	oneTimeMonths: 0,
	// Read-only profile access: the sponsorship tier fields need it. No repository or write access.
	scope: 'read:user',
};

export const PRO_UI = {
	proSummary:
		'Pro adds dot-path projection to Properties and .base columns, vault-wide batch projection with dry-run diff preview and undo stack, saved projection profiles, and reverse-sync from flat columns back into nested YAML.',
	priceText: 'Sponsor $9 a month, or $29 once. When you have paid $29 in total, Pro stays on.',
};

const PRO_GO_BASE = 'https://notemods.com/pro/go?p=bases-nested-yaml&s=';

/** Returns the contextual Pro upgrade URL for a UI surface (declared in link_hosts: notemods.com). */
export function proUpgradeUrl(surface: string): string {
	const clean = surface.replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'plugin';
	return `${PRO_GO_BASE}${clean}`;
}

type Listener = () => void;

let manager: SponsorsManager | null = null;
/** Opens the "What Pro adds" window. main.ts sets it in onload. */
let whatPro: (() => void) | null = null;
let unbind: (() => void) | null = null;
const listeners = new Set<Listener>();

/** True when Pro features are on. From the cached GitHub Sponsors answer; never sends a request. */
export function isPro(): boolean {
	return manager?.isPro() ?? false;
}

/** Calls cb each time the Pro state may have changed. Returns a function that removes the listener. */
export function onProChange(cb: Listener): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

/** Connects the facade to the plugin's GitHub Sponsors manager. */
export function bindPro(pro: SponsorsManager): void {
	unbind?.();
	manager = pro;
	unbind = pro.onChange(() => {
		for (const cb of [...listeners]) cb();
	});
}

/** Disconnects the manager and removes all listeners (plugin unload). */
export function resetPro(): void {
	unbind?.();
	unbind = null;
	manager = null;
	whatPro = null;
	listeners.clear();
}

/** Sets the function that opens the "What Pro adds" window (the link in the Pro notice). */
export function bindWhatPro(open: (() => void) | null): void {
	whatPro = open;
}

/**
 * Shows the shared Pro notice: the lead, then the next step for this user. A free user gets a Sponsor on GitHub button.
 * The notice also has a "What Pro adds" link.
 */
export function proNotice(lead: string): void {
	showProNoticeWithWhatPro(manager, lead, () => whatPro?.());
}

/** Renders a clean contextual Pro upgrade card for free users using safe DOM calls. */
export function renderProUpgradeCard(
	container: HTMLElement,
	surface: string,
	headline: string,
	description: string,
	onWhatPro: () => void,
): void {
	if (isPro()) return;
	const card = container.createDiv({ cls: 'bny-pro-card' });
	const header = card.createDiv({ cls: 'bny-pro-card-header' });
	header.createSpan({ cls: 'bny-pro-badge', text: 'Pro' });
	header.createSpan({ cls: 'bny-pro-card-title', text: headline });
	card.createEl('p', { cls: 'bny-pro-card-desc', text: description });
	const actions = card.createDiv({ cls: 'bny-pro-card-actions' });
	const link = actions.createEl('a', {
		cls: 'bny-pro-upgrade-link',
		text: 'Upgrade to Pro',
		href: proUpgradeUrl(surface),
	});
	link.setAttr('target', '_blank');
	link.setAttr('rel', 'noopener noreferrer');
	const whatProBtn = actions.createEl('button', {
		cls: 'bny-btn-secondary',
		text: 'What Pro adds',
		attr: { type: 'button' },
	});
	whatProBtn.addEventListener('click', () => onWhatPro());
}
