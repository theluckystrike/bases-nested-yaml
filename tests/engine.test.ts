import { describe, expect, it } from 'vitest';
import { parseYaml } from 'obsidian';
import vectors from './vectors/bases-nested-yaml.json';
import {
	buildNestedTree,
	deleteValueAtPath,
	deleteValueAtSegments,
	discoverProjectionRules,
	hasCommaInArrayItems,
	listNestedLeafPaths,
	parseListEdit,
	parseTypedInput,
	planNestedYaml,
	projectColumnsIntoBaseYaml,
	pushUndoRecord,
	serializeYamlMapping,
	setValueAtPath,
	setValueAtSegments,
	splitFrontmatter,
	suggestTargetProperty,
	updateFrontmatterContent,
	type NestedOperationRequest,
	type NoteFrontmatterSnapshot,
} from '../src/engine';

interface VectorExpected {
	requiresProReason?: string;
	changedCount?: number;
	skippedCount?: number;
	conflicts?: string[];
	conflictCount?: number;
	firstFrontmatter?: Record<string, unknown>;
}

describe('bases-nested-yaml golden vectors', () => {
	for (const c of vectors.cases) {
		it(c.name, () => {
			const [notes, request] = c.args as [NoteFrontmatterSnapshot[], NestedOperationRequest];
			const expected = c.expected as VectorExpected;
			const plan = planNestedYaml(notes, request);

			if (expected.requiresProReason !== undefined) {
				expect(plan.requiresProReason).toBe(expected.requiresProReason);
			}
			if (expected.changedCount !== undefined) {
				expect(plan.changedCount).toBe(expected.changedCount);
			}
			if (expected.skippedCount !== undefined) {
				expect(plan.skippedCount).toBe(expected.skippedCount);
			}
			if (expected.conflicts !== undefined) {
				expect(plan.conflicts).toEqual(expected.conflicts);
			}
			if (expected.conflictCount !== undefined) {
				expect(plan.conflicts.length).toBe(expected.conflictCount);
			}
			if (expected.firstFrontmatter !== undefined) {
				expect(plan.rows[0]?.nextFrontmatter).toEqual(expected.firstFrontmatter);
			}
		});
	}
});

