import { App, Modal, Notice, TFile } from 'obsidian';
import {
	discoverProjectionRules,
	formatDiffLines,
	planNestedYaml,
	suggestTargetProperty,
	type NestedOperationPlan,
	type NoteFrontmatterSnapshot,
	type ProjectionProfile,
	type ProjectionRule,
	type ProjectionSeparator,
} from './engine';
import { isPro } from './pro';
import { renderNestedTreeWorkbench, type ParsedFrontmatterState } from './view';
import type BasesNestedYamlPlugin from './main';

const PREVIEW_CAP = 50;

function planFingerprint(plan: NestedOperationPlan): string {
	return JSON.stringify({
		changedCount: plan.changedCount,
		skippedCount: plan.skippedCount,
		conflicts: plan.conflicts,
		rows: plan.rows
			.filter((r) => r.changed)
			.map((r) => ({ path: r.path, diffs: r.diffs })),
	});
}

/** Free modal tree inspector & editor for the active note. */
export class NestedInspectorModal extends Modal {
	private readonly plugin: BasesNestedYamlPlugin;
	private readonly file: TFile | null;
	private readonly collapsedPaths = new Set<string>();
	private lastSignature: string | null = null;
	private pendingRefresh = false;
	private readonly onFocusOut = (): void => {
		if (this.pendingRefresh) {
			this.pendingRefresh = false;
			void this.render(false);
		}
	};
	private renderToken = 0;

	constructor(app: App, plugin: BasesNestedYamlPlugin, file: TFile | null) {
		super(app);
		this.plugin = plugin;
		this.file = file;
	}

	getFilePath(): string | null {
		return this.file?.path ?? null;
	}

	onOpen(): void {
		this.modalEl.addClass('bny-inspector-modal');
		this.contentEl.addEventListener('focusout', this.onFocusOut);
		this.plugin.trackModal(this);
		void this.render(true);
	}

	onClose(): void {
		this.renderToken++;
		this.lastSignature = null;
		this.pendingRefresh = false;
		this.contentEl.removeEventListener('focusout', this.onFocusOut);
		this.plugin.untrackModal(this);
		this.contentEl.empty();
	}

	async render(force = false): Promise<void> {
		const token = ++this.renderToken;
		const parsed: ParsedFrontmatterState =
			this.file && this.file.extension === 'md'
				? await this.plugin.readFrontmatterLive(this.file)
				: { data: {}, error: null };
		if (token !== this.renderToken) return;

		const sig = JSON.stringify({
			path: this.file?.path ?? null,
			parsed,
			showFlat: this.plugin.settings.showFlatProperties,
			pro: isPro(),
			collapsed: [...this.collapsedPaths].sort(),
		});
		if (!force && sig === this.lastSignature) return;
		const activeEl = this.contentEl.doc.activeElement;
		if (!force && activeEl && this.contentEl.contains(activeEl) && activeEl.tagName === 'INPUT') {
			this.pendingRefresh = true;
			return;
		}
		this.pendingRefresh = false;
		this.lastSignature = sig;

		renderNestedTreeWorkbench(
			this.contentEl,
			this.plugin,
			this.file,
			parsed,
			'modal',
			this.collapsedPaths,
			() => {
				void this.render(true);
			},
		);
	}
}

/** Pro modal: configure dot-path projection profiles, preview dry-run diffs, project to Properties and .base columns. */
export class ProjectionModal extends Modal {
	private readonly plugin: BasesNestedYamlPlugin;
	private readonly activeFile: TFile | null;
	private selectedProfileId: string;
	private targetScope: 'active' | 'folder' | 'vault';
	private folderFilter = '';
	private selectedBasePath = '';
	private lastPlan: NestedOperationPlan | null = null;
	private applying = false;

	constructor(app: App, plugin: BasesNestedYamlPlugin, activeFile: TFile | null) {
		super(app);
		this.plugin = plugin;
		this.activeFile = activeFile;
		this.selectedProfileId = plugin.settings.profiles[0]?.id ?? 'default';
		this.targetScope = activeFile && activeFile.extension === 'md' ? 'active' : 'vault';
		const rawParent = activeFile?.parent?.path ?? '';
		this.folderFilter = rawParent === '/' ? '' : rawParent;
	}

	onOpen(): void {
		this.modalEl.addClass('bny-projection-modal');
		this.plugin.trackModal(this);
		this.render();
	}

	onClose(): void {
		this.plugin.untrackModal(this);
		this.contentEl.empty();
	}

