// Pure TypeScript nested YAML tree, safe frontmatter round-trip, dot-path projection,
// .base column injection, reverse-sync, dry-run diff planning, and undo stack.
// Zero Obsidian runtime dependencies so every rule is deterministic and testable.

export type NestedValueKind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';

export type ProjectionSeparator = '_' | '-';

export interface FrontmatterSplit {
	hasFrontmatter: boolean;
	hasBom: boolean;
	rawYaml: string;
	body: string;
	lineEnding: '\n' | '\r\n';
}

export interface NestedTreeNode {
	path: string;
	segments: string[];
	key: string;
	depth: number;
	kind: NestedValueKind;
	value: unknown;
	children: NestedTreeNode[];
}

export interface NestedLeafEntry {
	path: string;
	value: unknown;
	kind: Exclude<NestedValueKind, 'object'>;
}

export interface ProjectionRule {
	id: string;
	sourcePath: string;
	targetProperty: string;
	enabled: boolean;
}

export interface ProjectionProfile {
	id: string;
	name: string;
	separator: ProjectionSeparator;
	prefix: string;
	overwriteExisting: boolean;
	rules: ProjectionRule[];
}

export interface NoteFrontmatterSnapshot {
	path: string;
	frontmatter: Record<string, unknown>;
}

export type NestedOperationMode = 'set-nested' | 'delete-nested' | 'flatten' | 'reverse-sync';

export interface NestedOperationRequest {
	mode: NestedOperationMode;
	isPro: boolean;
	/** Used by free single-note modes: set-nested, delete-nested. */
	dotPath?: string;
	value?: unknown;
	pruneEmptyParents?: boolean;
	/** Used by Pro modes: flatten, reverse-sync. */
	rules?: readonly ProjectionRule[];
	overwriteExisting?: boolean;
}

export interface PropertyDiff {
	path: string;
	before: unknown;
	after: unknown;
}

export interface PlannedNoteChange {
	path: string;
	changed: boolean;
	skippedReason?: string;
	diffs: PropertyDiff[];
	nextFrontmatter: Record<string, unknown>;
}

export interface NestedOperationPlan {
	mode?: NestedOperationMode;
	requiresProReason?: string;
	changedCount: number;
	skippedCount: number;
	conflicts: string[];
	rows: PlannedNoteChange[];
}

export interface BaseProjectionResult {
	content: string;
	addedColumns: string[];
	changed: boolean;
	error: string | null;
}

export interface UndoBatchEntry {
	path: string;
	previousContent: string;
	writtenContent: string;
}

export interface UndoBatchRecord {
	id: string;
	label: string;
	timestamp: number;
	entries: UndoBatchEntry[];
}

export const MAX_UNDO_STACK = 20;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const YAML_RESERVED_WORDS = /^(true|false|yes|no|on|off|null|~|[+-]?\.inf|\.nan|-|---|\.\.\.)$/i;
const YAML_NUMERIC_LIKE =
	/^(?:[+-]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?|0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+)$/;
const YAML_DATE_LIKE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;
const YAML_UNSAFE_CHARS = /[:#[\]{}&*!|>'"%@`,?\\\n\r\t]/;

/** Returns true when value is a plain JSON/YAML mapping object (not null, not an array, not a Date). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	if (value instanceof Date) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/** Classifies a YAML value into a displayable kind. */
export function classifyValue(value: unknown): NestedValueKind {
	if (value === null || value === undefined) return 'null';
	if (Array.isArray(value)) return 'array';
	if (isPlainObject(value)) return 'object';
	if (typeof value === 'boolean') return 'boolean';
	if (typeof value === 'number') return 'number';
	return 'string';
}

/** Deep-clones a plain YAML-compatible value without preserving prototype pollution keys. */
export function cloneYamlValue<T>(value: T): T {
	if (Array.isArray(value)) {
		const arr: unknown[] = value;
		return arr.map((item) => cloneYamlValue(item)) as unknown as T;
	}
	if (isPlainObject(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (FORBIDDEN_KEYS.has(k)) continue;
			out[k] = cloneYamlValue(v);
		}
		return out as T;
	}
	if (value instanceof Date) {
		return value.toISOString() as unknown as T;
	}
	return value;
}

/** Deep structural equality for YAML-compatible values. */
export function yamlValuesEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!yamlValuesEqual(a[i], b[i])) return false;
		}
		return true;
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		if (keysA.length !== keysB.length) return false;
		for (const k of keysA) {
			if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
			if (!yamlValuesEqual(a[k], b[k])) return false;
		}
		return true;
	}
	return false;
}

