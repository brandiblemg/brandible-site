'use strict';

const { marked } = require('marked');
const { extractMarkdownLinks } = require('./blog-draft/markdown-links');

// Match the marked@4.3.0 defaults used by the post page CDN script.
marked.setOptions({
  gfm: true,
  breaks: false,
  headerIds: true,
  mangle: true
});

function renderMarkdown(markdown) {
  const source = String(markdown || '').replace(/\r\n/g, '\n');
  if (!source.trim()) return '';
  return marked.parse(source);
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'");
}

function htmlText(html) {
  return decodeHtml(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function stripInline(value) {
  return String(value || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function linkTarget(rawHref) {
  const href = String(rawHref || '').trim();
  const titled = href.match(/^(\S+)\s+/);
  return titled ? titled[1] : href;
}

function htmlHas(html, value) {
  if (!value) return true;
  if (html.includes(value)) return true;
  const escaped = String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return html.includes(escaped);
}

function visibleWords(value) {
  const text = stripInline(value);
  if (!text) return [];
  return text.split(/\s+/).filter(Boolean);
}

function prerenderGaps(markdown, html) {
  const source = String(markdown || '').replace(/\r\n/g, '\n');
  const rendered = String(html || '');
  const problems = [];

  if (source.trim() && !rendered.trim()) {
    problems.push('Prerender check failed: markdown body produced empty HTML.');
    return problems;
  }

  const text = htmlText(rendered).toLowerCase();
  const lines = source.split('\n');

  for (const line of lines) {
    const heading = line.match(/^(#{2,6})\s+(.+?)\s*$/);
    if (heading) {
      const level = heading[1].length;
      const label = stripInline(heading[2]);
      if (label && !new RegExp(`<h${level}\\b`, 'i').test(rendered)) {
        problems.push(`Prerender check failed: missing h${level} element for “${label}”.`);
      }
      if (label && !text.includes(label.toLowerCase())) {
        problems.push(`Prerender check failed: missing heading text “${label}”.`);
      }
    }

    const image = line.match(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/);
    if (image) {
      const alt = image[1];
      const src = image[2];
      if (src && !htmlHas(rendered, src)) {
        problems.push(`Prerender check failed: missing image src ${src}.`);
      }
      if (alt && !htmlHas(rendered, alt) && !text.includes(alt.toLowerCase())) {
        problems.push(`Prerender check failed: missing image alt “${alt}”.`);
      }
    }
  }

  for (const link of extractMarkdownLinks(source)) {
    const href = linkTarget(link.href);
    if (href && !htmlHas(rendered, href)) {
      problems.push(`Prerender check failed: missing link ${href}.`);
    }
  }

  const prose = lines
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !/^[-*]\s/.test(line) && !/^\d+\.\s/.test(line))
    .map(stripInline)
    .filter((line) => line.length > 40);
  if (prose.length && !/<p\b/i.test(rendered)) {
    problems.push('Prerender check failed: body paragraphs were not rendered.');
  }

  const sourceWords = visibleWords(source);
  const renderedWords = htmlText(rendered).split(/\s+/).filter(Boolean);
  if (sourceWords.length >= 40 && renderedWords.length < Math.floor(sourceWords.length * 0.6)) {
    problems.push(
      `Prerender check failed: rendered word count ${renderedWords.length} is far below the markdown word count ${sourceWords.length}.`
    );
  }

  return problems;
}

function prerenderProblems(markdown) {
  return prerenderGaps(markdown, renderMarkdown(markdown));
}

module.exports = {
  renderMarkdown,
  htmlText,
  prerenderGaps,
  prerenderProblems
};
