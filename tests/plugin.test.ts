import { afterEach, describe, expect, it, vi } from 'vitest';
import { App, Modal } from 'obsidian-test-mocks/obsidian';
import { planNestedYaml, type ProjectionRule } from '../src/engine';
import BasesNestedYamlPlugin from '../src/main';
import { NestedInspectorModal } from '../src/modals';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/settings';
import { renderNestedTreeWorkbench } from '../src/view';
import manifest from '../manifest.json';

const plugins: BasesNestedYamlPlugin[] = [];

afterEach(() => {
	for (const p of plugins.splice(0)) p.onunload();
	document.body.empty();
	vi.restoreAllMocks();
});

describe('BasesNestedYamlPlugin lifecycle, modal, batch projection, reverse-sync and undo', () => {
	it('normalizes malformed saved settings safely and applies defaultSeparator to default profile', () => {
		const norm = normalizeSettings({
			showFlatProperties: true,
			pruneEmptyParents: false,
			defaultSeparator: '-',
			undoStackSize: 999,
			profiles: [],
		});
		expect(norm.showFlatProperties).toBe(true);
		expect(norm.pruneEmptyParents).toBe(false);
		expect(norm.defaultSeparator).toBe('-');
		expect(norm.undoStackSize).toBe(20);
		expect(norm.profiles.length).toBe(1);
		expect(norm.profiles[0]!.separator).toBe('-');
		expect(norm.profiles[0]!.rules[0]!.targetProperty).toBe('author-name');
		expect(DEFAULT_SETTINGS.defaultSeparator).toBe('_');
	});

	it('registers commands, edits via vault.process, rejects forbidden paths, renders tree collapse/expand and modal upgrade link', async () => {
		const app = App.createConfigured__({
			files: {
				'Clients/Acme.md': '---\nstatus: active\nclient:\n  billing:\n    rate: 185\n---\n\n# Acme\n',
			},
		});
		const plugin = new BasesNestedYamlPlugin(app as never, manifest as never);
		plugins.push(plugin);
		vi.spyOn(plugin, 'loadData').mockResolvedValue({});
		vi.spyOn(plugin, 'saveData').mockResolvedValue();

		const registeredIds: string[] = [];
		const addCommandSpy = vi.spyOn(plugin, 'addCommand').mockImplementation((cmd) => {
			registeredIds.push(cmd.id);
			return cmd;
		});

		const modals: Modal[] = [];
		vi.spyOn(Modal.prototype, 'constructor__').mockImplementation(function (this: Modal) {
			modals.push(this);
		});

		await plugin.onload();

		expect(registeredIds).toEqual(
			expect.arrayContaining([
				'open-nested-inspector',
				'open-nested-inspector-modal',
				'project-nested-yaml',
				'reverse-sync-nested-yaml',
				'undo-last-projection',
				'what-pro-adds',
			]),
		);

		const file = app.vault.getFileByPath('Clients/Acme.md')!;
		expect(file).toBeTruthy();

		// Rejects prototype-polluting path
		const rejected = await plugin.setNestedPath(file as never, 'client.__proto__.polluted', true);
		expect(rejected).toBe(false);

		const updated = await plugin.setNestedPath(file as never, 'client.billing.rate', 225);
		expect(updated).toBe(true);
		const afterEdit = await app.vault.read(file);
		expect(afterEdit).toContain('rate: 225');
		expect(afterEdit).toContain('# Acme');

		// Live read reflects new value immediately
		const live = await plugin.readFrontmatterLive(file as never);
		expect(live.error).toBeNull();
		expect((live.data.client as { billing: { rate: number } }).billing.rate).toBe(225);

		// Tree workbench collapse/expand toggling
		const host = document.body.createDiv();
		const collapsed = new Set<string>();
		renderNestedTreeWorkbench(host, plugin, file as never, live, 'tree-view', collapsed, () => {
			renderNestedTreeWorkbench(host, plugin, file as never, live, 'tree-view', collapsed, () => undefined);
		});
		expect(host.querySelector('.bny-tree-row[data-path="client.billing.rate"]')).toBeTruthy();
		const toggleBtn = host.querySelector<HTMLButtonElement>('.bny-tree-row[data-path="client"] button.bny-tree-toggle');
		expect(toggleBtn).toBeTruthy();
		toggleBtn!.click();
		expect(collapsed.has('client')).toBe(true);
		expect(host.querySelector('.bny-tree-row[data-path="client.billing.rate"]')).toBeNull();

		// Modal renders contextual Pro upgrade link
		const modal = new NestedInspectorModal(app as never, plugin, file as never);
		modal.open();
		await modal.render();
		expect(modals.length).toBeGreaterThan(0);
		const content = modals[modals.length - 1]!.contentEl;
		const link = content.querySelector('a.bny-pro-upgrade-link');
		expect(link?.getAttribute('href')).toBe('https://notemods.com/pro/go?p=bases-nested-yaml&s=modal');

		const deleted = await plugin.deleteNestedPath(file as never, 'client.billing.rate');
		expect(deleted).toBe(true);
		const afterDelete = await app.vault.read(file);
		expect(afterDelete).not.toContain('client:');
		expect(afterDelete).toContain('status: active');

		plugin.onunload();
		addCommandSpy.mockRestore();
	});

	it('applies Pro flatten batch + .base columns, reverse-syncs flat edits, and restores files via undoLastBatch', async () => {
		const initialNote = [
			'---',
			'status: active',
			'author:',
			'  name: Ada Lovelace',
			'client:',
			'  billing:',
			'    rate: 185',
			'---',
			'',
			'# Acme',
		].join('\n');
		const initialBase = [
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

		const app = App.createConfigured__({
			files: {
				'Clients/Acme.md': initialNote,
				'Clients.base': initialBase,
			},
		});
		const plugin = new BasesNestedYamlPlugin(app as never, manifest as never);
		plugins.push(plugin);
		vi.spyOn(plugin, 'loadData').mockResolvedValue({});
		vi.spyOn(plugin, 'saveData').mockResolvedValue();
		await plugin.onload();

		const noteFile = app.vault.getFileByPath('Clients/Acme.md')!;
		const baseFile = app.vault.getFileByPath('Clients.base')!;
		const rules: ProjectionRule[] = [
			{ id: 'r1', sourcePath: 'author.name', targetProperty: 'author_name', enabled: true },
			{ id: 'r2', sourcePath: 'client.billing.rate', targetProperty: 'client_billing_rate', enabled: true },
		];

		const liveBefore = await plugin.readFrontmatterLive(noteFile as never);
		const flattenPlan = planNestedYaml([{ path: noteFile.path, frontmatter: liveBefore.data }], {
			mode: 'flatten',
			isPro: true,
			rules,
			overwriteExisting: true,
		});
		await plugin.applyPlannedBatch(flattenPlan, 'Flatten projection', baseFile.path, rules);

		const afterFlattenNote = await app.vault.read(noteFile);
		const afterFlattenBase = await app.vault.read(baseFile);
		expect(afterFlattenNote).toContain('author_name: Ada Lovelace');
		expect(afterFlattenNote).toContain('client_billing_rate: 185');
		expect(afterFlattenBase).toContain('- note.author_name');
		expect(afterFlattenBase).toContain('- note.client_billing_rate');
		expect(plugin.undoStack).toHaveLength(1);

		// Immediate undo of flatten restores both note and .base cleanly
		await plugin.undoLastBatch();
		expect(await app.vault.read(noteFile)).toBe(initialNote);
		expect(await app.vault.read(baseFile)).toBe(initialBase);

		// Re-apply flatten, simulate user editing flat column + body, then run reverse-sync
		await plugin.applyPlannedBatch(flattenPlan, 'Flatten projection', baseFile.path, rules);
		const flattenedNow = await app.vault.read(noteFile);
		const userEdited = `${flattenedNow.replace('client_billing_rate: 185', 'client_billing_rate: 250')}\nUser note.\n`;
		await app.vault.modify(noteFile, userEdited);
		const liveFlat = await plugin.readFrontmatterLive(noteFile as never);
		const reversePlan = planNestedYaml([{ path: noteFile.path, frontmatter: liveFlat.data }], {
			mode: 'reverse-sync',
			isPro: true,
			rules,
			overwriteExisting: true,
		});
		await plugin.applyPlannedBatch(reversePlan, 'Reverse-sync', '', rules);
		const afterReverse = await app.vault.read(noteFile);
		expect(afterReverse).toContain('rate: 250');

		// Undo reverse-sync restores userEdited; next undo of flatten skips noteFile (edited after flatten) while restoring baseFile
		await plugin.undoLastBatch();
		expect(await app.vault.read(noteFile)).toBe(userEdited);
		await plugin.undoLastBatch();
		expect(await app.vault.read(noteFile)).toContain('User note.');
		expect(await app.vault.read(baseFile)).toBe(initialBase);

		plugin.onunload();
	});
});