/** Splits a dot-separated path into validated segments, returning null on invalid or unsafe paths. */
export function parseDotPath(dotPath: string): string[] | null {
	const trimmed = dotPath.trim();
	if (!trimmed) return null;
	const parts = trimmed.split('.').map((p) => p.trim());
	if (parts.some((p) => p.length === 0 || FORBIDDEN_KEYS.has(p))) return null;
	return parts;
}

/** Validates a flat top-level Obsidian Property key (no dots, non-empty, not prototype-polluting). */
export function isValidFlatPropertyKey(key: string): boolean {
	const trimmed = key.trim();
	if (!trimmed || trimmed.includes('.')) return false;
	return !FORBIDDEN_KEYS.has(trimmed);
}

/** Reads a value at a dot-separated path inside a mapping object. */
export function getValueAtPath(obj: Record<string, unknown>, dotPath: string): { found: boolean; value: unknown } {
	const parts = parseDotPath(dotPath);
	if (!parts) return { found: false, value: undefined };
	let cursor: unknown = obj;
	for (let i = 0; i < parts.length; i++) {
		if (!isPlainObject(cursor)) return { found: false, value: undefined };
		const segment = parts[i]!;
		if (!Object.prototype.hasOwnProperty.call(cursor, segment)) {
			return { found: false, value: undefined };
		}
		cursor = cursor[segment];
	}
	return { found: true, value: cursor };
}

/** Validates an explicit segment array (supports keys containing literal dots or spaces; rejects empty/forbidden). */
export function validateSegments(segments: readonly string[]): string[] | null {
	if (segments.length === 0) return null;
	for (const seg of segments) {
		if (seg.length === 0 || FORBIDDEN_KEYS.has(seg)) return null;
	}
	return [...segments];
}

/** Reads a value at an explicit segment array (supports literal dotted keys). */
export function getValueAtSegments(obj: Record<string, unknown>, segments: readonly string[]): { found: boolean; value: unknown } {
	const parts = validateSegments(segments);
	if (!parts) return { found: false, value: undefined };
	let cursor: unknown = obj;
	for (let i = 0; i < parts.length; i++) {
		if (!isPlainObject(cursor)) return { found: false, value: undefined };
		const segment = parts[i]!;
		if (!Object.prototype.hasOwnProperty.call(cursor, segment)) {
			return { found: false, value: undefined };
		}
		cursor = cursor[segment];
	}
	return { found: true, value: cursor };
}

/** Returns the first non-object ancestor path along an explicit segment array, or null. */
export function findSegmentsBlocker(obj: Record<string, unknown>, segments: readonly string[]): string | null {
	const parts = validateSegments(segments);
	if (!parts || parts.length < 2) return null;
	let cursor: unknown = obj;
	let prefix = '';
	for (let i = 0; i < parts.length - 1; i++) {
		if (!isPlainObject(cursor)) return prefix || null;
		const segment = parts[i]!;
		prefix = prefix ? `${prefix}.${segment}` : segment;
		if (!Object.prototype.hasOwnProperty.call(cursor, segment)) {
			return null;
		}
		const next = cursor[segment];
		if (!isPlainObject(next)) {
			return prefix;
		}
		cursor = next;
	}
	return null;
}

/** Sets a value using explicit key segments (supports keys containing dots). */
export function setValueAtSegments(
	obj: Record<string, unknown>,
	segments: readonly string[],
	value: unknown,
	allowReplaceNonObject = false,
): boolean {
	const parts = validateSegments(segments);
	if (!parts) return false;
	if (!allowReplaceNonObject && findSegmentsBlocker(obj, parts) !== null) return false;
	const existing = getValueAtSegments(obj, parts);
	if (existing.found && yamlValuesEqual(existing.value, value)) return false;

	let cursor: Record<string, unknown> = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		const segment = parts[i]!;
		const next = cursor[segment];
		if (!isPlainObject(next)) {
			const fresh: Record<string, unknown> = {};
			cursor[segment] = fresh;
			cursor = fresh;
		} else {
			cursor = next;
		}
	}
	const leaf = parts[parts.length - 1]!;
	cursor[leaf] = cloneYamlValue(value);
	return true;
}

