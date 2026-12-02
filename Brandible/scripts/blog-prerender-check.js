'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { documentTitle } = require('../assets/js/blog-document-title');
const { loadMarkdownPosts, postLastmod } = require('./blog-content');
const { generateBlogPosts } = require('./generate-blog-posts');
const { applyIndexFragments, renderIndexFragments } = require('./generate-blog-index');
const { collectBlogSitemapEntries } = require('./generate-sitemap');
const { htmlText, prerenderGaps, prerenderProblems } = require('./blog-markdown');

const ROOT = path.join(__dirname, '..');
const POSTS_DIR = path.join(ROOT, 'blogs', 'posts');
const BLOGS_DIR = path.join(ROOT, 'blogs');
const SITEMAP_PATH = path.join(ROOT, 'sitemap.xml');

let failed = 0;

function assert(condition, message) {
  if (condition) return;
  failed += 1;
  console.error(`FAIL ${message}`);
}

function visibleWords(html) {
  const text = htmlText(html);
  return text ? text.split(/\s+/).filter(Boolean).length : 0;
}

function titleText(html) {
  const match = String(html).match(/<title>([^<]*)<\/title>/);
  return match ? match[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'") : '';
}

function metaContent(html, attr, key) {
  const pattern = new RegExp(`<meta ${attr}="${key}" content="([^"]*)"`, 'i');
  const match = String(html).match(pattern);
  return match ? match[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;/g, "'") : '';
}

function decodeAttr(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function h1Text(html) {
  const match = String(html).match(/<h1 id="blog-post-title"[^>]*>([^<]*)<\/h1>/);
  return match ? decodeAttr(match[1]) : '';
}

function schemaHeadline(html) {
  const match = String(html).match(
    /<script type="application\/ld\+json" data-schema="blog-posting">([\s\S]*?)<\/script>/
  );
  if (!match) return '';
  return JSON.parse(match[1]).headline || '';
}

function writeFixture(dir) {
  const filename = '2026-12-02-a-new-post-about-local-websites.md';
  const body = [
    'A local website has to answer what you do before a visitor will call.',
    '',
    '## What the page has to show',
    '',
    'The first screen should say the service and the town. Read the [web design service](/services/web-design/) if the homepage does not.',
    '',
    '![A sample photo of a storefront](/assets/blog-images/a-new-post-inline.webp)',
    '',
    '## What to check next',
    '',
    'Call the number on the page and confirm it matches the one customers already use.'
  ].join('\n');
  const markdown = `---
draft: false
title: "A New Post About Local Websites"
slug: "a-new-post-about-local-websites"
date: 2026-12-02T15:00:00.000Z
updated: 2026-12-02T16:00:00.000Z
author: "Brandible Team"
meta_title: "A New Post About Local Websites and Search"
meta_description: "A fixture post used to prove the build writes the full article into static HTML for crawlers."
excerpt: "This fixture proves a newly published post is prerendered with its headings, links, and image."
category: "Web Design"
featured_image: /assets/blog-images/a-new-post.webp
featured_image_alt: "A navy workbench with an orange measuring square."
tags: ["websites", "seo"]
---

${body}
`;
  fs.writeFileSync(path.join(dir, filename), markdown, 'utf8');
  return { filename, body, markdown };
}

function checkNewPostPrerender() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brandible-prerender-'));
  const postsDir = path.join(tempRoot, 'posts');
  const outDir = path.join(tempRoot, 'blogs');
  fs.mkdirSync(postsDir, { recursive: true });
  const fixture = writeFixture(postsDir);
  const generated = generateBlogPosts({
    postsDir,
    outputDir: outDir,
    templatePath: path.join(BLOGS_DIR, 'post.html')
  });
  assert(generated.length === 1, `new published post should emit one HTML file, got ${generated.length}`);

  const htmlPath = path.join(outDir, 'a-new-post-about-local-websites', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert(html.includes('data-prerendered="true"'), 'new post HTML should be marked prerendered');
  assert(/<h2\b[^>]*>[\s\S]*What the page has to show/.test(html), 'new post HTML should include the h2');
  assert(/<h2\b[^>]*>[\s\S]*What to check next/.test(html), 'new post HTML should include the second h2');
  assert(html.includes('<p>'), 'new post HTML should include paragraphs');
  assert(
    html.includes('alt="A sample photo of a storefront"') ||
      html.includes('alt="A sample photo of a storefront"'.replace(/"/g, '&quot;')),
    'new post HTML should include the markdown image alt text'
  );
  assert(
    html.includes('src="/assets/blog-images/a-new-post-inline.webp"'),
    'new post HTML should include the markdown image source'
  );
  assert(
    html.includes('alt="A navy workbench with an orange measuring square."'),
    'new post HTML should include the featured image alt text'
  );
  assert(html.includes('href="/services/web-design/"'), 'new post HTML should include the body link');
  assert(visibleWords(html) > 180, `new post raw HTML should be more than a shell, got ${visibleWords(html)} words`);

  const title = titleText(html);
  const expected = documentTitle('A New Post About Local Websites and Search');
  assert(h1Text(html) === 'A New Post About Local Websites', 'H1 should stay the full article title');
  assert(title === expected, `new post title should be ${expected}, got ${title}`);
  assert(metaContent(html, 'property', 'og:title') === title, 'og:title should match the document title');
  assert(metaContent(html, 'name', 'twitter:title') === title, 'twitter:title should match the document title');
  assert(schemaHeadline(html) === title, 'BlogPosting headline should match the document title');
  assert(prerenderProblems(fixture.body).length === 0, 'validator prerender check should pass the new post body');

  const shell = '<div id="blog-post-content"><p class="text-slate-500">Loading post...</p></div>';
  assert(
    prerenderGaps(fixture.body, shell).length > 0,
    'prerender check should fail when the HTML is only the loading shell'
  );

  const updated = loadMarkdownPosts(postsDir)[0];
  const entries = collectBlogSitemapEntries(postsDir);
  assert(entries.length === 1, 'sitemap collector should include the new published post');
  assert(
    entries[0].loc === 'https://www.brandiblemg.com/blogs/a-new-post-about-local-websites/',
    `unexpected sitemap loc ${entries[0] && entries[0].loc}`
  );
  assert(entries[0].lastmod === '2026-12-02', `new post lastmod should follow updated, got ${entries[0].lastmod}`);
  assert(entries[0].lastmod === postLastmod(updated.frontmatter, updated.filename), 'lastmod helper should match the sitemap entry');

  const indexHtml = applyIndexFragments(
    '<div id="blog-featured"><!-- BLOG_FEATURED_START --><!-- BLOG_FEATURED_END --></div><div id="static-blog-posts"><!-- BLOG_LIST_START --><!-- BLOG_LIST_END --></div>',
    renderIndexFragments(loadMarkdownPosts(postsDir))
  );
  assert(
    indexHtml.includes('href="/blogs/a-new-post-about-local-websites/"'),
    'generated index should link the new post'
  );

  fs.rmSync(tempRoot, { recursive: true, force: true });
}

function checkPublishedSite() {
  const posts = loadMarkdownPosts(POSTS_DIR);
  const published = posts.filter((post) => post.published);
  const drafts = posts.filter((post) => !post.published);
  assert(published.length >= 11, `expected every published post, found ${published.length}`);

  const indexHtml = fs.readFileSync(path.join(BLOGS_DIR, 'index.html'), 'utf8');
  for (const post of published) {
    assert(
      indexHtml.includes(`href="/blogs/${post.slug}/"`),
      `blog index should link /blogs/${post.slug}/`
    );
    const htmlPath = path.join(BLOGS_DIR, post.slug, 'index.html');
    assert(fs.existsSync(htmlPath), `missing generated HTML for ${post.slug}`);
    const html = fs.readFileSync(htmlPath, 'utf8');
    const gaps = prerenderGaps(post.body, html);
    assert(gaps.length === 0, `${post.slug} prerender gaps: ${gaps.join(' | ')}`);
    const title = titleText(html);
    const expected = documentTitle(post.frontmatter.meta_title || post.frontmatter.title);
    assert(title === expected, `${post.slug} title ${title} !== ${expected}`);
    assert(title.endsWith(' | Brandible'), `${post.slug} title should end with | Brandible`);
    assert(!/Brandible Marketing Group<\/title>/.test(html), `${post.slug} title still uses the long brand ending`);
    assert(title.length <= 60, `${post.slug} title is ${title.length} characters`);
    assert(metaContent(html, 'property', 'og:title') === title, `${post.slug} og:title drifted from the title`);
    assert(metaContent(html, 'name', 'twitter:title') === title, `${post.slug} twitter:title drifted from the title`);
    assert(schemaHeadline(html) === title, `${post.slug} BlogPosting headline drifted from the title`);
    assert(h1Text(html) === post.frontmatter.title, `${post.slug} H1 should remain the article title`);
    assert(prerenderProblems(post.body).length === 0, `${post.slug} body failed the validator prerender check`);
  }

  for (const post of drafts) {
    assert(!indexHtml.includes(`href="/blogs/${post.slug}/"`), `draft ${post.slug} should not be on the index`);
    assert(!fs.existsSync(path.join(BLOGS_DIR, post.slug, 'index.html')), `draft ${post.slug} should not have public HTML`);
  }

  const sitemap = fs.readFileSync(SITEMAP_PATH, 'utf8');
  const entries = collectBlogSitemapEntries(POSTS_DIR);
  assert(entries.length === published.length, 'sitemap collector dropped a published post');
  for (const entry of entries) {
    assert(sitemap.includes(`<loc>${entry.loc}</loc>`), `sitemap missing ${entry.loc}`);
    const at = sitemap.indexOf(`<loc>${entry.loc}</loc>`);
    const block = sitemap.slice(at, at + 220);
    assert(block.includes(`<lastmod>${entry.lastmod}</lastmod>`), `${entry.loc} lastmod should be ${entry.lastmod}`);
  }
  for (const post of drafts) {
    assert(
      !sitemap.includes(`https://www.brandiblemg.com/blogs/${post.slug}/`),
      `sitemap includes draft ${post.slug}`
    );
  }
}

checkNewPostPrerender();
checkPublishedSite();

if (failed) {
  console.error(`\n${failed} prerender check(s) failed.`);
  process.exit(1);
}
console.log('Blog prerender checks passed.');
