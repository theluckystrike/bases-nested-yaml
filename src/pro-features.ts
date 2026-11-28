// The Pro features of this plugin, one line each. The "What Pro adds" window, the README Pro section and notemods.com
// use these lines word for word. Each gate is a text of the Pro check in src; tests/what-pro.test.ts checks it.
// No imports with code: tools and tests read this file as plain data.
import type { WhatProFeature } from './license/github-obsidian';

export const PRO_FEATURES: WhatProFeature[] = [
	{
		id: 'dot-path-projection',
		line: 'Flatten and project nested YAML paths into top-level Properties using dot-path mapping rules.',
		gate: { file: 'src/main.ts', text: "proNotice('Dot-path projection')" },
	},
	{
		id: 'base-column-projection',
		line: 'Add projected flat properties directly as columns in any .base file views list.',
		gate: { file: 'src/main.ts', text: "proNotice('Base column projection')" },
	},
	{
		id: 'vault-batch-dry-run',
		line: 'Run vault-wide batch projection with a dry-run diff preview and conflict checks before writing.',
		gate: { file: 'src/main.ts', text: "proNotice('Vault-wide batch projection')" },
	},
	{
		id: 'saved-profiles',
		line: 'Save and reuse named projection profiles with custom separators, prefixes, and rule sets.',
		gate: { file: 'src/main.ts', text: "proNotice('Saved projection profiles')" },
	},
	{
		id: 'reverse-sync-undo',
		line: 'Reverse-sync flat Properties back into nested YAML and revert batches from the undo stack.',
		gate: { file: 'src/main.ts', text: "proNotice('Reverse-sync and undo stack')" },
	},
];
