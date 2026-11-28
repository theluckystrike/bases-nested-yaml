// "What Pro adds" for this plugin: the Pro lines of pro-features.ts, each with a demo that runs the real engine
// on sample notes in the window. Never reads or writes a vault file.
import type { App } from 'obsidian';
import { parseYaml } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { demoText, showWhatProAdds, type WhatProDemoFeature, type WhatProModal } from './license/github-obsidian';
import {
	formatDiffLines,
	planNestedYaml,
	projectColumnsIntoBaseYaml,
	pushUndoRecord,
	suggestTargetProperty,
	type NoteFrontmatterSnapshot,
	type ProjectionProfile,
	type ProjectionRule,
	type UndoBatchRecord,
} from './engine';
import { PRO_FEATURES } from './pro-features';
import { PRO_UI, SPONSORS } from './pro';

/** Sample notes for the in-window Pro demos. They live only in memory. */
export const SAMPLE_NOTES: readonly NoteFrontmatterSnapshot[] = [
	{
		path: 'Clients/Acme Corp.md',
		frontmatter: {
			status: 'active',
			author: { name: 'Ada Lovelace', role: 'Lead' },
			client: { billing: { rate: 185, currency: 'USD' }, tier: 'enterprise' },
		},
	},
	{
		path: 'Clients/Northwind.md',
		frontmatter: {
			status: 'review',
			author: { name: 'Grace Hopper', role: 'Architect' },
			client: { billing: { rate: 160, currency: 'EUR' }, tier: 'growth' },
		},
	},
];

const SAMPLE_RULES: readonly ProjectionRule[] = [
	{ id: 'r1', sourcePath: 'author.name', targetProperty: 'author_name', enabled: true },
	{ id: 'r2', sourcePath: 'client.billing.rate', targetProperty: 'client_billing_rate', enabled: true },
	{ id: 'r3', sourcePath: 'client.tier', targetProperty: 'client_tier', enabled: true },
];

const SAMPLE_BASE = [
	'filters:',
	'  and:',
	'    - file.folder == "Clients"',
	'views:',
	'  - type: table',
	'    name: Clients table',
	'    order:',
	'      - file.name',
	'      - note.status',
].join('\n');

const DEMOS: Record<string, (el: HTMLElement) => void> = {
	'dot-path-projection': (el) => {
		const plan = planNestedYaml(SAMPLE_NOTES.slice(0, 1), {
			mode: 'flatten',
			isPro: true,
			rules: SAMPLE_RULES,
			overwriteExisting: true,
		});
		const lines = plan.rows.flatMap((r) => formatDiffLines(r));
		demoText(el, 'Nested paths projected into flat Properties:', lines.join('\n'));
	},
	'base-column-projection': (el) => {
		const res = projectColumnsIntoBaseYaml(
			SAMPLE_BASE,
			['author_name', 'client_billing_rate', 'client_tier'],
			(raw) => parseYaml(raw) as unknown,
		);
		demoText(
			el,
			`Added ${res.addedColumns.length} columns to Clients.base:`,
			res.addedColumns.join(', '),
		);
	},
	'vault-batch-dry-run': (el) => {
		const plan = planNestedYaml(SAMPLE_NOTES, {
			mode: 'flatten',
			isPro: true,
			rules: SAMPLE_RULES,
			overwriteExisting: false,
		});
		const summary = plan.rows.map((r) => `[${r.path}] ${formatDiffLines(r).join(' | ')}`).join('\n');
		demoText(
			el,
			`Dry-run preview (${plan.changedCount} notes changed, ${plan.conflicts.length} conflicts):`,
			summary,
		);
	},
	'saved-profiles': (el) => {
		const profile: ProjectionProfile = {
			id: 'crm-billing',
			name: 'CRM billing',
			separator: '_',
			prefix: 'crm',
			overwriteExisting: true,
			rules: [
				{
					id: 'p1',
					sourcePath: 'client.billing.rate',
					targetProperty: suggestTargetProperty('client.billing.rate', '_', 'crm'),
					enabled: true,
				},
			],
		};
		demoText(
			el,
			`Saved profile "${profile.name}" (separator "${profile.separator}", prefix "${profile.prefix}"):`,
			`${profile.rules[0]!.sourcePath} -> ${profile.rules[0]!.targetProperty}`,
		);
	},
	'reverse-sync-undo': (el) => {
		const flatNote: NoteFrontmatterSnapshot = {
			path: 'Clients/Acme Corp.md',
			frontmatter: {
				author_name: 'Ada Lovelace',
				client_billing_rate: 210,
				client: { billing: { rate: 185 } },
			},
		};
		const plan = planNestedYaml([flatNote], {
			mode: 'reverse-sync',
			isPro: true,
			rules: SAMPLE_RULES.slice(0, 2),
			overwriteExisting: true,
		});
		const undoRec: UndoBatchRecord = {
			id: 'undo-1',
			label: 'Reverse-sync 1 note',
			timestamp: 1764158400000,
			entries: [{ path: flatNote.path, previousContent: '', writtenContent: '' }],
		};
		const stack = pushUndoRecord([], undoRec);
		demoText(
			el,
			'Reverse-sync diff + undo snapshot:',
			`${formatDiffLines(plan.rows[0]!).join(' | ')} (undo stack: ${stack.length} batch)`,
		);
	},
};

export function whatProFeatures(): WhatProDemoFeature[] {
	return PRO_FEATURES.map((f) => ({
		...f,
		demo: DEMOS[f.id] ?? ((el: HTMLElement) => void el.createEl('p', { text: f.line })),
	}));
}

export function openWhatPro(app: App, pro: SponsorsManager | null, pluginId: string, pluginName: string): WhatProModal {
	return showWhatProAdds(app, pro, { pluginId, pluginName, features: whatProFeatures(), priceText: PRO_UI.priceText }, SPONSORS);
}
