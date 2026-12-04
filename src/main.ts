import { Modal, Notice, Plugin, TFile, parseYaml } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { WHAT_PRO_TITLE, createGitHubSponsors } from './license/github-obsidian';
import { setupHello } from './hello/index';
import {
	cloneYamlValue,
	deleteValueAtPath,
	deleteValueAtSegments,
	findPathBlocker,
	findSegmentsBlocker,
	isValidFlatPropertyKey,
	parseDotPath,
	parseFrontmatterFromMarkdown,
	projectColumnsIntoBaseYaml,
	pushUndoRecord,
	setValueAtPath,
	setValueAtSegments,
	updateFrontmatterContent,
	validateSegments,
	yamlValuesEqual,
	type NestedOperationPlan,
	type ProjectionRule,
	type UndoBatchEntry,
	type UndoBatchRecord,
} from './engine';
import { NestedInspectorModal, ProjectionModal, ReverseSyncModal } from './modals';
import { SPONSORS, bindPro, bindWhatPro, isPro, proNotice, resetPro } from './pro';
import {
	BasesNestedYamlSettingTab,
	DEFAULT_SETTINGS,
	normalizeSettings,
	type BasesNestedYamlSettings,
} from './settings';
import { INSPECTOR_VIEW_TYPE, NestedYamlInspectorView, type ParsedFrontmatterState } from './view';
import { openWhatPro } from './what-pro';
import WHATS_NEW from './whats-new.json';

/** How often to ask the license state whether a check is due. Sends a request only when signed in and due (7 days). */
const PRO_TICK_MS = 6 * 60 * 60 * 1000;

export default class BasesNestedYamlPlugin extends Plugin {
	settings: BasesNestedYamlSettings = normalizeSettings(DEFAULT_SETTINGS);
	/** GitHub Sponsors Pro state. Created in onload; null before that. */
	pro: SponsorsManager | null = null;
	private settingTab: BasesNestedYamlSettingTab | null = null;
	readonly openModals = new Set<Modal>();
	undoStack: UndoBatchRecord[] = [];
	private disposed = false;
	private lastActiveFilePath: string | null = null;

	trackModal(modal: Modal): void {
		this.openModals.add(modal);
	}

	untrackModal(modal: Modal): void {
		this.openModals.delete(modal);
	}