/** Deletes a key using explicit key segments (supports keys containing dots). */
export function deleteValueAtSegments(
	obj: Record<string, unknown>,
	segments: readonly string[],
	pruneEmptyParents = true,
): boolean {
	const parts = validateSegments(segments);
	if (!parts) return false;

	const chain: Array<{ parent: Record<string, unknown>; key: string }> = [];
	let cursor: unknown = obj;
	for (let i = 0; i < parts.length - 1; i++) {
		if (!isPlainObject(cursor)) return false;
		const segment = parts[i]!;
		if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return false;
		chain.push({ parent: cursor, key: segment });
		cursor = cursor[segment];
	}
	if (!isPlainObject(cursor)) return false;
	const leaf = parts[parts.length - 1]!;
	if (!Object.prototype.hasOwnProperty.call(cursor, leaf)) return false;
	delete cursor[leaf];

	if (pruneEmptyParents) {
		for (let i = chain.length - 1; i >= 0; i--) {
			const step = chain[i]!;
			const child = step.parent[step.key];
			if (isPlainObject(child) && Object.keys(child).length === 0) {
				delete step.parent[step.key];
			} else {
				break;
			}
		}
	}
	return true;
}

/**
 * Returns the first ancestor path segment that already holds a non-object value (scalar or array),
 * or null when every existing ancestor along dotPath is a plain object.
 */
export function findPathBlocker(obj: Record<string, unknown>, dotPath: string): string | null {
	const parts = parseDotPath(dotPath);
	if (!parts) return null;
	return findSegmentsBlocker(obj, parts);
}

/**
 * Sets a value at a dot-separated path, creating intermediate plain objects as needed.
 * Refuses to overwrite a non-object ancestor (scalar/array) unless allowReplaceNonObject is true.
 * Returns true when changed.
 */
export function setValueAtPath(
	obj: Record<string, unknown>,
	dotPath: string,
	value: unknown,
	allowReplaceNonObject = false,
): boolean {
	const parts = parseDotPath(dotPath);
	if (!parts) return false;
	return setValueAtSegments(obj, parts, value, allowReplaceNonObject);
}

/** Deletes a key at a dot-separated path. Optionally prunes empty parent objects. Returns true when deleted. */
export function deleteValueAtPath(obj: Record<string, unknown>, dotPath: string, pruneEmptyParents = true): boolean {
	const parts = parseDotPath(dotPath);
	if (!parts) return false;
	return deleteValueAtSegments(obj, parts, pruneEmptyParents);
}

/** Builds a hierarchical tree of frontmatter mappings. When nestedOnly is true, shows only top-level objects. */
export function buildNestedTree(frontmatter: Record<string, unknown>, nestedOnly = true): NestedTreeNode[] {
	const buildNodes = (obj: Record<string, unknown>, parentSegments: readonly string[], depth: number): NestedTreeNode[] => {
		const nodes: NestedTreeNode[] = [];
		for (const [key, value] of Object.entries(obj)) {
			if (FORBIDDEN_KEYS.has(key)) continue;
			const kind = classifyValue(value);
			if (depth === 0 && nestedOnly && kind !== 'object') continue;
			const segments = [...parentSegments, key];
			const path = segments.join('.');
			const children = isPlainObject(value) ? buildNodes(value, segments, depth + 1) : [];
			nodes.push({ path, segments, key, depth, kind, value, children });
		}
		return nodes;
	};
	return buildNodes(frontmatter, [], 0);
}

/** Lists all leaf values inside nested objects (depth >= 2, e.g. author.name, client.billing.rate). */
export function listNestedLeafPaths(frontmatter: Record<string, unknown>): NestedLeafEntry[] {
	const out: NestedLeafEntry[] = [];
	const walk = (obj: Record<string, unknown>, prefix: string, depth: number): void => {
		for (const [key, value] of Object.entries(obj)) {
			if (FORBIDDEN_KEYS.has(key)) continue;
			const path = prefix ? `${prefix}.${key}` : key;
			if (isPlainObject(value)) {
				walk(value, path, depth + 1);
			} else if (depth >= 1) {
				out.push({ path, value, kind: classifyValue(value) as Exclude<NestedValueKind, 'object'> });
			}
		}
	};
	walk(frontmatter, '', 0);
	return out;
}

/** Returns true when an array contains only scalar values (safe for comma-separated inline editing). */
export function isScalarArray(value: unknown): value is Array<string | number | boolean | null> {
	if (!Array.isArray(value)) return false;
	return value.every((item) => !isPlainObject(item) && !Array.isArray(item));
}

/** Returns true when any scalar item in an array contains a comma (unsafe for comma-separated inline editing). */
export function hasCommaInArrayItems(value: unknown): boolean {
	if (!Array.isArray(value)) return false;
	return value.some((item) => typeof item === 'string' && item.includes(','));
}

/** Parses an inline comma-separated list edit while preserving numeric/boolean types when present in the original list. */
export function parseListEdit(raw: string, original: readonly unknown[]): unknown[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	const items = raw
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	const hadTypedScalar = original.some((v) => typeof v === 'number' || typeof v === 'boolean' || v === null);
	if (!hadTypedScalar) return items;
	return items.map((item) => parseTypedInput(item, 'auto').value);
}