	private activeProfile(): ProjectionProfile {
		const found = this.plugin.settings.profiles.find((p) => p.id === this.selectedProfileId);
		if (found) return found;
		const first = this.plugin.settings.profiles[0]!;
		this.selectedProfileId = first.id;
		return first;
	}

	private clearStalePreview(): void {
		this.lastPlan = null;
		this.contentEl.querySelector('.bny-diff-preview')?.remove();
		const applyBtn = this.contentEl.querySelector<HTMLButtonElement>('.bny-modal-actions button.mod-cta');
		if (applyBtn && !this.applying && this.targetScope !== 'active') {
			applyBtn.setText('Preview before applying');
		}
	}

	private listVaultFolders(): string[] {
		const folders = new Set<string>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			const parent = file.parent?.path ?? '';
			if (!parent || parent === '/') continue;
			const parts = parent.split('/').filter(Boolean);
			let acc = '';
			for (const part of parts) {
				acc = acc ? `${acc}/${part}` : part;
				folders.add(acc);
			}
		}
		return [...folders].sort((a, b) => a.localeCompare(b));
	}

	private collectTargetFiles(): TFile[] {
		if (this.targetScope === 'active') {
			return this.activeFile && this.activeFile.extension === 'md' ? [this.activeFile] : [];
		}
		const allMd = this.app.vault.getMarkdownFiles();
		if (this.targetScope === 'folder') {
			const prefix = this.folderFilter.trim().replace(/^\/+|\/+$/g, '');
			if (!prefix) return allMd;
			return allMd.filter((f) => f.path === prefix || f.path.startsWith(`${prefix}/`));
		}
		return allMd;
	}

	private async collectSnapshots(files: readonly TFile[]): Promise<{ snapshots: NoteFrontmatterSnapshot[]; parseErrors: string[] }> {
		const snapshots: NoteFrontmatterSnapshot[] = [];
		const parseErrors: string[] = [];
		for (const file of files) {
			const parsed = await this.plugin.readFrontmatterLive(file);
			if (parsed.error) {
				parseErrors.push(`${file.path}: YAML parse error (${parsed.error})`);
			} else {
				snapshots.push({ path: file.path, frontmatter: parsed.data });
			}
		}
		return { snapshots, parseErrors };
	}

	private buildPlanWithParseErrors(
		snapshots: readonly NoteFrontmatterSnapshot[],
		parseErrors: readonly string[],
		profile: ProjectionProfile,
	): NestedOperationPlan {
		const plan = planNestedYaml(snapshots, {
			mode: 'flatten',
			isPro: true,
			rules: profile.rules,
			overwriteExisting: profile.overwriteExisting,
		});
		if (parseErrors.length > 0) {
			return {
				...plan,
				skippedCount: plan.skippedCount + parseErrors.length,
				conflicts: [...parseErrors, ...plan.conflicts],
			};
		}
		return plan;
	}

	private syncAutoRuleTargets(
		profile: ProjectionProfile,
		prevSep: ProjectionSeparator,
		prevPrefix: string,
		targetInputs: Map<string, HTMLInputElement>,
	): void {
		for (const rule of profile.rules) {
			if (!rule.sourcePath) continue;
			const prevSuggested = suggestTargetProperty(rule.sourcePath, prevSep, prevPrefix);
			if (!rule.targetProperty || rule.targetProperty === prevSuggested) {
				const nextSuggested = suggestTargetProperty(rule.sourcePath, profile.separator, profile.prefix);
				rule.targetProperty = nextSuggested;
				const inputEl = targetInputs.get(rule.id);
				if (inputEl) inputEl.value = nextSuggested;
			}
		}
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		const profile = this.activeProfile();
		const targetInputs = new Map<string, HTMLInputElement>();

		contentEl.createEl('h2', { text: 'Project nested YAML to Properties and Bases' });

		// Profile bar
		const profileBar = contentEl.createDiv({ cls: 'bny-form-row' });
		profileBar.createSpan({ cls: 'bny-label', text: 'Profile' });
		const profileSelect = profileBar.createEl('select', { attr: { 'aria-label': 'Projection profile' } });
		for (const p of this.plugin.settings.profiles) {
			const opt = profileSelect.createEl('option', { value: p.id, text: p.name });
			if (p.id === profile.id) opt.selected = true;
		}
		profileSelect.addEventListener('change', () => {
			this.selectedProfileId = profileSelect.value;
			this.lastPlan = null;
			this.render();
		});

		const newProfileBtn = profileBar.createEl('button', {
			cls: 'bny-btn-secondary',
			text: 'Save as new profile',
			attr: { type: 'button' },
		});
		newProfileBtn.addEventListener('click', () => {
			if (!this.plugin.requireProSavedProfiles()) return;
			const nextNum = this.plugin.settings.profiles.length + 1;
			const cloned: ProjectionProfile = {
				id: `profile-${Date.now()}`,
				name: `Profile ${nextNum}`,
				separator: profile.separator,
				prefix: profile.prefix,
				overwriteExisting: profile.overwriteExisting,
				rules: profile.rules.map((r) => ({ ...r })),
			};
			this.plugin.settings.profiles.push(cloned);
			this.selectedProfileId = cloned.id;
			void this.plugin.saveSettings().then(() => {
				new Notice(`Saved profile "${cloned.name}".`);
				this.render();
			});
		});

		if (this.plugin.settings.profiles.length > 1) {
			const delProfileBtn = profileBar.createEl('button', {
				cls: 'bny-row-action bny-delete-btn',
				text: 'Delete profile',
				attr: { type: 'button' },
			});
			delProfileBtn.addEventListener('click', () => {
				if (!this.plugin.requireProSavedProfiles()) return;
				const idx = this.plugin.settings.profiles.findIndex((p) => p.id === profile.id);
				if (idx >= 0) {
					const removed = this.plugin.settings.profiles.splice(idx, 1)[0];
					this.selectedProfileId = this.plugin.settings.profiles[0]!.id;
					this.lastPlan = null;
					void this.plugin.saveSettings().then(() => {
						new Notice(`Deleted profile "${removed?.name ?? ''}".`);
						this.render();
					});
				}
			});
		}

		// Profile details: editable name + prefix
		const detailsRow = contentEl.createDiv({ cls: 'bny-form-row' });
		detailsRow.createSpan({ cls: 'bny-label', text: 'Profile name' });
		const nameInput = detailsRow.createEl('input', {
			cls: 'bny-rule-input',
			attr: { type: 'text', value: profile.name, placeholder: 'CRM billing', 'aria-label': 'Profile name' },
		});
		nameInput.addEventListener('change', () => {
			const trimmed = nameInput.value.trim();
			if (trimmed) {
				profile.name = trimmed;
				const opt = profileSelect.querySelector(`option[value="${profile.id}"]`);
				if (opt) opt.textContent = trimmed;
				void this.plugin.saveSettings();
			}
		});

		detailsRow.createSpan({ cls: 'bny-label', text: 'Prefix' });
		const prefixInput = detailsRow.createEl('input', {
			cls: 'bny-folder-input',
			attr: { type: 'text', value: profile.prefix, placeholder: 'crm', 'aria-label': 'Property prefix' },
		});
		prefixInput.addEventListener('input', () => {
			const prevPrefix = profile.prefix;
			profile.prefix = prefixInput.value.trim();
			this.syncAutoRuleTargets(profile, profile.separator, prevPrefix, targetInputs);
			this.clearStalePreview();
			void this.plugin.saveSettings();
		});

		// Scope + separator + overwrite
		const scopeRow = contentEl.createDiv({ cls: 'bny-form-row' });
		scopeRow.createSpan({ cls: 'bny-label', text: 'Scope' });
		const scopeSelect = scopeRow.createEl('select', { attr: { 'aria-label': 'Projection scope' } });
		const scopes: Array<[typeof this.targetScope, string]> = [
			['active', 'Active note'],
			['folder', 'Folder'],
			['vault', 'Entire vault'],
		];
		for (const [val, label] of scopes) {
			const opt = scopeSelect.createEl('option', { value: val, text: label });
			if (val === this.targetScope) opt.selected = true;
		}
		scopeSelect.addEventListener('change', () => {
			this.targetScope = scopeSelect.value as 'active' | 'folder' | 'vault';
			this.lastPlan = null;
			this.render();
		});

		if (this.targetScope === 'folder') {
			const folders = this.listVaultFolders();
			const folderSelect = scopeRow.createEl('select', {
				cls: 'bny-folder-input',
				attr: { 'aria-label': 'Folder path' },
			});
			folderSelect.createEl('option', { value: '', text: 'All folders' });
			for (const folder of folders) {
				const opt = folderSelect.createEl('option', { value: folder, text: folder });
				if (folder === this.folderFilter) opt.selected = true;
			}
			folderSelect.addEventListener('change', () => {
				this.folderFilter = folderSelect.value;
				this.clearStalePreview();
			});
		}

		const sepSelect = scopeRow.createEl('select', { attr: { 'aria-label': 'Separator' } });
		const seps: Array<[ProjectionSeparator, string]> = [
			['_', 'Underscore (_)'],
			['-', 'Hyphen (-)'],
		];
		for (const [val, label] of seps) {
			const opt = sepSelect.createEl('option', { value: val, text: label });
			if (val === profile.separator) opt.selected = true;
		}
		sepSelect.addEventListener('change', () => {
			const prevSep = profile.separator;
			profile.separator = sepSelect.value === '-' ? '-' : '_';
			this.syncAutoRuleTargets(profile, prevSep, profile.prefix, targetInputs);
			this.clearStalePreview();
			void this.plugin.saveSettings();
		});

		const overwriteLabel = scopeRow.createEl('label', { cls: 'bny-checkbox-label' });
		const overwriteCb = overwriteLabel.createEl('input', { attr: { type: 'checkbox' } });
		overwriteCb.checked = profile.overwriteExisting;
		overwriteCb.addEventListener('change', () => {
			profile.overwriteExisting = overwriteCb.checked;
			this.clearStalePreview();
			void this.plugin.saveSettings();
		});
		overwriteLabel.createSpan({ text: 'Overwrite existing flat properties' });

		// Optional .base file selector
		const baseFiles = this.app.vault.getFiles().filter((f) => f.extension === 'base');
		const baseRow = contentEl.createDiv({ cls: 'bny-form-row' });
		baseRow.createSpan({ cls: 'bny-label', text: 'Add columns to .base file' });
		const baseSelect = baseRow.createEl('select', { attr: { 'aria-label': 'Target Base file' } });
		baseSelect.createEl('option', { value: '', text: 'None (Properties only)' });
		for (const bf of baseFiles) {
			const opt = baseSelect.createEl('option', { value: bf.path, text: bf.path });
			if (bf.path === this.selectedBasePath) opt.selected = true;
		}
		baseSelect.addEventListener('change', () => {
			this.selectedBasePath = baseSelect.value;
		});

		// Rules table
		const rulesHeader = contentEl.createDiv({ cls: 'bny-rules-header' });
		rulesHeader.createEl('h4', { text: 'Dot-path mapping rules' });
		const discoverBtn = rulesHeader.createEl('button', {
			cls: 'bny-btn-secondary',
			text: 'Discover paths from scope',
			attr: { type: 'button' },
		});
		discoverBtn.disabled = this.applying;
		discoverBtn.addEventListener('click', () => {
			if (this.applying) return;
			this.applying = true;
			this.render();
			void this.collectSnapshots(this.collectTargetFiles())
				.then(({ snapshots }) => {
					if (!this.contentEl.isConnected) return;
					const sep = profile.separator || this.plugin.settings.defaultSeparator;
					const existingIds = new Set(profile.rules.map((r) => r.id));
					const discovered = discoverProjectionRules(snapshots, sep, profile.prefix, existingIds);
					if (discovered.length === 0) {
						new Notice('No nested YAML paths found in the selected scope.');
						return;
					}
					const existingSources = new Set(profile.rules.map((r) => r.sourcePath));
					const added = discovered.filter((r) => !existingSources.has(r.sourcePath));
					if (added.length === 0) {
						new Notice('All discovered nested paths are already in this profile.');
						return;
					}
					profile.rules = [...profile.rules, ...added];
					this.lastPlan = null;
					void this.plugin.saveSettings().then(() => {
						new Notice(`Added ${added.length} discovered ${added.length === 1 ? 'path' : 'paths'} to profile.`);
					});
				})
				.catch((err) => {
					const msg = err instanceof Error ? err.message : 'Failed to discover paths.';
					new Notice(msg);
				})
				.finally(() => {
					this.applying = false;
					if (this.contentEl.isConnected) this.render();
				});
		});

		const rulesList = contentEl.createDiv({ cls: 'bny-rules-list' });
		profile.rules.forEach((rule, idx) => {
			const rRow = rulesList.createDiv({ cls: 'bny-rule-row' });
			const enabledCb = rRow.createEl('input', { attr: { type: 'checkbox', 'aria-label': `Enable rule ${idx + 1}` } });
			enabledCb.checked = rule.enabled;
			enabledCb.addEventListener('change', () => {
				rule.enabled = enabledCb.checked;
				this.clearStalePreview();
				void this.plugin.saveSettings();
			});

			let autoTarget =
				rule.targetProperty === '' ||
				rule.targetProperty === suggestTargetProperty(rule.sourcePath, profile.separator, profile.prefix);

			const srcInput = rRow.createEl('input', {
				cls: 'bny-rule-input',
				attr: { type: 'text', value: rule.sourcePath, placeholder: 'author.name', 'aria-label': 'Source dot path' },
			});
			rRow.createSpan({ cls: 'bny-arrow', text: '->' });

			const tgtInput = rRow.createEl('input', {
				cls: 'bny-rule-input',
				attr: { type: 'text', value: rule.targetProperty, placeholder: 'author_name', 'aria-label': 'Target property' },
			});
			targetInputs.set(rule.id, tgtInput);

			srcInput.addEventListener('input', () => {
				rule.sourcePath = srcInput.value.trim();
				if (autoTarget) {
					const suggested = suggestTargetProperty(rule.sourcePath, profile.separator, profile.prefix);
					rule.targetProperty = suggested;
					tgtInput.value = suggested;
				}
				this.clearStalePreview();
				void this.plugin.saveSettings();
			});

			tgtInput.addEventListener('input', () => {
				autoTarget = false;
				rule.targetProperty = tgtInput.value.trim();
				this.clearStalePreview();
				void this.plugin.saveSettings();
			});

			const removeBtn = rRow.createEl('button', {
				cls: 'bny-row-action bny-delete-btn',
				text: 'Remove',
				attr: { type: 'button' },
			});
			removeBtn.addEventListener('click', () => {
				profile.rules.splice(idx, 1);
				this.lastPlan = null;
				void this.plugin.saveSettings().then(() => this.render());
			});
		});

		const addRuleBtn = contentEl.createEl('button', {
			cls: 'bny-btn-secondary',
			text: 'Add mapping rule',
			attr: { type: 'button' },
		});
		addRuleBtn.addEventListener('click', () => {
			const nextRule: ProjectionRule = {
				id: `rule-${Date.now()}`,
				sourcePath: '',
				targetProperty: '',
				enabled: true,
			};
			profile.rules.push(nextRule);
			this.lastPlan = null;
			void this.plugin.saveSettings().then(() => this.render());
		});

		// Action buttons
		const actions = contentEl.createDiv({ cls: 'bny-modal-actions' });
		const previewBtn = actions.createEl('button', {
			cls: 'bny-btn-secondary',
			text: 'Dry-run diff preview',
			attr: { type: 'button' },
		});
		previewBtn.disabled = this.applying;
		previewBtn.addEventListener('click', () => {
			if (this.applying) return;
			if (!this.plugin.requireProVaultBatch()) return;
			this.applying = true;
			this.render();
			void this.collectSnapshots(this.collectTargetFiles())
				.then(({ snapshots, parseErrors }) => {
					if (!this.contentEl.isConnected) return;
					this.lastPlan = this.buildPlanWithParseErrors(snapshots, parseErrors, profile);
				})
				.catch((err) => {
					const msg = err instanceof Error ? err.message : 'Preview failed.';
					new Notice(msg);
				})
				.finally(() => {
					this.applying = false;
					if (this.contentEl.isConnected) this.render();
				});
		});

		const applyBtn = actions.createEl('button', {
			cls: 'mod-cta',
			text: this.applying
				? 'Working...'
				: this.targetScope !== 'active' && !this.lastPlan
					? 'Preview before applying'
					: 'Apply projection',
			attr: { type: 'button' },
		});
		applyBtn.disabled = this.applying;
		applyBtn.addEventListener('click', () => {
			if (this.applying) return;
			if (!this.plugin.requireProDotPathProjection()) return;
			if (this.selectedBasePath && !this.plugin.requireProBaseColumns()) return;
			if (this.targetScope !== 'active' && !this.lastPlan) {
				if (!this.plugin.requireProVaultBatch()) return;
				this.applying = true;
				this.render();
				void this.collectSnapshots(this.collectTargetFiles())
					.then(({ snapshots, parseErrors }) => {
						if (!this.contentEl.isConnected) return;
						this.lastPlan = this.buildPlanWithParseErrors(snapshots, parseErrors, profile);
						new Notice('Review the dry-run preview and conflicts, then select Apply projection to write.');
					})
					.catch((err) => {
						const msg = err instanceof Error ? err.message : 'Preview failed.';
						new Notice(msg);
					})
					.finally(() => {
						this.applying = false;
						if (this.contentEl.isConnected) this.render();
					});
				return;
			}
			const expectedFingerprint = this.lastPlan ? planFingerprint(this.lastPlan) : null;
			this.applying = true;
			this.render();
			void this.collectSnapshots(this.collectTargetFiles())
				.then(async ({ snapshots, parseErrors }) => {
					const plan = this.buildPlanWithParseErrors(snapshots, parseErrors, profile);
					if (
						this.targetScope !== 'active' &&
						expectedFingerprint !== null &&
						planFingerprint(plan) !== expectedFingerprint
					) {
						this.lastPlan = plan;
						new Notice('Vault notes changed since preview. Review the updated preview and select Apply again.');
						return false;
					}
					this.lastPlan = plan;
					if (plan.changedCount === 0 && !this.selectedBasePath) {
						new Notice('No notes require changes.');
						return false;
					}
					await this.plugin.applyPlannedBatch(plan, 'Flatten projection', this.selectedBasePath, profile.rules);
					return true;
				})
				.then((applied) => {
					if (applied) this.close();
				})
				.catch((err) => {
					const msg = err instanceof Error ? err.message : 'Projection batch failed.';
					new Notice(msg);
				})
				.finally(() => {
					this.applying = false;
					if (this.contentEl.isConnected) this.render();
				});
		});

		// Dry-run diff preview table
		if (this.lastPlan) {
			this.renderPlanPreview(contentEl, this.lastPlan, 'Dry-run preview', 'No property updates needed.', profile);
		}
	}

	private renderPlanPreview(
		container: HTMLElement,
		plan: NestedOperationPlan,
		heading: string,
		emptyMsg: string,
		profile: ProjectionProfile,
	): void {
		const previewBox = container.createDiv({ cls: 'bny-diff-preview' });
		previewBox.createEl('h4', {
			text: `${heading}: ${plan.changedCount} changed, ${plan.skippedCount} unchanged`,
		});
		if (this.selectedBasePath) {
			const cols = profile.rules
				.filter((r) => r.enabled && r.targetProperty.trim().length > 0)
				.map((r) => `note.${r.targetProperty.trim()}`);
			previewBox.createEl('p', {
				cls: 'bny-subtitle',
				text: `Base file "${this.selectedBasePath}": will ensure columns ${cols.join(', ') || '(none)'}.`,
			});
		}
		if (plan.conflicts.length > 0) {
			const conflictList = previewBox.createDiv({ cls: 'bny-conflict-list' });
			for (const conflict of plan.conflicts) {
				conflictList.createEl('p', { cls: 'bny-conflict-item', text: conflict });
			}
		}
		const changedRows = plan.rows.filter((r) => r.changed);
		if (changedRows.length === 0) {
			previewBox.createEl('p', { cls: 'bny-empty-state', text: emptyMsg });
		} else {
			const list = previewBox.createEl('ul', { cls: 'bny-diff-list' });
			for (const row of changedRows.slice(0, PREVIEW_CAP)) {
				const li = list.createEl('li');
				li.createEl('strong', { text: row.path });
				li.createSpan({ text: ` — ${formatDiffLines(row).join(' | ')}` });
			}
			if (changedRows.length > PREVIEW_CAP) {
				previewBox.createEl('p', {
					cls: 'bny-subtitle',
					text: `...and ${changedRows.length - PREVIEW_CAP} more notes`,
				});
			}
		}
	}
}

