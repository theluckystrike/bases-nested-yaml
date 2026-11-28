import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { missingGates, whatProModel, whatProUrl } from '../src/license/github-obsidian';
import { PRO_FEATURES } from '../src/pro-features';
import { PRO_UI, SPONSORS, proUpgradeUrl } from '../src/pro';
import { SAMPLE_NOTES, whatProFeatures } from '../src/what-pro';
import manifest from '../manifest.json';

const ROOT = join(import.meta.dirname, '..');
const read = (file: string): string | null => {
	try {
		return readFileSync(join(ROOT, file), 'utf8');
	} catch {
		return null;
	}
};
const demo = (id: string): HTMLElement => {
	const el = document.createElement('div');
	const f = whatProFeatures().find((x) => x.id === id);
	if (!f) throw new Error(`no feature ${id}`);
	f.demo(el);
	return el;
};

describe('What Pro adds: feature list', () => {
	it('lists the 5 Pro features of the plugin, one line each', () => {
		expect(PRO_FEATURES.map((f) => f.id)).toEqual([
			'dot-path-projection',
			'base-column-projection',
			'vault-batch-dry-run',
			'saved-profiles',
			'reverse-sync-undo',
		]);
		for (const f of PRO_FEATURES) expect(f.line).toMatch(/^[A-Z].{20,160}\.$/);
		expect(whatProFeatures().map((f) => f.line)).toEqual(PRO_FEATURES.map((f) => f.line));
	});

	it('each listed feature has its Pro gate in src', () => {
		expect(missingGates(PRO_FEATURES, read)).toEqual([]);
	});

	it('negative control: a listed feature without a gate in src fails the gate check', () => {
		const ghost = {
			id: 'ghost',
			line: 'Sync notes to a remote cloud database.',
			gate: { file: 'src/main.ts', text: "proNotice('Cloud database')" },
		};
		expect(missingGates([...PRO_FEATURES, ghost], read)).toEqual(['ghost']);
	});

	it('the README Pro section has the same lines and the same price text', () => {
		const readme = read('README.md') ?? '';
		const section = readme.slice(readme.indexOf('\n## Pro\n'));
		expect(section.startsWith('\n## Pro\n')).toBe(true);
		for (const f of PRO_FEATURES) expect(section).toContain(`\n- ${f.line}\n`);
		expect(section).toContain(PRO_UI.priceText);
	});
});

describe('What Pro adds: price, upgrade URL and button', () => {
	it('the Sponsor $15 once button opens the one-time tab with metadata_source=<plugin id>-whatpro', () => {
		const m = whatProModel(null, { pluginId: manifest.id, features: PRO_FEATURES, priceText: PRO_UI.priceText }, SPONSORS);
		expect(m.sponsorText).toBe('Sponsor $15 once');
		expect(m.sponsorUrl).toBe(whatProUrl(SPONSORS, manifest.id));
		expect(m.priceText).toBe(PRO_UI.priceText);
	});

	it('builds contextual upgrade URLs routed via /pro/go', () => {
		expect(proUpgradeUrl('tree-view')).toBe('https://notemods.com/pro/go?p=bases-nested-yaml&s=tree-view');
		expect(proUpgradeUrl('modal')).toBe('https://notemods.com/pro/go?p=bases-nested-yaml&s=modal');
	});
});

describe('What Pro adds: demos on sample notes', () => {
	const codes = (el: HTMLElement): string[] => [...el.querySelectorAll('code')].map((c) => c.textContent ?? '');

	it('dot-path-projection: flattens author.name and client.billing.rate', () => {
		const out = codes(demo('dot-path-projection'));
		expect(out[0]).toContain('author_name');
		expect(out[0]).toContain('client_billing_rate');
	});

	it('base-column-projection: adds note.<prop> columns to sample .base YAML', () => {
		const out = codes(demo('base-column-projection'));
		expect(out[0]).toContain('note.author_name');
		expect(out[0]).toContain('note.client_billing_rate');
	});

	it('vault-batch-dry-run: previews diffs across both sample notes', () => {
		const out = codes(demo('vault-batch-dry-run'));
		expect(out[0]).toContain('Clients/Acme Corp.md');
		expect(out[0]).toContain('Clients/Northwind.md');
	});

	it('saved-profiles: formats prefixed target property', () => {
		const out = codes(demo('saved-profiles'));
		expect(out[0]).toContain('crm_client_billing_rate');
	});

	it('reverse-sync-undo: writes flat property back into nested YAML and records undo', () => {
		const out = codes(demo('reverse-sync-undo'));
		expect(out[0]).toContain('client.billing.rate: 185 -> 210');
		expect(out[0]).toContain('undo stack: 1 batch');
	});

	it('the demos do not mutate sample notes', () => {
		const before = JSON.stringify(SAMPLE_NOTES);
		for (const f of whatProFeatures()) f.demo(document.createElement('div'));
		expect(JSON.stringify(SAMPLE_NOTES)).toBe(before);
	});
});

describe('What Pro adds: entry points', () => {
	const main = read('src/main.ts') ?? '';
	it('has one command and opens the window only from a user action', () => {
		expect(main).toContain("id: 'what-pro-adds'");
		const onload = main.slice(main.indexOf('async onload()'), main.indexOf('onunload()'));
		expect(onload.match(/openWhatPro\(\)/g)).toHaveLength(2);
		expect(onload).toContain('bindWhatPro(() => this.openWhatPro());');
	});
	it('has the settings button and the notice link', () => {
		expect(read('src/settings.ts')).toContain('sponsorsSettingItemsWithWhatPro(this.plugin.pro, PRO_UI, () => this.plugin.openWhatPro())');
		expect(read('src/pro.ts')).toContain('showProNoticeWithWhatPro(manager, lead, () => whatPro?.());');
	});
});
