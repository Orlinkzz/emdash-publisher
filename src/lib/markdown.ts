/**
 * Minimal Markdown / plain-text → Portable Text conversion.
 *
 * Client captions are plain text or simple Markdown, so this covers
 * paragraphs, headings, blockquotes, bullet/numbered lists, bold, italic,
 * inline code and links — the shapes EmDash's own Portable Text renderer
 * understands (`style: "h1".."h6" | "normal" | "blockquote"`,
 * `listItem: "bullet" | "number"`, marks `strong` / `em` / `code`, and
 * link markDefs). Anything else is kept as literal text.
 *
 * Pure module: deterministic keys, no host APIs, unit-testable.
 */

export interface PortableTextSpan {
	_type: "span";
	_key: string;
	text: string;
	marks: string[];
}

export interface PortableTextMarkDef {
	_key: string;
	_type: "link";
	href: string;
}

export interface PortableTextBlock {
	_type: "block";
	_key: string;
	style: string;
	listItem?: "bullet" | "number";
	level?: number;
	markDefs: PortableTextMarkDef[];
	children: PortableTextSpan[];
}

interface InlineResult {
	spans: Array<{ text: string; marks: string[] }>;
	markDefs: PortableTextMarkDef[];
}

let keyCounter = 0;
function nextKey(prefix: string): string {
	keyCounter += 1;
	return `${prefix}${keyCounter.toString(36)}`;
}

/**
 * Parse inline Markdown. Recursive descent over the small grammar:
 * `**bold**`, `__bold__`, `*italic*`, `_italic_`, `` `code` ``,
 * `[label](href)`, `![alt](src)` (kept as its alt text).
 */
