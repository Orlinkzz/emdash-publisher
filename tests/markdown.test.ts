import { describe, expect, test } from "bun:test";

import { excerptFrom, markdownToPortableText, stripMarkdown } from "../src/lib/markdown.js";

function texts(blocks: ReturnType<typeof markdownToPortableText>): string[] {
	return blocks.map((b) => b.children.map((c) => c.text).join(""));
}

describe("markdownToPortableText", () => {
	test("plain caption paragraphs", () => {
		const blocks = markdownToPortableText("Halo dunia.\n\nParagraf kedua di sini.");
		expect(blocks).toHaveLength(2);
		expect(blocks[0]?.style).toBe("normal");
		expect(texts(blocks)).toEqual(["Halo dunia.", "Paragraf kedua di sini."]);
	});

	test("headings, blockquote and lists", () => {
		const blocks = markdownToPortableText(
			["# Judul", "", "## Subjudul", "", "> Kutipan", "", "- satu", "- dua", "", "1. pertama", "2. kedua"].join("\n"),
		);
		expect(blocks.map((b) => b.style)).toEqual([
			"h1",
			"h2",
			"blockquote",
			"normal",
			"normal",
			"normal",
			"normal",
		]);
		expect(blocks[3]?.listItem).toBe("bullet");
		expect(blocks[5]?.listItem).toBe("number");
		expect(blocks[3]?.level).toBe(1);
	});

	test("bold, italic, code and links become marks and markDefs", () => {
		const [block] = markdownToPortableText(
			"Ini **tebal**, *miring*, `kode`, dan [tautan](https://senimankode.com).",
		);
		expect(block).toBeDefined();
		const spans = block?.children ?? [];
		expect(spans.find((s) => s.text === "tebal")?.marks).toContain("strong");
		expect(spans.find((s) => s.text === "miring")?.marks).toContain("em");
		expect(spans.find((s) => s.text === "kode")?.marks).toContain("code");
		const linkSpan = spans.find((s) => s.text === "tautan");
		expect(linkSpan).toBeDefined();
		const def = block?.markDefs.find((d) => linkSpan?.marks.includes(d._key));
		expect(def?._type).toBe("link");
		expect(def?.href).toBe("https://senimankode.com");
	});

	test("nested bold inside a link label keeps both marks", () => {
		const [block] = markdownToPortableText("[**penting**](https://example.com)");
		const span = block?.children[0];
		expect(span?.text).toBe("penting");
		expect(span?.marks).toContain("strong");
		expect(block?.markDefs).toHaveLength(1);
	});

	test("unsafe link schemes degrade to plain text", () => {
		const [block] = markdownToPortableText("[klik](javascript:alert(1))");
		expect(block?.markDefs).toHaveLength(0);
		expect(texts([block as never])).toEqual(["klik"]);
	});

	test("every block and span carries a unique _key", () => {
		const blocks = markdownToPortableText("# A\n\nB **c** d\n\n- e\n- f");
		const keys = blocks.flatMap((b) => [b._key, ...b.children.map((c) => c._key)]);
		expect(new Set(keys).size).toBe(keys.length);
	});

	test("empty input produces no blocks", () => {
		expect(markdownToPortableText("")).toEqual([]);
		expect(markdownToPortableText("\n\n  \n")).toEqual([]);
	});
});

describe("stripMarkdown / excerptFrom", () => {
	test("strips markers but keeps the words", () => {
		expect(stripMarkdown("# Judul\n\nIni **tebal** dan [tautan](https://x.test).")).toBe(
			"Judul\n\nIni tebal dan tautan.",
		);
	});

	test("excerpt truncates on a word boundary", () => {
		const long = "kata ".repeat(60).trim();
		const excerpt = excerptFrom(long, 50);
		expect(excerpt.length).toBeLessThanOrEqual(51);
		expect(excerpt.endsWith("…")).toBe(true);
	});

	test("short excerpt is returned unchanged", () => {
		expect(excerptFrom("Singkat saja.")).toBe("Singkat saja.");
	});
});
