#!/usr/bin/env node
/**
 * Turn `wiki/*.md` into a Jekyll site for GitHub Pages.
 *
 * The wiki pages use GitHub's `[[Page]]` syntax, which is not markdown and not
 * understood by Jekyll, so links are rewritten to `Page.html` here. `Home.md`
 * is also written as `index.md` so the site has a landing page.
 *
 * Usage: node scripts/wiki-site.mjs [srcDir] [outDir]
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** `[[Page]]` / `[[Page|label]]` → markdown links to the rendered page. */
export function rewriteWikiLinks(markdown) {
	return markdown
		.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, (_match, page, label) => `[${label}](${page.trim().replace(/\s+/g, "-")}.html)`)
		.replace(/\[\[([^\]]+)\]\]/g, (_match, page) => {
			const clean = page.trim();
			return `[${clean}](${clean.replace(/\s+/g, "-")}.html)`;
		});
}

const SITE_CONFIG = `title: pi-orchestra
description: Orchestrate pi worker agents from one session — runs, tasks, dispatches, wake-ups and gates.
theme: jekyll-theme-primer
markdown: GFM
`;

export function buildWikiSite(srcDir, outDir) {
	const pages = readdirSync(srcDir).filter((name) => name.endsWith(".md"));
	if (pages.length === 0) throw new Error(`no markdown pages in ${srcDir}`);
	mkdirSync(outDir, { recursive: true });

	for (const page of pages) {
		const markdown = rewriteWikiLinks(readFileSync(join(srcDir, page), "utf8"));
		writeFileSync(join(outDir, page), markdown);
		if (page === "Home.md") writeFileSync(join(outDir, "index.md"), markdown);
	}
	writeFileSync(join(outDir, "_config.yml"), SITE_CONFIG);
	return pages;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (invokedDirectly) {
	const src = process.argv[2] ?? "wiki";
	const out = process.argv[3] ?? "site";
	if (!existsSync(src)) {
		console.error(`wiki site: ${src} does not exist`);
		process.exit(1);
	}
	const pages = buildWikiSite(src, out);
	console.log(`wiki site: ${pages.length} page(s) → ${out} (index.md from Home.md)`);
}