function parseInline(text: string, activeMarks: string[] = []): InlineResult {
	const spans: InlineResult["spans"] = [];
	const markDefs: PortableTextMarkDef[] = [];
	let buffer = "";

	const flush = () => {
		if (buffer.length > 0) {
			spans.push({ text: buffer, marks: [...activeMarks] });
			buffer = "";
		}
	};
	const absorb = (inner: InlineResult) => {
		flush();
		spans.push(...inner.spans);
		markDefs.push(...inner.markDefs);
	};

	let i = 0;
	while (i < text.length) {
		const rest = text.slice(i);

		// Inline code — content is literal.
		const code = /^`([^`]+)`/.exec(rest);
		if (code?.[1] !== undefined) {
			flush();
			spans.push({ text: code[1], marks: [...activeMarks, "code"] });
			i += code[0].length;
			continue;
		}

		// Image — keep the alt text only; featured images travel separately.
		const image = /^!\[([^\]]*)\]\([^()\s]*(?:\([^()]*\)[^()\s]*)*\)/.exec(rest);
		if (image) {
			buffer += image[1] ?? "";
			i += image[0].length;
			continue;
		}

		// Link.
		const link = /^\[([^\]]+)\]\(([^()\s]+(?:\([^()]*\)[^()\s]*)*)(?:\s+"[^"]*")?\)/.exec(rest);
		if (link?.[1] !== undefined && link[2] !== undefined) {
			const href = link[2];
			if (/^(https?:|mailto:|\/|#)/i.test(href)) {
				const key = nextKey("l");
				markDefs.push({ _key: key, _type: "link", href });
				absorb(parseInline(link[1], [...activeMarks, key]));
			} else {
				// Unsafe/unknown scheme: keep the visible label as plain text.
				absorb(parseInline(link[1], activeMarks));
			}
			i += link[0].length;
			continue;
		}

		// Bold + italic, bold, italic (longest marker first).
		const strongEm = /^(\*\*\*|___)(.+?)\1/.exec(rest);
		if (strongEm?.[2] !== undefined) {
			absorb(parseInline(strongEm[2], [...activeMarks, "strong", "em"]));
			i += strongEm[0].length;
			continue;
		}
		const strong = /^(\*\*|__)(.+?)\1/.exec(rest);
		if (strong?.[2] !== undefined) {
			absorb(parseInline(strong[2], [...activeMarks, "strong"]));
			i += strong[0].length;
			continue;
		}
		const em = /^(\*|_)([^*_]+?)\1/.exec(rest);
		if (em?.[2] !== undefined) {
			absorb(parseInline(em[2], [...activeMarks, "em"]));
			i += em[0].length;
			continue;
		}

		buffer += text[i];
		i += 1;
	}
	flush();
	return { spans, markDefs };
}

function makeBlock(
	text: string,
	style: string,
	list?: { listItem: "bullet" | "number"; level: number },
): PortableTextBlock {
	const { spans, markDefs } = parseInline(text);
	const children: PortableTextSpan[] = (spans.length > 0 ? spans : [{ text: "", marks: [] }]).map(
		(span) => ({ _type: "span", _key: nextKey("s"), text: span.text, marks: span.marks }),
	);
	const block: PortableTextBlock = {
		_type: "block",
		_key: nextKey("b"),
		style,
		markDefs,
		children,
	};
	if (list) {
		block.listItem = list.listItem;
		block.level = list.level;
	}
	return block;
}

/** Convert plain text / simple Markdown into Portable Text blocks. */
export function markdownToPortableText(markdown: string): PortableTextBlock[] {
	keyCounter = 0;
	const blocks: PortableTextBlock[] = [];
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");

	let paragraph: string[] = [];
	const flushParagraph = () => {
		const text = paragraph.join("\n").trim();
		paragraph = [];
		if (text.length > 0) blocks.push(makeBlock(text, "normal"));
	};

	for (const line of lines) {
		const trimmed = line.trim();

		if (trimmed === "") {
			flushParagraph();
			continue;
		}
		// Horizontal rule: no Portable Text equivalent in this subset.
		if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
			flushParagraph();
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
		if (heading?.[1] !== undefined && heading[2] !== undefined) {
			flushParagraph();
			blocks.push(makeBlock(heading[2].trim(), `h${heading[1].length}`));
			continue;
		}
		const quote = /^>\s?(.*)$/.exec(trimmed);
		if (quote?.[1] !== undefined) {
			flushParagraph();
			if (quote[1].trim().length > 0) blocks.push(makeBlock(quote[1].trim(), "blockquote"));
			continue;
		}
		const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
		if (bullet?.[2] !== undefined) {
			flushParagraph();
			const level = Math.min(4, Math.floor((bullet[1]?.length ?? 0) / 2) + 1);
			blocks.push(makeBlock(bullet[2].trim(), "normal", { listItem: "bullet", level }));
			continue;
		}
		const numbered = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
		if (numbered?.[2] !== undefined) {
			flushParagraph();
			const level = Math.min(4, Math.floor((numbered[1]?.length ?? 0) / 2) + 1);
			blocks.push(makeBlock(numbered[2].trim(), "normal", { listItem: "number", level }));
			continue;
		}
		paragraph.push(line.trim());
	}
	flushParagraph();
	return blocks;
}

/** Strip Markdown markers, for excerpts and plain-text fields. */
export function stripMarkdown(markdown: string): string {
	return markdown
		.replace(/\r\n?/g, "\n")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^>\s?/gm, "")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(/^\s*\d+[.)]\s+/gm, "")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*\*|___)(.+?)\1/g, "$2")
		.replace(/(\*\*|__)(.+?)\1/g, "$2")
		.replace(/(\*|_)([^*_]+?)\1/g, "$2")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** First chunk of the body as a plain-text excerpt. */
export function excerptFrom(markdown: string, maxLength = 160): string {
	const plain = stripMarkdown(markdown).replace(/\s+/g, " ").trim();
	if (plain.length <= maxLength) return plain;
	const cut = plain.slice(0, maxLength);
	const lastSpace = cut.lastIndexOf(" ");
	return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}