describe('frontmatter round-trip and YAML safety', () => {
	it('preserves Markdown body, CRLF line endings, and flat Obsidian Properties', () => {
		const md = [
			'---',
			'status: active',
			'tags:',
			'  - client',
			'client:',
			'  billing:',
			'    rate: 185',
			'---',
			'',
			'# Heading',
			'Body line with --- divider.',
		].join('\r\n');

		const res = updateFrontmatterContent(
			md,
			(data) => setValueAtPath(data, 'client.billing.rate', 220),
			(raw) => parseYaml(raw) as unknown,
		);
		expect(res.changed).toBe(true);
		expect(res.error).toBeNull();
		expect(res.content).toContain('\r\n');
		expect(res.content).toContain('rate: 220');
		expect(res.content).toContain('status: active');
		expect(res.content).toContain('# Heading\r\nBody line with --- divider.');
	});

	it('quotes strings that could be misparsed as YAML scalars or mappings', () => {
		const yaml = serializeYamlMapping({
			author: {
				name: 'Ada: Lead',
				note: 'true',
				empty: '',
				code: '0042',
			},
		});
		expect(yaml).toContain('name: "Ada: Lead"');
		expect(yaml).toContain('note: "true"');
		expect(yaml).toContain('empty: ""');
		expect(yaml).toContain('code: "0042"');
	});

	it('creates frontmatter when missing and leaves body intact', () => {
		const res = updateFrontmatterContent(
			'# Plain note\nHello.',
			(data) => setValueAtPath(data, 'author.name', 'Grace'),
			(raw) => parseYaml(raw) as unknown,
		);
		expect(res.changed).toBe(true);
		expect(res.content).toContain('---\nauthor:\n  name: Grace\n---\n# Plain note\nHello.');
	});

	it('handles empty frontmatter block without error', () => {
		const split = splitFrontmatter('---\n---\nBody');
		expect(split.hasFrontmatter).toBe(true);
		expect(split.body).toBe('Body');
	});

	it('preserves UTF-8 BOM, quotes YAML markers, and serializes nested arrays and empty objects in lists', () => {
		const bomMd = '\uFEFF---  \nstatus: active\n---  \n# Body\n';
		const res = updateFrontmatterContent(
			bomMd,
			(data) => setValueAtPath(data, 'author.name', 'Ada'),
			(raw) => parseYaml(raw) as unknown,
		);
		expect(res.changed).toBe(true);
		expect(res.content.startsWith('\uFEFF---\n')).toBe(true);

		const yaml = serializeYamlMapping({
			markers: ['-', '---', '...'],
			matrix: [
				[1, 2],
				[3, 4],
			],
			items: [{ meta: {} }, { tags: [] }],
		});
		expect(yaml).toContain('- "-"');
		expect(yaml).toContain('- "---"');
		expect(yaml).toContain('- "..."');
		expect(yaml).toContain('- meta: {}');
		expect(yaml).toContain('- tags: []');
		const reparsed = parseYaml(yaml) as Record<string, unknown>;
		expect(reparsed.matrix).toEqual([
			[1, 2],
			[3, 4],
		]);
		expect(reparsed.items).toEqual([{ meta: {} }, { tags: [] }]);
	});

	it('rejects dotted targetProperty in flatten rules as a conflict', () => {
		const plan = planNestedYaml(
			[{ path: 'Clients/Acme.md', frontmatter: { author: { name: 'Ada' } } }],
			{
				mode: 'flatten',
				isPro: true,
				rules: [{ id: 'r1', sourcePath: 'author.name', targetProperty: 'author.name', enabled: true }],
				overwriteExisting: true,
			},
		);
		expect(plan.changedCount).toBe(0);
		expect(plan.conflicts.length).toBe(1);
	});

	it('refuses to overwrite a flat scalar ancestor in free set-nested and Pro reverse-sync when overwrite is false', () => {
		const freePlan = planNestedYaml(
			[{ path: 'Clients/Acme.md', frontmatter: { client: 'Acme Corp' } }],
			{
				mode: 'set-nested',
				isPro: false,
				dotPath: 'client.billing.rate',
				value: 185,
			},
		);
		expect(freePlan.changedCount).toBe(0);
		expect(freePlan.conflicts.length).toBe(1);
		expect(freePlan.rows[0]?.nextFrontmatter).toEqual({ client: 'Acme Corp' });

		const reverseBlocked = planNestedYaml(
			[{ path: 'Clients/Acme.md', frontmatter: { client: 'Acme Corp', client_billing_rate: 185 } }],
			{
				mode: 'reverse-sync',
				isPro: true,
				rules: [{ id: 'r1', sourcePath: 'client.billing.rate', targetProperty: 'client_billing_rate', enabled: true }],
				overwriteExisting: false,
			},
		);
		expect(reverseBlocked.changedCount).toBe(0);
		expect(reverseBlocked.conflicts.length).toBe(1);
		expect(reverseBlocked.rows[0]?.nextFrontmatter.client).toBe('Acme Corp');

		const reverseAllowed = planNestedYaml(
			[{ path: 'Clients/Acme.md', frontmatter: { client: 'Acme Corp', client_billing_rate: 185 } }],
			{
				mode: 'reverse-sync',
				isPro: true,
				rules: [{ id: 'r1', sourcePath: 'client.billing.rate', targetProperty: 'client_billing_rate', enabled: true }],
				overwriteExisting: true,
			},
		);
		expect(reverseAllowed.changedCount).toBe(1);
		expect(reverseAllowed.rows[0]?.diffs.some((d) => d.path === 'client')).toBe(true);
	});

	it('round-trips real .base files with filters, formulas, and comments while projecting columns', () => {
		const baseWithFormulas = [
			'# Client billing base',
			'filters:',
			'  and:',
			'    - file.folder == "Clients"',
			'formulas:',
			'  annual_value: "note.client_billing_rate * 12"',
			'views:',
			'  - type: table',
			'    name: Clients',
			'    order:',
			'      - file.name',
			'      - formula.annual_value',
		].join('\n');

		const res = projectColumnsIntoBaseYaml(
			baseWithFormulas,
			['client_billing_rate'],
			(raw) => parseYaml(raw) as unknown,
		);
		expect(res.error).toBeNull();
		expect(res.changed).toBe(true);
		expect(res.addedColumns).toEqual(['note.client_billing_rate']);
		const reparsed = parseYaml(res.content) as { formulas: Record<string, string>; views: Array<{ order: string[] }> };
		expect(reparsed.formulas.annual_value).toBe('note.client_billing_rate * 12');
		expect(reparsed.views[0]?.order).toContain('formula.annual_value');
		expect(reparsed.views[0]?.order).toContain('note.client_billing_rate');
	});

	it('generates unique rule IDs across repeated discoverProjectionRules calls', () => {
		const notes = [{ path: 'a.md', frontmatter: { author: { name: 'Ada' } } }];
		const first = discoverProjectionRules(notes, '_', '');
		const second = discoverProjectionRules(notes, '_', '', new Set(first.map((r) => r.id)));
		expect(first[0]?.id).not.toBe(second[0]?.id);
	});

	it('edits and deletes literal dotted keys via explicit segment arrays without splitting on dots', () => {
		const obj: Record<string, unknown> = { versions: { 'v1.2': 'beta', 'v2.0': 'ga' } };
		const tree = buildNestedTree(obj, true);
		const v12Node = tree[0]?.children.find((c) => c.key === 'v1.2');
		expect(v12Node?.segments).toEqual(['versions', 'v1.2']);

		expect(setValueAtSegments(obj, ['versions', 'v1.2'], 'stable')).toBe(true);
		expect((obj.versions as Record<string, unknown>)['v1.2']).toBe('stable');
		expect((obj.versions as Record<string, unknown>).v1).toBeUndefined();

		expect(deleteValueAtSegments(obj, ['versions', 'v1.2'], true)).toBe(true);
		expect((obj.versions as Record<string, unknown>)['v1.2']).toBeUndefined();
		expect((obj.versions as Record<string, unknown>)['v2.0']).toBe('ga');
	});

	it('preserves numeric and boolean list types in parseListEdit and flags comma-containing items', () => {
		expect(parseListEdit('1, 2, true', [1, 2, true])).toEqual([1, 2, true]);
		expect(parseListEdit('alpha, beta', ['alpha', 'beta'])).toEqual(['alpha', 'beta']);
		expect(hasCommaInArrayItems(['a, b', 'c'])).toBe(true);
		expect(hasCommaInArrayItems(['a', 'b'])).toBe(false);
	});

	it('rejects constructor and prototype forbidden path segments individually', () => {
		const obj: Record<string, unknown> = {};
		expect(setValueAtPath(obj, 'a.constructor.x', 1)).toBe(false);
		expect(setValueAtPath(obj, 'a.prototype.x', 1)).toBe(false);
		expect(setValueAtSegments(obj, ['a', 'constructor', 'x'], 1)).toBe(false);
		expect(setValueAtSegments(obj, ['a', 'prototype', 'x'], 1)).toBe(false);
		expect(obj).toEqual({});
	});

	it('quotes numeric-like and date-like strings so round-trip parsing never alters scalar types', () => {
		const md = [
			'---',
			'dotNum: "1."',
			'sciNum: "1.e5"',
			'underNum: "1_000"',
			'binNum: "0b1"',
			'hexNum: "0X1F"',
			'isoDate: "2026-11-26"',
			'author:',
			'  name: Ada',
			'---',
			'',
			'# Body',
		].join('\n');

		const res = updateFrontmatterContent(
			md,
			(data) => setValueAtPath(data, 'author.name', 'Grace'),
			(raw) => parseYaml(raw) as unknown,
		);
		expect(res.error).toBeNull();
		expect(res.changed).toBe(true);
		expect(res.content).toContain('dotNum: "1."');
		expect(res.content).toContain('sciNum: "1.e5"');
		expect(res.content).toContain('underNum: "1_000"');
		expect(res.content).toContain('binNum: "0b1"');
		expect(res.content).toContain('hexNum: "0X1F"');
		expect(res.content).toContain('isoDate: "2026-11-26"');
		const split = splitFrontmatter(res.content);
		const reparsed = parseYaml(split.rawYaml) as Record<string, unknown>;
		expect(typeof reparsed.dotNum).toBe('string');
		expect(typeof reparsed.sciNum).toBe('string');
		expect(typeof reparsed.underNum).toBe('string');
		expect(typeof reparsed.binNum).toBe('string');
		expect(typeof reparsed.hexNum).toBe('string');
		expect(typeof reparsed.isoDate).toBe('string');
	});
});

