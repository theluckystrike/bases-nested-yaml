import { ItemView, Notice, TFile, WorkspaceLeaf } from 'obsidian';
import {
	buildNestedTree,
	formatDisplayValue,
	hasCommaInArrayItems,
	isScalarArray,
	listNestedLeafPaths,
	parseListEdit,
	parseTypedInput,
	yamlValuesEqual,
	type NestedTreeNode,
} from './engine';
import { isPro, renderProUpgradeCard } from './pro';
import type BasesNestedYamlPlugin from './main';

export const INSPECTOR_VIEW_TYPE = 'bases-nested-yaml-inspector';

export interface ParsedFrontmatterState {
	data: Record<string, unknown>;
	error: string | null;
}

/** Renders the interactive nested YAML tree editor inside either the side panel or the modal. */
export function renderNestedTreeWorkbench(
	container: HTMLElement,
	plugin: BasesNestedYamlPlugin,
	file: TFile | null,
	parsed: ParsedFrontmatterState,
	surface: 'tree-view' | 'modal',
	collapsedPaths: Set<string>,
	onRedraw: () => void,
): void {
	container.empty();
	container.addClass('bny-workbench');

	const header = container.createDiv({ cls: 'bny-header' });
	const titleWrap = header.createDiv({ cls: 'bny-title-wrap' });
	titleWrap.createEl('h3', {
		cls: 'bny-title',
		text: file ? file.basename : 'No active note',
	});
	if (file) {
		titleWrap.createSpan({ cls: 'bny-subtitle', text: file.path });
	}

	const toolbar = header.createDiv({ cls: 'bny-toolbar' });
	const projectBtn = toolbar.createEl('button', {
		cls: 'bny-btn-secondary',
		text: 'Project to Bases',
		attr: { type: 'button' },
	});
	projectBtn.addEventListener('click', () => {
		plugin.openProjectionWorkflow(file);
	});

	if (!file || file.extension !== 'md') {
		container.createEl('p', {
			cls: 'bny-empty-state',
			text: 'Open a Markdown note to inspect and edit its nested YAML frontmatter.',
		});
		renderProUpgradeCard(
			container,
			surface,
			'Project nested YAML into Bases columns',
			'Flatten dot-paths like client.billing.rate into top-level Properties and .base columns across your vault with dry-run previews and undo.',
			() => plugin.openWhatPro(),
		);
		return;
	}

	if (parsed.error) {
		container.createEl('p', {
			cls: 'bny-error-banner',
			text: `YAML error: ${parsed.error}`,
		});
		return;
	}

	const nodes = buildNestedTree(parsed.data, !plugin.settings.showFlatProperties);
	const leafCount = listNestedLeafPaths(parsed.data).length;

	const metaBar = container.createDiv({ cls: 'bny-meta-bar' });
	metaBar.createSpan({
		cls: 'bny-meta-count',
		text: `${leafCount} nested ${leafCount === 1 ? 'field' : 'fields'}`,
	});

	const treeEl = container.createDiv({ cls: 'bny-tree' });
	if (nodes.length === 0) {
		treeEl.createEl('p', {
			cls: 'bny-empty-state',
			text: 'No nested YAML objects found in this note. Add a dot-path below such as author.name or client.billing.rate.',
		});
	} else {
		const renderNode = (node: NestedTreeNode, parentEl: HTMLElement): void => {
			const row = parentEl.createDiv({ cls: 'bny-tree-row' });
			row.setAttr('data-path', node.path);
			row.setCssProps({ '--bny-depth': String(node.depth) });

			if (node.kind === 'object') {
				const collapsed = collapsedPaths.has(node.path);
				const toggleBtn = row.createEl('button', {
					cls: 'bny-tree-toggle',
					text: collapsed ? '+' : '-',
					attr: { type: 'button', 'aria-label': collapsed ? 'Expand object' : 'Collapse object' },
				});
				toggleBtn.addEventListener('click', () => {
					if (collapsedPaths.has(node.path)) {
						collapsedPaths.delete(node.path);
					} else {
						collapsedPaths.add(node.path);
					}
					onRedraw();
				});
				row.createSpan({ cls: 'bny-node-key', text: node.key });
				row.createSpan({
					cls: 'bny-kind-badge bny-kind-object',
					text: `{${node.children.length}}`,
				});
				const delObjBtn = row.createEl('button', {
					cls: 'bny-row-action bny-delete-btn',
					text: 'Delete',
					attr: { type: 'button', 'aria-label': `Delete ${node.path}` },
				});
				let armed = false;
				let armTimer: number | null = null;
				delObjBtn.addEventListener('click', () => {
					if (node.children.length > 0 && !armed) {
						armed = true;
						delObjBtn.setText('Confirm delete?');
						armTimer = window.setTimeout(() => {
							armed = false;
							if (delObjBtn.isConnected) delObjBtn.setText('Delete');
						}, 4000);
						return;
					}
					if (armTimer !== null) window.clearTimeout(armTimer);
					void plugin.deleteNestedSegments(file, node.segments).then(() => onRedraw());
				});

				if (!collapsed) {
					for (const child of node.children) {
						renderNode(child, parentEl);
					}
				}
				return;
			}

			row.createSpan({ cls: 'bny-tree-spacer' });
			row.createSpan({ cls: 'bny-node-key', text: node.key });
			row.createSpan({ cls: `bny-kind-badge bny-kind-${node.kind}`, text: node.kind });

			if (node.kind === 'array' && (!isScalarArray(node.value) || hasCommaInArrayItems(node.value))) {
				const reason = !isScalarArray(node.value) ? 'complex list: edit in source' : 'list with commas: edit in source';
				row.createSpan({
					cls: 'bny-subtitle bny-complex-hint',
					text: `${formatDisplayValue(node.value)} (${reason})`,
				});
				const delBtn = row.createEl('button', {
					cls: 'bny-row-action bny-delete-btn',
					text: 'Delete',
					attr: { type: 'button', 'aria-label': `Delete ${node.path}` },
				});
				delBtn.addEventListener('click', () => {
					void plugin.deleteNestedSegments(file, node.segments).then(() => onRedraw());
				});
				return;
			}

			if (node.kind === 'boolean') {
				const cb = row.createEl('input', {
					cls: 'bny-bool-input',
					attr: { type: 'checkbox', 'aria-label': `Value for ${node.path}` },
				});
				cb.checked = node.value === true;
				cb.addEventListener('change', () => {
					void plugin.setNestedSegments(file, node.segments, cb.checked).then(() => onRedraw());
				});
			} else {
				const initialValue =
					node.kind === 'array' && Array.isArray(node.value)
						? node.value.map((v) => formatDisplayValue(v)).join(', ')
						: formatDisplayValue(node.value);
				const valueInput = row.createEl('input', {
					cls: 'bny-value-input',
					attr: {
						type: node.kind === 'number' ? 'number' : 'text',
						...(node.kind === 'number' ? { step: 'any' } : {}),
						value: initialValue,
						'aria-label': `Value for ${node.path}`,
					},
				});

				const saveBtn = row.createEl('button', {
					cls: 'bny-row-action bny-save-btn',
					text: 'Save',
					attr: { type: 'button' },
				});
				const commitEdit = (): void => {
					if (node.kind === 'array' && Array.isArray(node.value)) {
						const nextList = parseListEdit(valueInput.value, node.value);
						if (yamlValuesEqual(nextList, node.value)) return;
						void plugin.setNestedSegments(file, node.segments, nextList).then(() => onRedraw());
						return;
					}
					const targetKind: 'auto' | 'string' | 'number' =
						node.kind === 'number' ? 'number' : node.kind === 'string' ? 'string' : 'auto';
					const parsedInput = parseTypedInput(valueInput.value, targetKind);
					if (!parsedInput.ok) {
						new Notice(parsedInput.error ?? 'Invalid value.');
						return;
					}
					if (yamlValuesEqual(parsedInput.value, node.value)) return;
					void plugin.setNestedSegments(file, node.segments, parsedInput.value).then(() => onRedraw());
				};
				saveBtn.addEventListener('click', commitEdit);
				valueInput.addEventListener('keydown', (evt) => {
					if (evt.key === 'Enter') {
						evt.preventDefault();
						commitEdit();
					}
				});
			}

			const delBtn = row.createEl('button', {
				cls: 'bny-row-action bny-delete-btn',
				text: 'Delete',
				attr: { type: 'button', 'aria-label': `Delete ${node.path}` },
			});
			delBtn.addEventListener('click', () => {
				void plugin.deleteNestedSegments(file, node.segments).then(() => onRedraw());
			});
		};

		for (const root of nodes) {
			renderNode(root, treeEl);
		}
	}

	// Add nested key form (Free)
	const addSection = container.createDiv({ cls: 'bny-add-section' });
	addSection.createEl('h4', { cls: 'bny-section-heading', text: 'Add or update nested path' });
	const addRow = addSection.createDiv({ cls: 'bny-add-row' });

	const pathInput = addRow.createEl('input', {
		cls: 'bny-path-input',
		attr: {
			type: 'text',
			placeholder: 'client.billing.rate',
			'aria-label': 'Nested dot path',
		},
	});
	const typeSelect = addRow.createEl('select', {
		cls: 'bny-type-select',
		attr: { 'aria-label': 'Value type' },
	});
	const typeOptions: Array<[string, string]> = [
		['auto', 'Auto'],
		['string', 'Text'],
		['number', 'Number'],
		['boolean', 'Boolean'],
		['list', 'List'],
		['object', 'Empty object'],
		['null', 'Null'],
	];
	for (const [val, label] of typeOptions) {
		typeSelect.createEl('option', { value: val, text: label });
	}

	const newValInput = addRow.createEl('input', {
		cls: 'bny-new-value-input',
		attr: {
			type: 'text',
			placeholder: '185',
			'aria-label': 'Nested value',
		},
	});

	const submitAdd = (): void => {
		const rawPath = pathInput.value.trim();
		if (!rawPath) {
			new Notice('Enter a nested dot path such as author.name.');
			return;
		}
		const chosenType = typeSelect.value as 'auto' | 'string' | 'number' | 'boolean' | 'list' | 'null' | 'object';
		const parsedVal = parseTypedInput(newValInput.value, chosenType);
		if (!parsedVal.ok) {
			new Notice(parsedVal.error ?? 'Invalid value.');
			return;
		}
		void plugin.setNestedPath(file, rawPath, parsedVal.value).then((ok) => {
			if (ok) {
				pathInput.value = '';
				newValInput.value = '';
				onRedraw();
			}
		});
	};

	const addBtn = addRow.createEl('button', {
		cls: 'mod-cta bny-add-btn',
		text: 'Set path',
		attr: { type: 'button' },
	});
	addBtn.addEventListener('click', submitAdd);
	pathInput.addEventListener('keydown', (evt) => {
		if (evt.key === 'Enter') {
			evt.preventDefault();
			submitAdd();
		}
	});
	newValInput.addEventListener('keydown', (evt) => {
		if (evt.key === 'Enter') {
			evt.preventDefault();
			submitAdd();
		}
	});

	renderProUpgradeCard(
		container,
		surface,
		'Flatten nested YAML into Bases columns',
		'Map nested paths into top-level Properties and .base columns across your vault with dry-run previews, saved profiles, and reverse-sync.',
		() => plugin.openWhatPro(),
	);
}

