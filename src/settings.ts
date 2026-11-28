import { PluginSettingTab, type SettingDefinitionItem } from 'obsidian';
import { sponsorsSettingItemsWithWhatPro } from './license/github-obsidian';
import { helloSettingItems } from './hello/settings';
import {
	MAX_UNDO_STACK,
	suggestTargetProperty,
	type ProjectionProfile,
	type ProjectionRule,
	type ProjectionSeparator,
} from './engine';
import { PRO_UI, isPro } from './pro';
import type BasesNestedYamlPlugin from './main';

export interface BasesNestedYamlSettings {
	/** When false, the tree inspector focuses on nested object mappings only. */
	showFlatProperties: boolean;
	/** Automatically prune empty parent objects after deleting their last child key. */
	pruneEmptyParents: boolean;
	/** Default separator used when generating flat property names from dot paths. */
	defaultSeparator: ProjectionSeparator;
	/** Maximum number of recent batch operations kept in the Pro undo stack. */
	undoStackSize: number;
	/** Saved Pro projection profiles persisted in plugin data. */
	profiles: ProjectionProfile[];
}

export const DEFAULT_PROFILE: ProjectionProfile = {
	id: 'default',
	name: 'Default dot-path profile',
	separator: '_',
	prefix: '',
	overwriteExisting: false,
	rules: [
		{ id: 'r1', sourcePath: 'author.name', targetProperty: 'author_name', enabled: true },
		{ id: 'r2', sourcePath: 'client.billing.rate', targetProperty: 'client_billing_rate', enabled: true },
	],
};

export const DEFAULT_SETTINGS: BasesNestedYamlSettings = {
	showFlatProperties: false,
	pruneEmptyParents: true,
	defaultSeparator: '_',
	undoStackSize: MAX_UNDO_STACK,
	profiles: [DEFAULT_PROFILE],
};

function normalizeRule(raw: unknown, idx: number): ProjectionRule | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const r = raw as Record<string, unknown>;
	const sourcePath = typeof r.sourcePath === 'string' ? r.sourcePath.trim() : '';
	const targetProperty = typeof r.targetProperty === 'string' ? r.targetProperty.trim() : '';
	if (!sourcePath || !targetProperty) return null;
	return {
		id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `rule-${idx + 1}`,
		sourcePath,
		targetProperty,
		enabled: typeof r.enabled === 'boolean' ? r.enabled : true,
	};
}

function normalizeProfile(raw: unknown, idx: number, defaultSeparator: ProjectionSeparator): ProjectionProfile | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const p = raw as Record<string, unknown>;
	const name = typeof p.name === 'string' && p.name.trim() ? p.name.trim() : `Profile ${idx + 1}`;
	const separator: ProjectionSeparator = p.separator === '-' ? '-' : p.separator === '_' ? '_' : defaultSeparator;
	const prefix = typeof p.prefix === 'string' ? p.prefix.trim() : '';
	const overwriteExisting = typeof p.overwriteExisting === 'boolean' ? p.overwriteExisting : false;
	const rawRules = Array.isArray(p.rules) ? p.rules : [];
	const rules = rawRules.map((item, i) => normalizeRule(item, i)).filter((x): x is ProjectionRule => x !== null);
	return {
		id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : `profile-${idx + 1}`,
		name,
		separator,
		prefix,
		overwriteExisting,
		rules,
	};
}

/** Fills gaps and clamps invalid values so hand-edited data.json never breaks the plugin. */
export function normalizeSettings(
	saved: Partial<BasesNestedYamlSettings> | null | undefined,
): BasesNestedYamlSettings {
	const s = saved ?? {};
	const defaultSeparator: ProjectionSeparator = s.defaultSeparator === '-' ? '-' : '_';
	const rawUndo =
		typeof s.undoStackSize === 'number' && Number.isFinite(s.undoStackSize)
			? Math.round(s.undoStackSize)
			: DEFAULT_SETTINGS.undoStackSize;
	const undoStackSize = Math.min(MAX_UNDO_STACK, Math.max(5, rawUndo));
	const rawProfiles = Array.isArray(s.profiles) ? s.profiles : [];
	const profiles = rawProfiles
		.map((p, i) => normalizeProfile(p, i, defaultSeparator))
		.filter((x): x is ProjectionProfile => x !== null);

	const fallbackDefault: ProjectionProfile = {
		...DEFAULT_PROFILE,
		separator: defaultSeparator,
		rules: DEFAULT_PROFILE.rules.map((r) => ({
			...r,
			targetProperty: suggestTargetProperty(r.sourcePath, defaultSeparator, ''),
		})),
	};

	return {
		showFlatProperties: typeof s.showFlatProperties === 'boolean' ? s.showFlatProperties : DEFAULT_SETTINGS.showFlatProperties,
		pruneEmptyParents: typeof s.pruneEmptyParents === 'boolean' ? s.pruneEmptyParents : DEFAULT_SETTINGS.pruneEmptyParents,
		defaultSeparator,
		undoStackSize,
		profiles: profiles.length > 0 ? profiles : [fallbackDefault],
	};
}