describe('tree inspection, discovery, typing, and .base column projection', () => {
	it('builds nested-only tree by default and full tree when requested', () => {
		const fm = { status: 'active', client: { billing: { rate: 185 } } };
		expect(buildNestedTree(fm, true).map((n) => n.key)).toEqual(['client']);
		expect(buildNestedTree(fm, false).map((n) => n.key)).toEqual(['status', 'client']);
		expect(listNestedLeafPaths(fm)).toEqual([{ path: 'client.billing.rate', value: 185, kind: 'number' }]);
	});

	it('suggests sanitized target property names and discovers rules across notes', () => {
		expect(suggestTargetProperty('client.billing.rate', '_', '')).toBe('client_billing_rate');
		expect(suggestTargetProperty('client.billing.rate', '-', 'crm')).toBe('crm-client-billing-rate');
		const rules = discoverProjectionRules(
			[
				{ path: 'a.md', frontmatter: { author: { name: 'Ada' } } },
				{ path: 'b.md', frontmatter: { author: { name: 'Grace' }, client: { tier: 'pro' } } },
			],
			'_',
			'',
		);
		expect(rules.map((r) => `${r.sourcePath}->${r.targetProperty}`)).toEqual([
			'author.name->author_name',
			'client.tier->client_tier',
		]);
	});

	it('parses typed user inputs safely', () => {
		expect(parseTypedInput('185', 'auto')).toEqual({ ok: true, value: 185 });
		expect(parseTypedInput('true', 'boolean')).toEqual({ ok: true, value: true });
		expect(parseTypedInput('nope', 'number').ok).toBe(false);
		expect(parseTypedInput('a, b, c', 'list')).toEqual({ ok: true, value: ['a', 'b', 'c'] });
		expect(parseTypedInput('', 'object')).toEqual({ ok: true, value: {} });
	});

	it('projects flat properties into real .base views[].order without duplicates', () => {
		const baseYaml = [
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

		const res = projectColumnsIntoBaseYaml(
			baseYaml,
			['status', 'author_name', 'client_billing_rate'],
			(raw) => parseYaml(raw) as unknown,
		);
		expect(res.error).toBeNull();
		expect(res.changed).toBe(true);
		expect(res.addedColumns).toEqual(['note.author_name', 'note.client_billing_rate']);
		expect(res.content).toContain('- note.author_name');
		expect(res.content).toContain('- note.client_billing_rate');
	});

	it('prunes empty parents and caps undo stack size', () => {
		const obj: Record<string, unknown> = { a: { b: { c: 1 } } };
		expect(deleteValueAtPath(obj, 'a.b.c', true)).toBe(true);
		expect(obj).toEqual({});

		let stack = pushUndoRecord([], { id: '1', label: 'b1', timestamp: 1, entries: [] }, 2);
		stack = pushUndoRecord(stack, { id: '2', label: 'b2', timestamp: 2, entries: [] }, 2);
		stack = pushUndoRecord(stack, { id: '3', label: 'b3', timestamp: 3, entries: [] }, 2);
		expect(stack.map((r) => r.id)).toEqual(['2', '3']);
	});
});