/** Converts a dot path like client.billing.rate into a valid flat Obsidian Property key like client_billing_rate. */
export function suggestTargetProperty(
	sourcePath: string,
	separator: ProjectionSeparator = '_',
	prefix = '',
): string {
	const parts = parseDotPath(sourcePath);
	if (!parts) return '';
	const cleanParts = parts.map((p) => p.replace(/[^A-Za-z0-9_-]+/g, separator).replace(/^[_-]+|[_-]+$/g, ''));
	const joined = cleanParts.filter(Boolean).join(separator);
	const cleanPrefix = prefix.trim().replace(/[^A-Za-z0-9_-]+/g, separator).replace(/^[_-]+|[_-]+$/g, '');
	if (!cleanPrefix) return joined;
	return `${cleanPrefix}${separator}${joined}`;
}

/** Discovers unique nested leaf paths across notes and generates default projection rules with stable unique IDs. */
export function discoverProjectionRules(
	notes: readonly NoteFrontmatterSnapshot[],
	separator: ProjectionSeparator = '_',
	prefix = '',
	existingIds?: ReadonlySet<string>,
): ProjectionRule[] {
	const seen = new Set<string>();
	const usedIds = new Set<string>(existingIds ?? []);
	const rules: ProjectionRule[] = [];
	for (const note of notes) {
		for (const leaf of listNestedLeafPaths(note.frontmatter)) {
			if (seen.has(leaf.path)) continue;
			seen.add(leaf.path);
			const targetProperty = suggestTargetProperty(leaf.path, separator, prefix);
			if (!targetProperty) continue;
			const baseId = `rule-${leaf.path.replace(/[^A-Za-z0-9_-]+/g, '_')}`;
			let id = baseId;
			let suffix = 2;
			while (usedIds.has(id)) {
				id = `${baseId}-${suffix++}`;
			}
			usedIds.add(id);
			rules.push({
				id,
				sourcePath: leaf.path,
				targetProperty,
				enabled: true,
			});
		}
	}
	return rules;
}

/** Parses user input text into a typed YAML value for the inline tree editor. */
export function parseTypedInput(
	raw: string,
	kind: 'auto' | 'string' | 'number' | 'boolean' | 'list' | 'null' | 'object',
): { ok: boolean; value: unknown; error?: string } {
	const trimmed = raw.trim();
	if (kind === 'string') return { ok: true, value: raw };
	if (kind === 'null') return { ok: true, value: null };
	if (kind === 'object') return { ok: true, value: {} };
	if (kind === 'boolean') {
		const lower = trimmed.toLowerCase();
		if (lower === 'true' || lower === 'yes' || lower === '1') return { ok: true, value: true };
		if (lower === 'false' || lower === 'no' || lower === '0') return { ok: true, value: false };
		return { ok: false, value: null, error: 'Enter true or false.' };
	}
	if (kind === 'number') {
		if (!trimmed) return { ok: false, value: null, error: 'Enter a valid number.' };
		const parsed = Number(trimmed);
		if (!Number.isFinite(parsed)) return { ok: false, value: null, error: 'Enter a valid number.' };
		return { ok: true, value: parsed };
	}
	if (kind === 'list') {
		if (!trimmed) return { ok: true, value: [] };
		const items = raw
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s.length > 0);
		return { ok: true, value: items };
	}
	// auto
	if (trimmed === 'null' || trimmed === '~') return { ok: true, value: null };
	if (trimmed === 'true') return { ok: true, value: true };
	if (trimmed === 'false') return { ok: true, value: false };
	if (trimmed !== '' && YAML_NUMERIC_LIKE.test(trimmed)) {
		const num = Number(trimmed);
		if (Number.isFinite(num)) return { ok: true, value: num };
	}
	return { ok: true, value: raw };
}

/** Formats a YAML value concisely for tree rows and dry-run diff previews. */
export function formatDisplayValue(value: unknown): string {
	if (value === undefined) return '(none)';
	if (value === null) return 'null';
	if (typeof value === 'boolean' || typeof value === 'number') return String(value);
	if (typeof value === 'string') return value;
	if (Array.isArray(value)) return `[${value.map((v) => formatDisplayValue(v)).join(', ')}]`;
	if (isPlainObject(value)) return `{${Object.keys(value).length} keys}`;
	return '';
}