/** Pro modal: reverse-sync flat top-level Properties back into nested YAML with dry-run diff preview. */
export class ReverseSyncModal extends Modal {
	private readonly plugin: BasesNestedYamlPlugin;
	private readonly activeFile: TFile | null;
	private selectedProfileId: string;
	private targetScope: 'active' | 'vault';
	private overwriteNested = true;
	private lastPlan: NestedOperationPlan | null = null;
	private applying = false;

	constructor(app: App, plugin: BasesNestedYamlPlugin, activeFile: TFile | null) {
		super(app);
		this.plugin = plugin;
		this.activeFile = activeFile;
		this.selectedProfileId = plugin.settings.profiles[0]?.id ?? 'default';
		this.targetScope = activeFile && activeFile.extension === 'md' ? 'active' : 'vault';
	}

	onOpen(): void {
		this.modalEl.addClass('bny-reverse-modal');
		this.plugin.trackModal(this);
		this.render();
	}

	onClose(): void {
		this.plugin.untrackModal(this);
		this.contentEl.empty();
	}

	private activeProfile(): ProjectionProfile {
		return this.plugin.settings.profiles.find((p) => p.id === this.selectedProfileId) ?? this.plugin.settings.profiles[0]!;
	}

	private clearStalePreview(): void {
		this.lastPlan = null;
		this.contentEl.querySelector('.bny-diff-preview')?.remove();
		const applyBtn = this.contentEl.querySelector<HTMLButtonElement>('.bny-modal-actions button.mod-cta');
		if (applyBtn && !this.applying && this.targetScope !== 'active') {
			applyBtn.setText('Preview before syncing');
		}
	}