export class NestedYamlInspectorView extends ItemView {
	plugin: BasesNestedYamlPlugin;
	private readonly collapsedPaths = new Set<string>();
	private displayedPath: string | null = null;
	private lastSignature: string | null = null;
	private pendingRefresh = false;
	private renderToken = 0;

	constructor(leaf: WorkspaceLeaf, plugin: BasesNestedYamlPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return INSPECTOR_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Nested YAML inspector';
	}

	getIcon(): string {
		return 'braces';
	}

	getDisplayedPath(): string | null {
		return this.displayedPath;
	}

	async onOpen(): Promise<void> {
		this.registerDomEvent(this.contentEl, 'focusout', () => {
			if (this.pendingRefresh) {
				this.pendingRefresh = false;
				void this.render(false);
			}
		});
		await this.render(true);
	}

	async onClose(): Promise<void> {
		this.renderToken++;
		this.displayedPath = null;
		this.lastSignature = null;
		this.pendingRefresh = false;
		this.contentEl.empty();
		await Promise.resolve();
	}

	async render(force = false): Promise<void> {
		const token = ++this.renderToken;
		const activeFile = this.app.workspace.getActiveFile();
		const targetFile = activeFile && activeFile.extension === 'md' ? activeFile : null;
		const nextPath = targetFile?.path ?? null;

		const parsed: ParsedFrontmatterState = targetFile
			? await this.plugin.readFrontmatterLive(targetFile)
			: { data: {}, error: null };

		if (token !== this.renderToken) return;

		const sig = JSON.stringify({
			path: nextPath,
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
		this.displayedPath = nextPath;
		this.lastSignature = sig;

		renderNestedTreeWorkbench(
			this.contentEl,
			this.plugin,
			targetFile,
			parsed,
			'tree-view',
			this.collapsedPaths,
			() => {
				void this.render(true);
			},
		);
	}
}