export class BasesNestedYamlSettingTab extends PluginSettingTab {
	plugin: BasesNestedYamlPlugin;

	constructor(app: ConstructorParameters<typeof PluginSettingTab>[0], plugin: BasesNestedYamlPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [...this.productSettingDefinitions(), ...helloSettingItems()];
	}

	productSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: 'Show top-level flat properties in tree',
				desc: 'Include scalar and list properties alongside nested YAML objects in the tree inspector.',
				control: {
					type: 'toggle',
					key: 'showFlatProperties',
					defaultValue: DEFAULT_SETTINGS.showFlatProperties,
				},
			},
			{
				name: 'Prune empty parent objects on delete',
				desc: 'Remove an empty parent mapping automatically when its last nested key is deleted.',
				control: {
					type: 'toggle',
					key: 'pruneEmptyParents',
					defaultValue: DEFAULT_SETTINGS.pruneEmptyParents,
				},
			},
			{
				name: 'Default projection separator',
				desc: 'Character used to join nested path segments when suggesting flat property names.',
				control: {
					type: 'dropdown',
					key: 'defaultSeparator',
					defaultValue: DEFAULT_SETTINGS.defaultSeparator,
					options: {
						_: 'Underscore (author_name)',
						'-': 'Hyphen (author-name)',
					},
				},
			},
			{
				name: 'Undo stack history size',
				desc: isPro()
					? `Number of recent projection batches kept for one-click undo (5 to ${MAX_UNDO_STACK}).`
					: `Number of recent projection batches kept for one-click undo (Pro feature, up to ${MAX_UNDO_STACK}).`,
				control: {
					type: 'slider',
					key: 'undoStackSize',
					defaultValue: DEFAULT_SETTINGS.undoStackSize,
					min: 5,
					max: MAX_UNDO_STACK,
					step: 1,
				},
			},
			...(this.plugin.pro ? sponsorsSettingItemsWithWhatPro(this.plugin.pro, PRO_UI, () => this.plugin.openWhatPro()) : []),
		];
	}

	getControlValue(key: string): unknown {
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (key === 'showFlatProperties' && typeof value === 'boolean') {
			this.plugin.settings.showFlatProperties = value;
		} else if (key === 'pruneEmptyParents' && typeof value === 'boolean') {
			this.plugin.settings.pruneEmptyParents = value;
		} else if (key === 'defaultSeparator' && (value === '_' || value === '-')) {
			const prevSep = this.plugin.settings.defaultSeparator;
			this.plugin.settings.defaultSeparator = value;
			const defaultProfile = this.plugin.settings.profiles.find((p) => p.id === 'default');
			if (defaultProfile) {
				defaultProfile.separator = value;
				for (const rule of defaultProfile.rules) {
					const prevSuggested = suggestTargetProperty(rule.sourcePath, prevSep, defaultProfile.prefix);
					if (!rule.targetProperty || rule.targetProperty === prevSuggested) {
						rule.targetProperty = suggestTargetProperty(rule.sourcePath, value, defaultProfile.prefix);
					}
				}
			}
		} else if (key === 'undoStackSize' && typeof value === 'number') {
			this.plugin.settings.undoStackSize = value;
		}
		this.plugin.settings = normalizeSettings(this.plugin.settings);
		if (this.plugin.undoStack.length > this.plugin.settings.undoStackSize) {
			this.plugin.undoStack = this.plugin.undoStack.slice(-this.plugin.settings.undoStackSize);
		}
		await this.plugin.saveSettings();
		this.plugin.refreshViews();
	}
}