/** Splits a Markdown document into frontmatter YAML and body while preserving BOM and line endings. */
export function splitFrontmatter(markdown: string): FrontmatterSplit {
	const hasBom = markdown.startsWith('\uFEFF');
	const withoutBom = hasBom ? markdown.slice(1) : markdown;
	const lineEnding: '\n' | '\r\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n';
	const normalized = withoutBom.replace(/\r\n/g, '\n');
	const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
	if (!match) {
		const emptyMatch = /^---[ \t]*\n---[ \t]*(?:\n|$)/.exec(normalized);
		if (emptyMatch) {
			return {
				hasFrontmatter: true,
				hasBom,
				rawYaml: '',
				body: normalized.slice(emptyMatch[0].length),
				lineEnding,
			};
		}
		return {
			hasFrontmatter: false,
			hasBom,
			rawYaml: '',
			body: normalized,
			lineEnding,
		};
	}
	return {
		hasFrontmatter: true,
		hasBom,
		rawYaml: match[1] ?? '',
		body: normalized.slice(match[0].length),
		lineEnding,
	};
}

function formatYamlScalar(value: unknown): string {
	if (value === null || value === undefined) return 'null';
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
	const str = typeof value === 'string' ? value : formatDisplayValue(value);
	if (str === '') return '""';
	const needsQuotes =
		str.trim() !== str ||
		YAML_RESERVED_WORDS.test(str) ||
		YAML_NUMERIC_LIKE.test(str) ||
		YAML_DATE_LIKE.test(str) ||
		YAML_UNSAFE_CHARS.test(str) ||
		str.startsWith('- ');
	if (!needsQuotes) return str;
	return JSON.stringify(str);
}

function formatYamlKey(key: string): string {
	if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) && !YAML_RESERVED_WORDS.test(key)) {
		return key;
	}
	return JSON.stringify(key);
}

function serializeYamlSequence(items: readonly unknown[], indent: number): string[] {
	const pad = ' '.repeat(indent);
	const lines: string[] = [];
	for (const item of items) {
		if (isPlainObject(item)) {
			const entries = Object.entries(item).filter(([ik, iv]) => !FORBIDDEN_KEYS.has(ik) && iv !== undefined);
			if (entries.length === 0) {
				lines.push(`${pad}- {}`);
				continue;
			}
			const [firstK, firstV] = entries[0]!;
			const fk = formatYamlKey(firstK);
			if (isPlainObject(firstV)) {
				const subKeys = Object.keys(firstV).filter((sk) => !FORBIDDEN_KEYS.has(sk) && firstV[sk] !== undefined);
				if (subKeys.length === 0) {
					lines.push(`${pad}- ${fk}: {}`);
				} else {
					lines.push(`${pad}- ${fk}:`);
					lines.push(serializeYamlMapping(firstV, indent + 4));
				}
			} else if (Array.isArray(firstV)) {
				if (firstV.length === 0) {
					lines.push(`${pad}- ${fk}: []`);
				} else {
					lines.push(`${pad}- ${fk}:`);
					lines.push(...serializeYamlSequence(firstV, indent + 4));
				}
			} else {
				lines.push(`${pad}- ${fk}: ${formatYamlScalar(firstV)}`);
			}
			if (entries.length > 1) {
				const rest: Record<string, unknown> = {};
				for (const [rk, rv] of entries.slice(1)) rest[rk] = rv;
				lines.push(serializeYamlMapping(rest, indent + 2));
			}
		} else if (Array.isArray(item)) {
			if (item.length === 0) {
				lines.push(`${pad}- []`);
			} else {
				lines.push(`${pad}-`);
				lines.push(...serializeYamlSequence(item, indent + 2));
			}
		} else {
			lines.push(`${pad}- ${formatYamlScalar(item)}`);
		}
	}
	return lines;
}

/** Serializes a plain mapping into clean multi-level YAML compatible with Obsidian Properties. */
export function serializeYamlMapping(obj: Record<string, unknown>, indent = 0): string {
	const pad = ' '.repeat(indent);
	const lines: string[] = [];
	for (const [key, value] of Object.entries(obj)) {
		if (FORBIDDEN_KEYS.has(key) || value === undefined) continue;
		const k = formatYamlKey(key);
		if (isPlainObject(value)) {
			const childKeys = Object.keys(value).filter((ck) => !FORBIDDEN_KEYS.has(ck) && value[ck] !== undefined);
			if (childKeys.length === 0) {
				lines.push(`${pad}${k}: {}`);
			} else {
				lines.push(`${pad}${k}:`);
				lines.push(serializeYamlMapping(value, indent + 2));
			}
		} else if (Array.isArray(value)) {
			if (value.length === 0) {
				lines.push(`${pad}${k}: []`);
			} else {
				lines.push(`${pad}${k}:`);
				lines.push(...serializeYamlSequence(value, indent + 2));
			}
		} else {
			lines.push(`${pad}${k}: ${formatYamlScalar(value)}`);
		}
	}
	return lines.join('\n');
}