	private collectTargetFiles(): TFile[] {
		if (this.targetScope === 'active') {
			return this.activeFile && this.activeFile.extension === 'md' ? [this.activeFile] : [];
		}
		return this.app.vault.getMarkdownFiles();
	}

	private async collectSnapshots(): Promise<{ snapshots: NoteFrontmatterSnapshot[]; parseErrors: string[] }> {
		const snapshots: NoteFrontmatterSnapshot[] = [];
		const parseErrors: string[] = [];
		for (const f of this.collectTargetFiles()) {
			const parsed = await this.plugin.readFrontmatterLive(f);
			if (parsed.error) {
				parseErrors.push(`${f.path}: YAML parse error (${parsed.error})`);
			} else {
				snapshots.push({ path: f.path, frontmatter: parsed.data });
			}
		}
		return { snapshots, parseErrors };
	}

	private buildReversePlan(
		snapshots: readonly NoteFrontmatterSnapshot[],
		parseErrors: readonly string[],
		profile: ProjectionProfile,
	): NestedOperationPlan {
		const plan = planNestedYaml(snapshots, {
			mode: 'reverse-sync',
			isPro: true,
			rules: profile.rules,
			overwriteExisting: this.overwriteNested,
		});
		if (parseErrors.length > 0) {
			return {
				...plan,
				skippedCount: plan.skippedCount + parseErrors.length,
				conflicts: [...parseErrors, ...plan.conflicts],
			};
		}
		return plan;
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		const profile = this.activeProfile();

		contentEl.createEl('h2', { text: 'Reverse-sync flat Properties to nested YAML' });
		contentEl.createEl('p', {
			cls: 'bny-subtitle',
			text: 'Reads flat top-level Properties from your notes and writes them back into nested YAML paths.',
		});

		const row = contentEl.createDiv({ cls: 'bny-form-row' });
		row.createSpan({ cls: 'bny-label', text: 'Profile' });
		const profileSelect = row.createEl('select', { attr: { 'aria-label': 'Reverse-sync profile' } });
		for (const p of this.plugin.settings.profiles) {
			const opt = profileSelect.createEl('option', { value: p.id, text: p.name });
			if (p.id === profile.id) opt.selected = true;
		}
		profileSelect.addEventListener('change', () => {
			this.selectedProfileId = profileSelect.value;
			this.lastPlan = null;
			this.render();
		});

		const scopeSelect = row.createEl('select', { attr: { 'aria-label': 'Reverse-sync scope' } });
		const scopes: Array<['active' | 'vault', string]> = [
			['active', 'Active note'],
			['vault', 'Entire vault'],
		];
		for (const [val, label] of scopes) {
			const opt = scopeSelect.createEl('option', { value: val, text: label });
			if (val === this.targetScope) opt.selected = true;
		}
		scopeSelect.addEventListener('change', () => {
			this.targetScope = scopeSelect.value === 'vault' ? 'vault' : 'active';
			this.lastPlan = null;
			this.render();
		});

		const overwriteLabel = row.createEl('label', { cls: 'bny-checkbox-label' });
		const overwriteCb = overwriteLabel.createEl('input', { attr: { type: 'checkbox' } });
		overwriteCb.checked = this.overwriteNested;
		overwriteCb.addEventListener('change', () => {
			this.overwriteNested = overwriteCb.checked;
			this.clearStalePreview();
		});
		overwriteLabel.createSpan({ text: 'Overwrite existing nested values' });

		const activeRules = profile.rules.filter((r) => r.enabled && r.sourcePath && r.targetProperty);
		const rulesSummary = contentEl.createEl('p', {
			cls: 'bny-subtitle',
			text:
				activeRules.length > 0
					? `Active mappings: ${activeRules.map((r) => `${r.targetProperty} -> ${r.sourcePath}`).join(', ')}`
					: 'No active mapping rules in this profile.',
		});
		rulesSummary.setAttr('data-role', 'reverse-rules-summary');

		const actions = contentEl.createDiv({ cls: 'bny-modal-actions' });
		const previewBtn = actions.createEl('button', {
			cls: 'bny-btn-secondary',
			text: 'Preview reverse-sync diff',
			attr: { type: 'button' },
		});
		previewBtn.disabled = this.applying;
		previewBtn.addEventListener('click', () => {
			if (this.applying) return;
			if (!this.plugin.requireProReverseSync()) return;
			this.applying = true;
			this.render();
			void this.collectSnapshots()
				.then(({ snapshots, parseErrors }) => {
					if (!this.contentEl.isConnected) return;
					this.lastPlan = this.buildReversePlan(snapshots, parseErrors, profile);
				})
				.catch((err) => {
					const msg = err instanceof Error ? err.message : 'Preview failed.';
					new Notice(msg);
				})
				.finally(() => {
					this.applying = false;
					if (this.contentEl.isConnected) this.render();
				});
		});

		const applyBtn = actions.createEl('button', {
			cls: 'mod-cta',
			text: this.applying
				? 'Working...'
				: this.targetScope !== 'active' && !this.lastPlan
					? 'Preview before syncing'
					: 'Apply reverse-sync',
			attr: { type: 'button' },
		});
		applyBtn.disabled = this.applying;
		applyBtn.addEventListener('click', () => {
			if (this.applying) return;
			if (!this.plugin.requireProReverseSync()) return;
			if (this.targetScope !== 'active' && !this.lastPlan) {
				this.applying = true;
				this.render();
				void this.collectSnapshots()
					.then(({ snapshots, parseErrors }) => {
						if (!this.contentEl.isConnected) return;
						this.lastPlan = this.buildReversePlan(snapshots, parseErrors, profile);
						new Notice('Review the reverse-sync preview and conflicts, then select Apply reverse-sync to write.');
					})
					.catch((err) => {
						const msg = err instanceof Error ? err.message : 'Preview failed.';
						new Notice(msg);
					})
					.finally(() => {
						this.applying = false;
						if (this.contentEl.isConnected) this.render();
					});
				return;
			}
			const expectedFingerprint = this.lastPlan ? planFingerprint(this.lastPlan) : null;
			this.applying = true;
			this.render();
			void this.collectSnapshots()
				.then(async ({ snapshots, parseErrors }) => {
					const plan = this.buildReversePlan(snapshots, parseErrors, profile);
					if (
						this.targetScope !== 'active' &&
						expectedFingerprint !== null &&
						planFingerprint(plan) !== expectedFingerprint
					) {
						this.lastPlan = plan;
						new Notice('Vault notes changed since preview. Review the updated preview and select Apply again.');
						return false;
					}
					this.lastPlan = plan;
					if (plan.changedCount === 0) {
						new Notice('No nested paths need reverse-sync updates.');
						return false;
					}
					await this.plugin.applyPlannedBatch(plan, 'Reverse-sync to nested YAML', '', profile.rules);
					return true;
				})
				.then((applied) => {
					if (applied) this.close();
				})
				.catch((err) => {
					const msg = err instanceof Error ? err.message : 'Reverse-sync batch failed.';
					new Notice(msg);
				})
				.finally(() => {
					this.applying = false;
					if (this.contentEl.isConnected) this.render();
				});
		});

		if (this.lastPlan) {
			const previewBox = contentEl.createDiv({ cls: 'bny-diff-preview' });
			previewBox.createEl('h4', {
				text: `Reverse-sync preview: ${this.lastPlan.changedCount} changed, ${this.lastPlan.skippedCount} unchanged`,
			});
			if (this.lastPlan.conflicts.length > 0) {
				const conflictList = previewBox.createDiv({ cls: 'bny-conflict-list' });
				for (const conflict of this.lastPlan.conflicts) {
					conflictList.createEl('p', { cls: 'bny-conflict-item', text: conflict });
				}
			}
			const changedRows = this.lastPlan.rows.filter((x) => x.changed);
			if (changedRows.length === 0) {
				previewBox.createEl('p', { cls: 'bny-empty-state', text: 'No nested paths need reverse-sync updates.' });
			} else {
				const list = previewBox.createEl('ul', { cls: 'bny-diff-list' });
				for (const r of changedRows.slice(0, PREVIEW_CAP)) {
					const li = list.createEl('li');
					li.createEl('strong', { text: r.path });
					li.createSpan({ text: ` — ${formatDiffLines(r).join(' | ')}` });
				}
				if (changedRows.length > PREVIEW_CAP) {
					previewBox.createEl('p', {
						cls: 'bny-subtitle',
						text: `...and ${changedRows.length - PREVIEW_CAP} more notes`,
					});
				}
			}
		}
	}
}
