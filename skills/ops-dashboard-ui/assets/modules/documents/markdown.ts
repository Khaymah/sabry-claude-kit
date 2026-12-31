import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Marked, type Tokens } from 'marked';
import i18n from '@/i18n';
import { directionOf } from '@/lib/direction';
import { leftOut } from './leftOut';

for (const [name, language] of Object.entries({ bash, css, diff, go, ini, javascript, json, markdown, python, sql, typescript, xml, yaml })) hljs.registerLanguage(name, language);

const ALIASES: Record<string, string> = {
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python', yml: 'yaml', toml: 'ini', env: 'ini', conf: 'ini',
  html: 'xml', svg: 'xml', md: 'markdown', patch: 'diff', golang: 'go',
};

function languageOf(name: string): string | null {
  const key = name.trim().toLowerCase();
  const resolved = Object.hasOwn(ALIASES, key) ? ALIASES[key]! : key === 'jsonl' ? 'json' : key;
  return /^[a-z0-9+#-]{1,20}$/.test(resolved) && hljs.getLanguage(resolved) ? resolved : null;
}

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function highlight(code: string, language: string): string {
  const resolved = languageOf(language);
  if (!resolved) return escape(code);
  return hljs.highlight(code, { language: resolved, ignoreIllegals: true }).value;
}

const SAFE_HREF = /^(https?:\/\/|mailto:|#)/i;
const EXTERNAL_HREF = /^(https?:\/\/|mailto:)/i;
const OWN_CLASS = /^(code-block|code-lang|link-host|task|done|hljs|hljs-[\w-]+|[a-z]+_{1,2}|language-[\w+#-]+)$/;

function hostOf(href: string): string | null {
  if (!/^https?:\/\//i.test(href)) return null;
  try {
    return new URL(href).host;
  } catch {
    return null;
  }
}

function anchor(href: string, title: string | null | undefined, text: string): string {
  const name = /[\p{L}\p{N}]/u.test(text.replace(/<[^>]*>|&#?\w+;/g, '')) ? text : `${text}${escape(href)}`;
  if (href.startsWith('#')) return `<a href="${escape(href)}">${name}</a>`;
  const host = hostOf(href);
  return `<a href="${escape(href)}" title="${escape(title || href)}">${name}</a>${host ? `<span class="link-host">${escape(host)}</span>` : ''}`;
}

const renderer = new Marked({ gfm: true, breaks: false }).use({
  renderer: {
    text(token: Tokens.Text | Tokens.Escape) {
      if (!('escaped' in token) || !token.escaped || ('tokens' in token && token.tokens)) return false;
      return token.text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escape(text);
    },
    code({ text, lang }: Tokens.Code) {
      const language = (lang ?? '').split(/\s/)[0] ?? '';
      const label = language ? `<span class="code-lang">${escape(language)}</span>` : '';
      return `<div class="code-block" dir="ltr">${label}<pre><code class="hljs">${highlight(text, language)}</code></pre></div>`;
    },
    link({ href, title, tokens }: Tokens.Link) {
      const text = this.parser.parseInline(tokens);
      return SAFE_HREF.test(href) ? anchor(href, title, text) : text;
    },
    checkbox({ checked }: Tokens.Checkbox) {
      return `<span class="task${checked ? ' done' : ''}"></span>`;
    },
    image({ href, title, text }: Tokens.Image) {
      return SAFE_HREF.test(href) ? anchor(href, title, escape(i18n.t('documents.image', { name: text || href }))) : escape(text);
    },
  },
});

const purify = DOMPurify(window);

purify.addHook('afterSanitizeAttributes', (node) => {
  if (node.hasAttribute('class')) {
    const kept = [...node.classList].filter((name) => OWN_CLASS.test(name));
    if (kept.length) node.setAttribute('class', kept.join(' '));
    else node.removeAttribute('class');
  }
  if (node.tagName === 'A' && EXTERNAL_HREF.test(node.getAttribute('href') ?? '')) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer nofollow');
  }
  if (/^(P|LI|H[1-6]|BLOCKQUOTE|TD|TH)$/.test(node.tagName)) node.setAttribute('dir', directionOf(node.textContent ?? ''));
});

const shownPart = (href: string, whole: boolean) => (whole ? href : hostOf(href) ? new URL(href).origin : '');

function wordsShown(node: Node, whole: boolean): string[] {
  if (!(node instanceof Element)) return [node.textContent ?? ''];
  if (node.classList.contains('link-host')) return [];
  if (node.tagName === 'CODE') return [node.textContent ?? ''];
  const inside = [...node.childNodes].flatMap((child) => wordsShown(child, whole));
  const href = node.tagName === 'A' ? (node.getAttribute('href') ?? '') : '';
  return href && !(node.textContent ?? '').includes(href) ? [...inside, shownPart(href, whole)] : inside;
}

function withoutEntities(source: string): string {
  const box = document.createElement('textarea');
  return source.replace(/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/gi, (entity) => {
    box.innerHTML = entity;
    return box.value;
  });
}

export function hidesText(source: string, addresses: 'whole' | 'site'): boolean {
  const page = new DOMParser().parseFromString(renderMarkdown(source), 'text/html');
  return leftOut(withoutEntities(source), wordsShown(page.body, addresses === 'whole').join(' '));
}

export function renderMarkdown(source: string): string {
  let html: string;
  try {
    html = renderer.parse(source, { async: false }) as string;
  } catch {
    return `<pre>${escape(source)}</pre>`;
  }
  return purify.sanitize(html, {
    ALLOWED_TAGS: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'span', 'div', 'a', 'strong', 'em', 'del', 's', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href', 'title', 'target', 'rel', 'class', 'dir', 'type', 'checked', 'disabled', 'align', 'start'],
    ALLOWED_URI_REGEXP: SAFE_HREF,
    ADD_URI_SAFE_ATTR: ['dir', 'align', 'start'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}
