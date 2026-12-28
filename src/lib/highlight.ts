import type { HighlighterCore, LanguageRegistration } from "shiki/core";

type Lang = () => Promise<{ default: LanguageRegistration[] }>;

/** Languages load on first use, so the app only ships what a PR needs. */
const LANGS: Record<string, Lang> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  prisma: () => import("shiki/langs/prisma.mjs"),
  terraform: () => import("shiki/langs/terraform.mjs"),
};

const BY_EXT: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "jsonc",
  css: "css",
  scss: "scss",
  html: "html",
  vue: "vue",
  svelte: "svelte",
  md: "markdown",
  mdx: "markdown",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  rs: "rust",
  go: "go",
  py: "python",
  rb: "ruby",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  php: "php",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  xml: "xml",
  svg: "xml",
  prisma: "prisma",
  tf: "terraform",
};

export function langFor(path: string): string | null {
  const name = path.split("/").pop() ?? "";
  if (/^Dockerfile/.test(name)) return "dockerfile";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return BY_EXT[ext] ?? null;
}

let highlighter: Promise<HighlighterCore> | null = null;

/** The highlighter loads on first use, so the app starts without it. */
function get() {
  highlighter ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
    ]);
    return createHighlighterCore({
      themes: [import("shiki/themes/github-light.mjs"), import("shiki/themes/github-dark.mjs")],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    });
  })();
  return highlighter;
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Highlighted lines as small HTML strings, in the current light or dark
 * theme, or null when the language isn't supported. One element per line
 * with a few spans (neighbours of the same colour merged) is far lighter for
 * the page than a React element per token.
 */
export async function highlightLines(code: string, path: string): Promise<string[] | null> {
  const lang = langFor(path);
  if (!lang) return null;
  try {
    const h = await get();
    if (!h.getLoadedLanguages().includes(lang)) await h.loadLanguage((await LANGS[lang]()).default);
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const { tokens } = h.codeToTokens(code, { lang, theme: dark ? "github-dark" : "github-light" });
    return tokens.map((line) => {
      let html = "";
      let style = "";
      let text = "";
      const flush = () => {
        if (text) html += style ? `<span style="${style}">${escapeHtml(text)}</span>` : escapeHtml(text);
        text = "";
      };
      for (const t of line) {
        const fs = t.fontStyle ?? 0;
        const next = [
          t.color ? `color:${t.color}` : "",
          fs & 1 ? "font-style:italic" : "",
          fs & 2 ? "font-weight:600" : "",
        ]
          .filter(Boolean)
          .join(";");
        if (next !== style) {
          flush();
          style = next;
        }
        text += t.content;
      }
      flush();
      return html;
    });
  } catch {
    return null;
  }
}
