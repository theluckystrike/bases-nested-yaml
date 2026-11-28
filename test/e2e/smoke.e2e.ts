import { browser, expect } from '@wdio/globals';
import { pluginId, reloadPlugin } from './load';

describe(`${pluginId} smoke test`, function () {
	it('is enabled and reloads with no console errors', async function () {
		const state = await reloadPlugin(pluginId);
		expect(state).toEqual({ enabled: true, reloaded: true, errors: [] });
	});

	it('renders the plugin settings tab with free and Pro controls without error', async function () {
		const text = await browser.executeObsidian(async ({ app }, id) => {
			const setting = (
				app as unknown as {
					setting: { open(): void; openTabById(tabId: string): void; close(): void };
				}
			).setting;
			setting.open();
			setting.openTabById(id);
			try {
				for (let i = 0; i < 40; i++) {
					const el = activeDocument.querySelector('.modal.mod-settings .vertical-tab-content, .vertical-tab-content');
					const t = el?.textContent ?? '';
					if (t.includes('Show top-level flat properties in tree') && t.includes('Pro')) return t;
					await new Promise((r) => setTimeout(r, 100));
				}
				const el = activeDocument.querySelector('.modal.mod-settings .vertical-tab-content, .vertical-tab-content');
				return el?.textContent ?? '';
			} finally {
				setting.close();
			}
		}, pluginId);
		expect(text).toContain('Show top-level flat properties in tree');
		expect(text).toContain('Prune empty parent objects on delete');
		expect(text).toContain('Default projection separator');
		expect(text).toContain('Pro');
	});

	it('opens nested YAML inspector modal, edits a nested value via vault.process, and restores original note', async function () {
		const targetPath = 'Clients/Acme.md';
		const original = await browser.executeObsidian(async ({ app }, p) => {
			const f = app.vault.getFileByPath(p);
			if (!f) throw new Error(`Missing fixture ${p}`);
			const leaf = app.workspace.getLeaf(false);
			await leaf.openFile(f);
			return app.vault.read(f);
		}, targetPath);

		try {
			await browser.executeObsidianCommand(`${pluginId}:open-nested-inspector-modal`);
			await browser.$('.modal.bny-inspector-modal .bny-tree-row[data-path="client.billing.rate"]').waitForExist({
				timeout: 10000,
			});

			const upgradeHref = await browser.execute(() => {
				const link = document.querySelector<HTMLAnchorElement>('.modal.bny-inspector-modal a.bny-pro-upgrade-link');
				return link?.getAttribute('href') ?? '';
			});
			expect(upgradeHref).toBe('https://notemods.com/pro/go?p=bases-nested-yaml&s=modal');

			const saved = await browser.execute(() => {
				const row = document.querySelector('.modal.bny-inspector-modal .bny-tree-row[data-path="client.billing.rate"]');
				if (!row) throw new Error('Nested row client.billing.rate not found');
				const input = row.querySelector<HTMLInputElement>('input.bny-value-input');
				const btn = row.querySelector<HTMLButtonElement>('button.bny-save-btn');
				if (!input || !btn) throw new Error('Input or save button missing');
				input.value = '225';
				input.dispatchEvent(new Event('input', { bubbles: true }));
				btn.click();
				return true;
			});
			expect(saved).toBe(true);

			await browser.waitUntil(
				async () =>
					browser.executeObsidian(async ({ app }, p) => {
						const f = app.vault.getFileByPath(p);
						if (!f) return false;
						return (await app.vault.read(f)).includes('rate: 225');
					}, targetPath),
				{ timeout: 10000, timeoutMsg: 'Updated nested rate: 225 was not written to Clients/Acme.md' },
			);

			await browser.waitUntil(
				async () =>
					browser.execute(() => {
						const input = document.querySelector<HTMLInputElement>(
							'.modal.bny-inspector-modal .bny-tree-row[data-path="client.billing.rate"] input.bny-value-input',
						);
						return input?.value === '225';
					}),
				{ timeout: 10000, timeoutMsg: 'Modal did not stay updated at 225 after save' },
			);

			await browser.keys('Escape');
			await browser.$('.modal.bny-inspector-modal').waitForExist({ timeout: 5000, reverse: true });

			const after = await browser.executeObsidian(async ({ app }, p) => {
				const f = app.vault.getFileByPath(p);
				if (!f) throw new Error(`Missing fixture ${p}`);
				return app.vault.read(f);
			}, targetPath);
			expect(after).toContain('rate: 225');
			expect(after).toContain('currency: USD');
			expect(after).toContain('# Acme Corp');
		} finally {
			await browser.executeObsidian(
				async ({ app }, p, content) => {
					const f = app.vault.getFileByPath(p);
					if (f) await app.vault.modify(f, content);
				},
				targetPath,
				original,
			);
		}
	});

	it('opens the side-panel Nested YAML inspector view and renders nested fields for the active note', async function () {
		await browser.executeObsidian(async ({ app }) => {
			const f = app.vault.getFileByPath('Clients/Acme.md');
			if (!f) throw new Error('Missing Clients/Acme.md');
			const leaf = app.workspace.getLeaf(false);
			await leaf.openFile(f);
		});

		await browser.executeObsidianCommand(`${pluginId}:open-nested-inspector`);
		await browser.$('.workspace-leaf-content[data-type="bases-nested-yaml-inspector"] .bny-tree-row[data-path="client.billing.rate"]').waitForExist({
			timeout: 10000,
		});

		const href = await browser.execute(() => {
			const link = document.querySelector<HTMLAnchorElement>(
				'.workspace-leaf-content[data-type="bases-nested-yaml-inspector"] a.bny-pro-upgrade-link',
			);
			return link?.getAttribute('href') ?? '';
		});
		expect(href).toBe('https://notemods.com/pro/go?p=bases-nested-yaml&s=tree-view');
	});
});