	async onload(): Promise<void> {
		this.disposed = false;
		// First: "What's new" reads its state before settings load.
		setupHello(this, WHATS_NEW);
		await this.loadSettings();

		// No request here: a request needs a GitHub sign in first (Settings, Pro, Sign in with GitHub).
		const pro = createGitHubSponsors(this.app, this.manifest.id, SPONSORS, this);
		pro.init();
		this.pro = pro;
		bindPro(pro);
		bindWhatPro(() => this.openWhatPro());
		this.register(
			pro.onChange(() => {
				this.settingTab?.update();
				this.refreshViews();
			}),
		);

		this.settingTab = new BasesNestedYamlSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.registerView(INSPECTOR_VIEW_TYPE, (leaf) => new NestedYamlInspectorView(leaf, this));

		this.addRibbonIcon('braces', 'Open nested YAML inspector', () => {
			void this.activateInspectorView();
		});

		this.addCommand({
			id: 'open-nested-inspector',
			name: 'Open nested YAML inspector',
			callback: () => {
				void this.activateInspectorView();
			},
		});

		this.addCommand({
			id: 'open-nested-inspector-modal',
			name: 'Inspect nested YAML in modal',
			callback: () => {
				const modal = new NestedInspectorModal(this.app, this, this.app.workspace.getActiveFile());
				modal.open();
			},
		});

		this.addCommand({
			id: 'project-nested-yaml',
			name: 'Project nested YAML to Properties and Bases',
			callback: () => {
				this.openProjectionWorkflow(this.app.workspace.getActiveFile());
			},
		});

		this.addCommand({
			id: 'reverse-sync-nested-yaml',
			name: 'Reverse-sync flat Properties to nested YAML',
			callback: () => {
				if (!this.requireProReverseSync()) return;
				const modal = new ReverseSyncModal(this.app, this, this.app.workspace.getActiveFile());
				modal.open();
			},
		});

		this.addCommand({
			id: 'undo-last-projection',
			name: 'Undo last projection batch',
			callback: () => {
				if (!this.requireProReverseSync()) return;
				void this.undoLastBatch();
			},
		});

		this.addCommand({
			id: 'what-pro-adds',
			name: WHAT_PRO_TITLE,
			callback: () => this.openWhatPro(),
		});

		this.registerEvent(
			this.app.workspace.on('active-leaf-change', () => {
				const active = this.app.workspace.getActiveFile();
				const nextPath = active && active.extension === 'md' ? active.path : null;
				if (nextPath === this.lastActiveFilePath) return;
				this.lastActiveFilePath = nextPath;
				this.refreshViews();
			}),
		);

		this.registerEvent(
			this.app.metadataCache.on('changed', (file) => {
				this.refreshViews(file.path);
			}),
		);

		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (this.lastActiveFilePath === oldPath) {
					this.lastActiveFilePath = file.path;
				}
				this.refreshViews(oldPath);
				this.refreshViews(file.path);
			}),
		);

		this.registerEvent(
			this.app.vault.on('delete', (file) => {
				if (this.lastActiveFilePath === file.path) {
					this.lastActiveFilePath = null;
				}
				this.refreshViews(file.path);
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			if (this.disposed) return;
			void pro.refresh();
			this.registerInterval(
				window.setInterval(() => {
					void pro.refresh();
				}, PRO_TICK_MS),
			);
		});
	}

	onunload(): void {
		this.disposed = true;
		for (const modal of [...this.openModals]) {
			modal.close();
		}
		this.openModals.clear();
		this.undoStack = [];
		this.pro = null;
		resetPro();
	}

	openWhatPro(): void {
		openWhatPro(this.app, this.pro, this.manifest.id, this.manifest.name);
	}

	requireProDotPathProjection(): boolean {
		if (isPro()) return true;
		proNotice('Dot-path projection');
		return false;
	}

	requireProBaseColumns(): boolean {
		if (isPro()) return true;
		proNotice('Base column projection');
		return false;
	}

	requireProVaultBatch(): boolean {
		if (isPro()) return true;
		proNotice('Vault-wide batch projection');
		return false;
	}

	requireProSavedProfiles(): boolean {
		if (isPro()) return true;
		proNotice('Saved projection profiles');
		return false;
	}

	requireProReverseSync(): boolean {
		if (isPro()) return true;
		proNotice('Reverse-sync and undo stack');
		return false;
	}

	openProjectionWorkflow(file: TFile | null): void {
		if (!this.requireProDotPathProjection()) return;
		const modal = new ProjectionModal(this.app, this, file);
		modal.open();
	}

	async activateInspectorView(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(INSPECTOR_VIEW_TYPE)[0];
		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (!rightLeaf) return;
			leaf = rightLeaf;
			await leaf.setViewState({ type: INSPECTOR_VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
		this.refreshViews();
	}

	refreshViews(changedFilePath?: string): void {
		if (this.disposed) return;
		for (const leaf of this.app.workspace.getLeavesOfType(INSPECTOR_VIEW_TYPE)) {
			if (leaf.view instanceof NestedYamlInspectorView) {
				if (!changedFilePath || leaf.view.getDisplayedPath() === changedFilePath) {
					void leaf.view.render();
				}
			}
		}
		for (const modal of this.openModals) {
			if (modal instanceof NestedInspectorModal) {
				if (!changedFilePath || modal.getFilePath() === changedFilePath) {
					void modal.render();
				}
			}
		}
	}

	/** Reads and parses live frontmatter directly from the note file so edits are reflected immediately and YAML errors surface. */
	async readFrontmatterLive(file: TFile): Promise<ParsedFrontmatterState> {
		try {
			const content = await this.app.vault.cachedRead(file);
			const parsed = parseFrontmatterFromMarkdown(content, (raw) => parseYaml(raw) as unknown);
			return { data: parsed.data, error: parsed.error };
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Unable to read note frontmatter.';
			return { data: {}, error: message };
		}
	}

	/** Safely sets a nested value by explicit key segments (preserves literal dotted keys). */
	async setNestedSegments(file: TFile, segments: readonly string[], value: unknown): Promise<boolean> {
		const valid = validateSegments(segments);
		if (!valid) {
			new Notice('Invalid or forbidden nested path.');
			return false;
		}
		const label = valid.join('.');
		const outcome: { didChange: boolean; errorMsg: string | null; blockerPath: string | null } = {
			didChange: false,
			errorMsg: null,
			blockerPath: null,
		};
		await this.app.vault.process(file, (content) => {
			outcome.didChange = false;
			outcome.errorMsg = null;
			outcome.blockerPath = null;
			const res = updateFrontmatterContent(
				content,
				(data) => {
					const blocker = findSegmentsBlocker(data, valid);
					if (blocker !== null) {
						outcome.blockerPath = blocker;
						return false;
					}
					return setValueAtSegments(data, valid, value, false);
				},
				(raw) => parseYaml(raw) as unknown,
			);
			outcome.errorMsg = res.error;
			outcome.didChange = res.changed;
			return res.content;
		});
		if (outcome.blockerPath !== null) {
			new Notice(`Cannot set ${label}: "${outcome.blockerPath}" is already a flat property.`);
			return false;
		}
		if (outcome.errorMsg !== null) {
			new Notice(outcome.errorMsg);
			return false;
		}
		if (outcome.didChange) {
			new Notice(`Updated ${label}.`);
			this.refreshViews(file.path);
		}
		return outcome.didChange;
	}

	/** Safely deletes a nested value by explicit key segments (preserves literal dotted keys). */
	async deleteNestedSegments(file: TFile, segments: readonly string[]): Promise<boolean> {
		const valid = validateSegments(segments);
		if (!valid) {
			new Notice('Invalid or forbidden nested path.');
			return false;
		}
		const label = valid.join('.');
		const outcome: { didChange: boolean; errorMsg: string | null } = { didChange: false, errorMsg: null };
		const prune = this.settings.pruneEmptyParents;
		await this.app.vault.process(file, (content) => {
			outcome.didChange = false;
			outcome.errorMsg = null;
			const res = updateFrontmatterContent(
				content,
				(data) => deleteValueAtSegments(data, valid, prune),
				(raw) => parseYaml(raw) as unknown,
			);
			outcome.errorMsg = res.error;
			outcome.didChange = res.changed;
			return res.content;
		});
		if (outcome.errorMsg !== null) {
			new Notice(outcome.errorMsg);
			return false;
		}
		if (outcome.didChange) {
			new Notice(`Deleted ${label}.`);
			this.refreshViews(file.path);
		}
		return outcome.didChange;
	}

	/** Safely sets a nested YAML path on a note via vault.process without corrupting Obsidian Properties. */
	async setNestedPath(file: TFile, dotPath: string, value: unknown): Promise<boolean> {
		if (parseDotPath(dotPath) === null) {
			new Notice('Invalid or forbidden nested path.');
			return false;
		}
		const outcome: { didChange: boolean; errorMsg: string | null; blockerPath: string | null } = {
			didChange: false,
			errorMsg: null,
			blockerPath: null,
		};
		await this.app.vault.process(file, (content) => {
			outcome.didChange = false;
			outcome.errorMsg = null;
			outcome.blockerPath = null;
			const res = updateFrontmatterContent(
				content,
				(data) => {
					const blocker = findPathBlocker(data, dotPath);
					if (blocker !== null) {
						outcome.blockerPath = blocker;
						return false;
					}
					return setValueAtPath(data, dotPath, value, false);
				},
				(raw) => parseYaml(raw) as unknown,
			);
			outcome.errorMsg = res.error;
			outcome.didChange = res.changed;
			return res.content;
		});
		if (outcome.blockerPath !== null) {
			new Notice(`Cannot set ${dotPath}: "${outcome.blockerPath}" is already a flat property.`);
			return false;
		}
		if (outcome.errorMsg !== null) {
			new Notice(outcome.errorMsg);
			return false;
		}
		if (outcome.didChange) {
			new Notice(`Updated ${dotPath}.`);
			this.refreshViews(file.path);
		}
		return outcome.didChange;
	}

	/** Safely deletes a nested YAML path on a note via vault.process, optionally pruning empty parents. */
	async deleteNestedPath(file: TFile, dotPath: string): Promise<boolean> {
		if (parseDotPath(dotPath) === null) {
			new Notice('Invalid or forbidden nested path.');
			return false;
		}
		let didChange = false;
		let errorMsg: string | null = null;
		const prune = this.settings.pruneEmptyParents;
		await this.app.vault.process(file, (content) => {
			const res = updateFrontmatterContent(
				content,
				(data) => deleteValueAtPath(data, dotPath, prune),
				(raw) => parseYaml(raw) as unknown,
			);
			errorMsg = res.error;
			didChange = res.changed;
			return res.content;
		});
		if (errorMsg) {
			new Notice(errorMsg);
			return false;
		}
		if (didChange) {
			new Notice(`Deleted ${dotPath}.`);
			this.refreshViews(file.path);
		}
		return didChange;
	}

	/** Applies a planned Pro batch via vault.process, optionally updates a .base file, and pushes an undo record. */
	async applyPlannedBatch(
		plan: NestedOperationPlan,
		label: string,
		basePath: string,
		rules: readonly ProjectionRule[],
	): Promise<void> {
		const undoEntries: UndoBatchEntry[] = [];
		let updatedNotes = 0;
		let addedBaseCols = 0;
		const errors: string[] = [];
		const isFlatten = plan.mode === 'flatten';

		try {
			for (const row of plan.rows) {
				if (!row.changed) continue;
				const file = this.app.vault.getFileByPath(row.path);
				if (!file) continue;

				let previousContent: string | null = null;
				let writtenContent: string | null = null;
				let rowError: string | null = null;
				const allowReplaceAncestor = row.diffs.some((d) => d.after === '(replaced with nested object)');
				try {
					await this.app.vault.process(file, (content) => {
						previousContent = null;
						writtenContent = null;
						rowError = null;
						const res = updateFrontmatterContent(
							content,
							(data) => {
								let changed = false;
								for (const diff of row.diffs) {
									if (diff.after === '(replaced with nested object)') continue;
									if (isFlatten) {
										if (diff.after === undefined) {
											if (Object.prototype.hasOwnProperty.call(data, diff.path)) {
												delete data[diff.path];
												changed = true;
											}
										} else if (
											!Object.prototype.hasOwnProperty.call(data, diff.path) ||
											!yamlValuesEqual(data[diff.path], diff.after)
										) {
											data[diff.path] = cloneYamlValue(diff.after);
											changed = true;
										}
									} else if (diff.after === undefined) {
										if (deleteValueAtPath(data, diff.path, this.settings.pruneEmptyParents)) changed = true;
									} else if (setValueAtPath(data, diff.path, diff.after, allowReplaceAncestor)) {
										changed = true;
									}
								}
								return changed;
							},
							(raw) => parseYaml(raw) as unknown,
						);
						rowError = res.error;
						if (res.changed) {
							previousContent = content;
							writtenContent = res.content;
						}
						return res.content;
					});
				} catch (err) {
					rowError = err instanceof Error ? err.message : 'Failed to update note.';
				}

				if (rowError) {
					errors.push(`${file.path}: ${rowError}`);
				}
				if (previousContent !== null && writtenContent !== null) {
					undoEntries.push({ path: file.path, previousContent, writtenContent });
					updatedNotes++;
				}
			}

			if (basePath) {
				const baseFile = this.app.vault.getFileByPath(basePath);
				if (baseFile) {
					const validRules = rules.filter(
						(r) => r.enabled && parseDotPath(r.sourcePath) !== null && isValidFlatPropertyKey(r.targetProperty),
					);
					const targetSources = new Map<string, Set<string>>();
					for (const r of validRules) {
						const set = targetSources.get(r.targetProperty) ?? new Set<string>();
						set.add(r.sourcePath);
						targetSources.set(r.targetProperty, set);
					}
					const targetProps = validRules
						.filter((r) => (targetSources.get(r.targetProperty)?.size ?? 0) === 1)
						.map((r) => r.targetProperty);

					let prevBase: string | null = null;
					let writtenBase: string | null = null;
					let baseError: string | null = null;
					try {
						await this.app.vault.process(baseFile, (content) => {
							prevBase = null;
							writtenBase = null;
							baseError = null;
							addedBaseCols = 0;
							const res = projectColumnsIntoBaseYaml(content, targetProps, (raw) => parseYaml(raw) as unknown);
							baseError = res.error;
							if (res.changed) {
								prevBase = content;
								writtenBase = res.content;
								addedBaseCols = res.addedColumns.length;
							}
							return res.content;
						});
					} catch (err) {
						baseError = err instanceof Error ? err.message : 'Failed to update .base file.';
					}
					if (baseError) {
						errors.push(`${baseFile.path}: ${baseError}`);
					}
					if (prevBase !== null && writtenBase !== null) {
						undoEntries.push({ path: baseFile.path, previousContent: prevBase, writtenContent: writtenBase });
					}
				}
			}

			const baseMsg = addedBaseCols > 0 ? ` and added ${addedBaseCols} Base columns` : '';
			const errMsg = errors.length > 0 ? ` (${errors.length} failed)` : '';
			new Notice(`${label}: updated ${updatedNotes} notes${baseMsg}${errMsg}.`);
		} finally {
			if (undoEntries.length > 0) {
				const detail =
					updatedNotes > 0 && addedBaseCols > 0
						? `${updatedNotes} notes, +${addedBaseCols} Base cols`
						: updatedNotes > 0
							? `${updatedNotes} notes`
							: `+${addedBaseCols} Base cols`;
				this.undoStack = pushUndoRecord(
					this.undoStack,
					{
						id: `batch-${Date.now()}`,
						label: `${label} (${detail})`,
						timestamp: Date.now(),
						entries: undoEntries,
					},
					this.settings.undoStackSize,
				);
			}
			this.refreshViews();
		}
	}

	/**
	 * Reverts the most recent batch from the Pro undo stack using vault.process.
	 * Skips files edited after the batch so user edits are never overwritten, and keeps failed entries for retry.
	 */
	async undoLastBatch(): Promise<void> {
		const record = this.undoStack[this.undoStack.length - 1];
		if (!record) {
			new Notice('No projection batch to undo.');
			return;
		}
		let restored = 0;
		let skippedModified = 0;
		let skippedMissing = 0;
		const failedEntries: UndoBatchEntry[] = [];

		for (const entry of record.entries) {
			const file = this.app.vault.getFileByPath(entry.path);
			if (!file) {
				skippedMissing++;
				continue;
			}
			let didRestore = false;
			let wasModifiedAfter = false;
			try {
				await this.app.vault.process(file, (current) => {
					didRestore = false;
					wasModifiedAfter = false;
					if (current !== entry.writtenContent) {
						wasModifiedAfter = true;
						return current;
					}
					didRestore = true;
					return entry.previousContent;
				});
				if (didRestore) restored++;
				else if (wasModifiedAfter) skippedModified++;
			} catch {
				failedEntries.push(entry);
			}
		}

		if (failedEntries.length > 0) {
			this.undoStack[this.undoStack.length - 1] = { ...record, entries: failedEntries };
		} else {
			this.undoStack.pop();
		}

		const parts: string[] = [`${restored} restored`];
		if (skippedModified > 0) parts.push(`${skippedModified} skipped (edited after batch)`);
		if (skippedMissing > 0) parts.push(`${skippedMissing} missing`);
		if (failedEntries.length > 0) parts.push(`${failedEntries.length} failed (kept for retry)`);
		new Notice(`Reverted "${record.label}": ${parts.join(', ')}.`);
		this.refreshViews();
	}

	async loadSettings(): Promise<void> {
		const raw = (await this.loadData()) as Partial<BasesNestedYamlSettings> | null;
		this.settings = normalizeSettings(raw);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}

export const NOTEMODS_TIER2_META = { cutoff: '2026-12-04T00:00:00Z', oneTimeTier: 690565, monthlyTier: 690564, oneTimeUsd: 29, monthlyUsd: 9 };
