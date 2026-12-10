import * as React from 'react';
import { createHighlighterCore, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

// Add the languages you need. Each one loads the first time it is used.
const languages = {
  bash: () => import('shiki/langs/shellscript.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  dotenv: () => import('shiki/langs/dotenv.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
};

const aliases: Record<string, keyof typeof languages> = {
  js: 'javascript',
  md: 'markdown',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  shellscript: 'bash',
  ts: 'typescript',
  yml: 'yaml',
  zsh: 'bash',
  rs: 'rust',
};

let highlighter: Promise<HighlighterCore> | undefined;

function getHighlighter() {
  highlighter ??= createHighlighterCore({
    themes: [
      import('shiki/themes/github-light-high-contrast.mjs'),
      import('shiki/themes/github-dark-high-contrast.mjs'),
    ],
    langs: [],
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });

  return highlighter.catch((error) => {
    highlighter = undefined;
    throw error;
  });
}

export function normalizeSyntaxLanguage(language: string) {
  const name = language.toLowerCase();

  if (Object.hasOwn(languages, name)) {
    return name as keyof typeof languages;
  }

  return Object.hasOwn(aliases, name) ? aliases[name] : null;
}

// Loads a language and returns a highlighter for it, or null for a language
// that is not listed.
async function loadHighlighter(language: string) {
  const lang = normalizeSyntaxLanguage(language);

  if (!lang) {
    return null;
  }

  const shiki = await getHighlighter();

  if (!shiki.getLoadedLanguages().includes(lang)) {
    await shiki.loadLanguage(languages[lang]);
  }

  return {
    highlight(code: string) {
      const tokens = shiki.codeToTokens(code, {
        lang,
        themes: { light: 'github-light-high-contrast', dark: 'github-dark-high-contrast' },
        defaultColor: false,
      }).tokens;

      return tokens.map((line) =>
        line.map((token, index) => (
          <span
            key={index}
            style={token.htmlStyle as React.CSSProperties}
            className="syntax-token"
          >
            {token.content}
          </span>
        )),
      );
    },
  };
}

// Returns one React node per line, or null for a language that is not listed.
export async function highlightCode(code: string, language: string) {
  const highlighter = await loadHighlighter(language);

  return highlighter ? highlighter.highlight(code) : null;
}

/** Explicit language wins; otherwise infer a bounded set from the filename. */
export function syntaxLanguage(path = '', language?: string) {
  if (language) return normalizeSyntaxLanguage(language);
  const name = path.split('/').at(-1)?.toLowerCase() ?? '';
  if (name === 'dockerfile' || name.startsWith('dockerfile.')) return 'dockerfile';
  if (name === '.env' || name.startsWith('.env.')) return 'dotenv';
  const extension = name.includes('.') ? name.split('.').at(-1)! : '';
  return normalizeSyntaxLanguage(extension);
}