/** Parses frontmatter directly from raw Markdown text, returning any YAML parse error cleanly. */
export function parseFrontmatterFromMarkdown(
	markdown: string,
	yamlParser: (raw: string) => unknown,
): { data: Record<string, unknown>; error: string | null; split: FrontmatterSplit } {
	const split = splitFrontmatter(markdown);
	if (!split.hasFrontmatter || split.rawYaml.trim().length === 0) {
		return { data: {}, error: null, split };
	}
	try {
		const parsed = yamlParser(split.rawYaml);
		if (parsed === null || parsed === undefined) {
			return { data: {}, error: null, split };
		}
		if (!isPlainObject(parsed)) {
			return { data: {}, error: 'Frontmatter root is not a YAML mapping.', split };
		}
		return { data: cloneYamlValue(parsed), error: null, split };
	} catch (err) {
		const message = err instanceof Error ? err.message : 'Invalid YAML frontmatter.';
		return { data: {}, error: message, split };
	}
}

/**
 * Safely parses, mutates, and re-serializes frontmatter inside vault.process without touching the Markdown body.
 * Returns original markdown untouched when mutator returns false or YAML fails to parse.
 */
export function updateFrontmatterContent(
	markdown: string,
	mutator: (data: Record<string, unknown>) => boolean,
	yamlParser: (raw: string) => unknown,
): { content: string; changed: boolean; error: string | null } {
	const parsed = parseFrontmatterFromMarkdown(markdown, yamlParser);
	if (parsed.error) {
		return { content: markdown, changed: false, error: parsed.error };
	}

	const data = parsed.data;
	const changed = mutator(data);
	if (!changed) {
		return { content: markdown, changed: false, error: null };
	}

	const yamlBody = serializeYamlMapping(data);
	if (yamlBody.length > 0) {
		try {
			const reparsed = yamlParser(yamlBody);
			if (!isPlainObject(reparsed) || !yamlValuesEqual(cloneYamlValue(reparsed), data)) {
				return {
					content: markdown,
					changed: false,
					error: 'Serialized YAML failed round-trip verification; write aborted.',
				};
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Serialized YAML failed verification.';
			return { content: markdown, changed: false, error: message };
		}
	}
	const rebuiltNormalized =
		yamlBody.length > 0
			? `---\n${yamlBody}\n---\n${parsed.split.body}`
			: parsed.split.body;
	const withEnding = parsed.split.lineEnding === '\r\n' ? rebuiltNormalized.replace(/\n/g, '\r\n') : rebuiltNormalized;
	const finalContent = parsed.split.hasBom ? `\uFEFF${withEnding}` : withEnding;
	return { content: finalContent, changed: true, error: null };
}

/**
 * Core planner for single-note free nested edits and Pro dot-path projection / reverse-sync batches.
 * Deterministic and pure — used by golden vectors, dry-run diff preview, and batch execution.
 */
export function planNestedYaml(
	notes: readonly NoteFrontmatterSnapshot[],
	request: NestedOperationRequest,
): NestedOperationPlan {
	if (request.mode === 'flatten' && !request.isPro) {
		return {
			mode: request.mode,
			requiresProReason: 'Dot-path projection and vault-wide batch flatten',
			changedCount: 0,
			skippedCount: 0,
			conflicts: [],
			rows: [],
		};
	}
	if (request.mode === 'reverse-sync' && !request.isPro) {
		return {
			mode: request.mode,
			requiresProReason: 'Reverse-sync from flat Properties to nested YAML',
			changedCount: 0,
			skippedCount: 0,
			conflicts: [],
			rows: [],
		};
	}

	if (request.mode === 'set-nested' || request.mode === 'delete-nested') {
		const path = request.dotPath ?? '';
		const parsedPath = parseDotPath(path);
		if (!parsedPath) {
			return {
				mode: request.mode,
				changedCount: 0,
				skippedCount: notes.length,
				conflicts: ['Invalid or unsafe nested path.'],
				rows: notes.map((n) => ({
					path: n.path,
					changed: false,
					skippedReason: 'Invalid or unsafe nested path.',
					diffs: [],
					nextFrontmatter: cloneYamlValue(n.frontmatter),
				})),
			};
		}

		const rows: PlannedNoteChange[] = [];
		const setConflicts: string[] = [];
		let changedCount = 0;
		let skippedCount = 0;

		for (const note of notes) {
			const next = cloneYamlValue(note.frontmatter);
			const before = getValueAtPath(next, path);
			let changed = false;
			if (request.mode === 'set-nested') {
				const blocker = findPathBlocker(next, path);
				if (blocker !== null) {
					const reason = `${note.path}: "${blocker}" is a non-object property and cannot be overwritten by "${path}".`;
					setConflicts.push(reason);
					skippedCount++;
					rows.push({
						path: note.path,
						changed: false,
						skippedReason: reason,
						diffs: [],
						nextFrontmatter: next,
					});
					continue;
				}
				changed = setValueAtPath(next, path, request.value, false);
			} else {
				changed = deleteValueAtPath(next, path, request.pruneEmptyParents ?? true);
			}
			const after = getValueAtPath(next, path);
			if (changed) {
				changedCount++;
				rows.push({
					path: note.path,
					changed: true,
					diffs: [{ path, before: before.found ? before.value : undefined, after: after.found ? after.value : undefined }],
					nextFrontmatter: next,
				});
			} else {
				skippedCount++;
				rows.push({
					path: note.path,
					changed: false,
					diffs: [],
					nextFrontmatter: next,
				});
			}
		}
		return { mode: request.mode, changedCount, skippedCount, conflicts: setConflicts, rows };
	}

	// Pro modes: flatten or reverse-sync
	const conflicts: string[] = [];
	const activeRules: ProjectionRule[] = [];
	for (const r of request.rules ?? []) {
		if (!r.enabled) continue;
		if (parseDotPath(r.sourcePath) === null) {
			conflicts.push(`Invalid source dot path "${r.sourcePath}".`);
			continue;
		}
		if (!isValidFlatPropertyKey(r.targetProperty)) {
			conflicts.push(`Invalid flat target property "${r.targetProperty}" (dots and reserved keys are not allowed).`);
			continue;
		}
		activeRules.push(r);
	}

	// Check duplicate targets in flatten mode or duplicate sources in reverse-sync mode and skip conflicting rules
	const conflictingTargets = new Set<string>();
	const conflictingSources = new Set<string>();
	if (request.mode === 'flatten') {
		const targets = new Map<string, string>();
		for (const rule of activeRules) {
			const prev = targets.get(rule.targetProperty);
			if (prev && prev !== rule.sourcePath) {
				conflicts.push(`Duplicate target property "${rule.targetProperty}" from "${prev}" and "${rule.sourcePath}".`);
				conflictingTargets.add(rule.targetProperty);
			} else {
				targets.set(rule.targetProperty, rule.sourcePath);
			}
		}
	} else {
		const sources = new Map<string, string>();
		for (const rule of activeRules) {
			const prev = sources.get(rule.sourcePath);
			if (prev && prev !== rule.targetProperty) {
				conflicts.push(`Duplicate source path "${rule.sourcePath}" from "${prev}" and "${rule.targetProperty}".`);
				conflictingSources.add(rule.sourcePath);
			} else {
				sources.set(rule.sourcePath, rule.targetProperty);
			}
		}
	}

	const runnableRules = activeRules.filter((r) =>
		request.mode === 'flatten' ? !conflictingTargets.has(r.targetProperty) : !conflictingSources.has(r.sourcePath),
	);

	const overwrite = request.overwriteExisting ?? false;
	const rows: PlannedNoteChange[] = [];
	let changedCount = 0;
	let skippedCount = 0;

	for (const note of notes) {
		const next = cloneYamlValue(note.frontmatter);
		const diffs: PropertyDiff[] = [];

		for (const rule of runnableRules) {
			if (request.mode === 'flatten') {
				const src = getValueAtPath(next, rule.sourcePath);
				if (!src.found || isPlainObject(src.value)) continue;
				const hasTarget = Object.prototype.hasOwnProperty.call(next, rule.targetProperty);
				const prevTarget = hasTarget ? next[rule.targetProperty] : undefined;
				if (hasTarget && !overwrite && !yamlValuesEqual(prevTarget, src.value)) {
					conflicts.push(`${note.path}: "${rule.targetProperty}" already exists (overwrite disabled).`);
					continue;
				}
				if (!hasTarget || !yamlValuesEqual(prevTarget, src.value)) {
					next[rule.targetProperty] = cloneYamlValue(src.value);
					diffs.push({ path: rule.targetProperty, before: prevTarget, after: next[rule.targetProperty] });
				}
			} else {
				if (!Object.prototype.hasOwnProperty.call(next, rule.targetProperty)) continue;
				const flatVal = next[rule.targetProperty];
				const blocker = findPathBlocker(next, rule.sourcePath);
				if (blocker !== null && !overwrite) {
					conflicts.push(`${note.path}: "${blocker}" is not an object (cannot write "${rule.sourcePath}" with overwrite disabled).`);
					continue;
				}
				const existingNested = getValueAtPath(next, rule.sourcePath);
				if (existingNested.found && !overwrite && !yamlValuesEqual(existingNested.value, flatVal)) {
					conflicts.push(`${note.path}: "${rule.sourcePath}" already exists (overwrite disabled).`);
					continue;
				}
				const blockerPrev = blocker !== null ? getValueAtPath(next, blocker).value : undefined;
				if (setValueAtPath(next, rule.sourcePath, flatVal, overwrite)) {
					if (blocker !== null) {
						diffs.push({
							path: blocker,
							before: blockerPrev,
							after: '(replaced with nested object)',
						});
					}
					diffs.push({
						path: rule.sourcePath,
						before: existingNested.found ? existingNested.value : undefined,
						after: cloneYamlValue(flatVal),
					});
				}
			}
		}

		if (diffs.length > 0) {
			changedCount++;
			rows.push({ path: note.path, changed: true, diffs, nextFrontmatter: next });
		} else {
			skippedCount++;
			rows.push({ path: note.path, changed: false, diffs: [], nextFrontmatter: next });
		}
	}

	return { mode: request.mode, changedCount, skippedCount, conflicts, rows };
}

/**
 * Projects flat target property names into a real Obsidian Bases .base YAML file's views[].order list
 * using the standard `note.<property>` Bases dialect, without duplicating existing columns.
 */
export function projectColumnsIntoBaseYaml(
	baseContent: string,
	targetProperties: readonly string[],
	yamlParser: (raw: string) => unknown,
	viewName?: string,
): BaseProjectionResult {
	const cleanedProps = [...new Set(targetProperties.map((p) => p.trim()).filter((p) => p.length > 0 && !FORBIDDEN_KEYS.has(p)))];
	if (cleanedProps.length === 0) {
		return { content: baseContent, addedColumns: [], changed: false, error: null };
	}

	let parsed: unknown;
	try {
		parsed = baseContent.trim().length === 0 ? {} : yamlParser(baseContent);
	} catch (err) {
		const message = err instanceof Error ? err.message : 'Invalid .base YAML.';
		return { content: baseContent, addedColumns: [], changed: false, error: message };
	}

	if (!isPlainObject(parsed)) {
		return { content: baseContent, addedColumns: [], changed: false, error: 'Base file root is not a YAML mapping.' };
	}

	const data = cloneYamlValue(parsed);
	let views: unknown[] = Array.isArray(data.views) ? data.views : [];
	if (views.length === 0) {
		views = [{ type: 'table', name: viewName ?? 'Table', order: ['file.name'] }];
		data.views = views;
	}

	const addedColumns: string[] = [];
	const addedSet = new Set<string>();

	for (const rawView of views) {
		if (!isPlainObject(rawView)) continue;
		if (viewName && rawView.name !== viewName) continue;
		const rawOrder: unknown[] | null = Array.isArray(rawView.order) ? rawView.order : null;
		const order: unknown[] = rawOrder ? [...rawOrder] : ['file.name'];
		const existing = new Set(order.filter((item): item is string => typeof item === 'string'));
		for (const prop of cleanedProps) {
			const col = prop.startsWith('note.') || prop.startsWith('file.') || prop.startsWith('formula.') ? prop : `note.${prop}`;
			if (!existing.has(col)) {
				order.push(col);
				existing.add(col);
				if (!addedSet.has(col)) {
					addedSet.add(col);
					addedColumns.push(col);
				}
			}
		}
		rawView.order = order;
	}

	if (addedColumns.length === 0) {
		return { content: baseContent, addedColumns: [], changed: false, error: null };
	}

	const lineEnding: '\n' | '\r\n' = baseContent.includes('\r\n') ? '\r\n' : '\n';
	const serialized = `${serializeYamlMapping(data)}\n`;
	const finalContent = lineEnding === '\r\n' ? serialized.replace(/\n/g, '\r\n') : serialized;
	return { content: finalContent, addedColumns, changed: true, error: null };
}

/** Appends a batch undo record to the stack, keeping at most maxSize entries. */
export function pushUndoRecord(
	stack: readonly UndoBatchRecord[],
	record: UndoBatchRecord,
	maxSize = MAX_UNDO_STACK,
): UndoBatchRecord[] {
	const limit = Math.max(1, Math.min(MAX_UNDO_STACK, Math.round(maxSize)));
	const next = [...stack, record];
	return next.length > limit ? next.slice(next.length - limit) : next;
}

/** Formats diffs for one planned note into concise human-readable lines. */
export function formatDiffLines(row: PlannedNoteChange): string[] {
	return row.diffs.map((d) => `${d.path}: ${formatDisplayValue(d.before)} -> ${formatDisplayValue(d.after)}`);
}
