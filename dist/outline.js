const PATTERNS = {
    js: [
        /^\s*(export\s+)?(default\s+)?(declare\s+)?(abstract\s+)?(async\s+)?(function\*?|class|interface|type|enum|namespace)\s+[\w$]+/,
        /^\s*(export\s+)?(const|let|var)\s+[\w$]+\s*(:[^=]+)?=\s*(async\s+)?(\([^)]*\)|[\w$]+)\s*(:[^=]+)?=>/,
        /^\s*export\s+(const|let|var|default)\b/,
        /^\s+(public\s+|private\s+|protected\s+|static\s+|readonly\s+|async\s+|get\s+|set\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|return\b)[\w$]+\s*(<[^>]*>)?\([^)]*\)\s*(:\s*[^={]+)?\{\s*$/,
    ],
    py: [/^\s*(async\s+)?def\s+\w+/, /^\s*class\s+\w+/],
    go: [/^func\s+/, /^type\s+\w+/],
    rs: [/^\s*(pub(\([\w:]+\))?\s+)?(async\s+)?(fn|struct|enum|trait|impl|mod|type|const|static)\b/],
    java: [
        /^\s*(public|private|protected|internal|static|final|abstract|sealed|override|virtual|async|partial|\s)*(class|interface|enum|record|struct)\s+\w+/,
        /^\s*(public|private|protected|internal)\s+[\w<>\[\],.? ]+\s+\w+\s*\([^)]*\)?\s*(\{|=>|throws|$)/,
    ],
    php: [/^\s*(abstract\s+|final\s+)?(class|interface|trait)\s+\w+/, /^\s*(public\s+|private\s+|protected\s+|static\s+)*function\s+\w+/],
    rb: [/^\s*(def|class|module)\s+/],
    md: [/^#{1,6}\s+/],
    css: [/^[^\s@{][^{]*\{\s*$/, /^@media\b/],
    sql: [/^\s*(create|alter)\s+(table|view|index|function|procedure|trigger)\b/i],
};
const EXT = {
    ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", vue: "js", svelte: "js",
    py: "py", go: "go", rs: "rs",
    java: "java", kt: "java", cs: "java", scala: "java", swift: "java", dart: "java",
    php: "php", rb: "rb", md: "md", mdx: "md", css: "css", scss: "css", less: "css", sql: "sql",
};
export function languageFor(filePath) {
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
    return EXT[ext] ?? null;
}
export function guessLanguage(text) {
    if (/^\s*(def|class)\s+\w+.*:\s*$/m.test(text) && /^\s*(import|from)\s+\w+/m.test(text))
        return "py";
    if (/^\s*(import|export)\s.+from\s+['"]/m.test(text) || /\bfunction\s+\w+\s*\(/.test(text))
        return "js";
    if (/^package\s+\w+/m.test(text) && /^func\s/m.test(text))
        return "go";
    if (/^\s*(pub\s+)?fn\s+\w+/m.test(text))
        return "rs";
    if (/^#{1,6}\s/m.test(text))
        return "md";
    return null;
}
/**
 * Finds the declaration of `name` and returns its 1-based line range, including leading
 * comments/decorators. Uses indentation for Python/Ruby-like blocks, brace balance otherwise.
 */
export function findSymbol(text, name, lang, maxLines = 400) {
    const lines = text.split(/\r?\n/);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nameRe = new RegExp(`(^|[^\\w$])${escaped}([^\\w$]|$)`);
    const entries = outline(text, lang, 5000);
    let declIdx = -1;
    for (const e of entries) {
        const lineNo = Number(e.slice(1, e.indexOf(":")));
        if (nameRe.test(lines[lineNo - 1])) {
            declIdx = lineNo - 1;
            break;
        }
    }
    if (declIdx < 0) {
        const declRe = new RegExp(`\\b(function|class|def|fn|func|interface|type|enum|struct|trait|const|let|var)\\s+${escaped}\\b`);
        declIdx = lines.findIndex((l) => declRe.test(l));
    }
    if (declIdx < 0)
        return null;
    let start = declIdx;
    while (start > 0 && /^\s*(\/\/|\/\*|\*|#(?!!)|@|""")/.test(lines[start - 1]) && declIdx - start < 15)
        start--;
    const indentOf = (l) => l.match(/^\s*/)[0].length;
    const decl = lines[declIdx];
    let end = declIdx;
    if (lang === "py" || lang === "rb" || /:\s*(#.*)?$/.test(decl)) {
        const base = indentOf(decl);
        for (let i = declIdx + 1; i < lines.length && i - declIdx < maxLines; i++) {
            if (!lines[i].trim())
                continue;
            if (indentOf(lines[i]) <= base && !/^\s*(end\b|\)|\])/.test(lines[i]))
                break;
            end = i;
        }
        if (lang === "rb" && /^\s*end\b/.test(lines[end + 1] ?? ""))
            end++;
    }
    else {
        let depth = 0;
        let opened = false;
        for (let i = declIdx; i < lines.length && i - declIdx < maxLines; i++) {
            const code = lines[i].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "").replace(/\/\/.*$/, "");
            for (const ch of code) {
                if (ch === "{") {
                    depth++;
                    opened = true;
                }
                else if (ch === "}")
                    depth--;
            }
            end = i;
            if (opened && depth <= 0)
                break;
            if (!opened && /;\s*$/.test(code) && i - declIdx < 3)
                break;
        }
    }
    return { start: start + 1, end: end + 1 };
}
/** Returns "L<line>: <signature>" entries for top-level-ish declarations. */
export function outline(text, lang, maxEntries = 300) {
    const lines = text.split(/\r?\n/);
    const patterns = lang ? PATTERNS[lang] : undefined;
    const out = [];
    for (let i = 0; i < lines.length && out.length < maxEntries; i++) {
        const line = lines[i];
        if (!line.trim())
            continue;
        let match = false;
        if (patterns) {
            match = patterns.some((re) => re.test(line));
        }
        else {
            match = /^\S/.test(line) && !/^[}\])]|^(\/\/|#|\*|\/\*|--)/.test(line);
        }
        if (match)
            out.push(`L${i + 1}: ${line.trim().replace(/\s*\{\s*$/, "").slice(0, 160)}`);
    }
    return out;
}
