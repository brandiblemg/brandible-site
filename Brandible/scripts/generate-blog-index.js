'use strict';

const fs = require('fs');
const path = require('path');
const {
  escapeHtml,
  estimateReadTime,
  formatDisplayDate,
  loadMarkdownPosts,
  sortNewest,
  visibleImageUrl
} = require('./blog-content');

const postsDir = path.join(__dirname, '../blogs/posts');
const indexPath = path.join(postsDir, 'index.json');
const pagePath = path.join(__dirname, '../blogs/index.html');

const READ_ICON = `<svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path>
          </svg>`;

function listedPostFiles(dir) {
  return loadMarkdownPosts(dir)
    .filter((post) => post.published)
    .map((post) => post.filename)
    .sort()
    .reverse();
}

function cardMeta(post) {
  return [
    formatDisplayDate(post.frontmatter.date),
    post.frontmatter.category ? escapeHtml(post.frontmatter.category) : '',
    estimateReadTime(post.body)
  ]
    .filter(Boolean)
    .join(' · ');
}

function renderFeatured(post) {
  const title = escapeHtml(post.frontmatter.title);
  const excerpt = post.frontmatter.excerpt ? escapeHtml(post.frontmatter.excerpt) : '';
  const category = post.frontmatter.category ? escapeHtml(post.frontmatter.category) : '';
  const imgAlt = escapeHtml(
    post.frontmatter.featured_image_alt ||
      (post.frontmatter.title ? `Featured image for ${post.frontmatter.title}` : 'Blog post featured image')
  );
  const image = visibleImageUrl(post.frontmatter.featured_image);
  const media = image
    ? `<div class="blog-featured-media"><img src="${escapeHtml(image)}" alt="${imgAlt}" loading="lazy" decoding="async" width="960" height="540" /></div>`
    : `<div class="blog-featured-media blog-featured-media--fallback" aria-hidden="true"><span>${category || 'Blog'}</span></div>`;

  return `          <article class="blog-featured blog-post" data-category="${category}">
            ${media}
            <div class="blog-featured-body">
              <p class="blog-featured-label">Latest</p>
              <p class="blog-list-meta">${cardMeta(post)}</p>
              <h2 class="blog-featured-title">
                <a href="/blogs/${post.slug}/">${title}</a>
              </h2>
              ${excerpt ? `<p class="blog-featured-excerpt">${excerpt}</p>` : ''}
              <a href="/blogs/${post.slug}/" class="blog-list-read" aria-label="Read article: ${title}">
                Read article
                ${READ_ICON}
              </a>
            </div>
          </article>`;
}

function renderCard(post) {
  const title = escapeHtml(post.frontmatter.title);
  const excerpt = post.frontmatter.excerpt ? escapeHtml(post.frontmatter.excerpt) : '';
  const category = post.frontmatter.category ? escapeHtml(post.frontmatter.category) : '';
  const imgAlt = escapeHtml(
    post.frontmatter.featured_image_alt ||
      (post.frontmatter.title ? `Featured image for ${post.frontmatter.title}` : 'Blog post featured image')
  );
  const image = visibleImageUrl(post.frontmatter.featured_image);
  const thumb = image
    ? `<a href="/blogs/${post.slug}/" class="blog-list-thumb" tabindex="-1" aria-hidden="true">
              <img src="${escapeHtml(image)}" alt="${imgAlt}" loading="lazy" decoding="async" width="320" height="200" />
            </a>`
    : `<a href="/blogs/${post.slug}/" class="blog-list-thumb blog-list-thumb--fallback" tabindex="-1" aria-hidden="true">
              <span>${category || 'Blog'}</span>
            </a>`;

  return `          <article class="blog-post blog-list-item" data-category="${category}">
            ${thumb}
            <div class="blog-list-body">
              <p class="blog-list-meta">${cardMeta(post)}</p>
              <h2 class="blog-list-title">
                <a href="/blogs/${post.slug}/">${title}</a>
              </h2>
              ${excerpt ? `<p class="blog-list-excerpt">${excerpt}</p>` : ''}
              <a href="/blogs/${post.slug}/" class="blog-list-read" aria-label="Read: ${title}">
                Read
                ${READ_ICON}
              </a>
            </div>
          </article>`;
}

function renderIndexFragments(posts) {
  const published = sortNewest(posts.filter((post) => post.published));
  const featured = published[0];
  const rest = published.slice(1);
  return {
    featured: featured ? renderFeatured(featured) : '',
    list: rest.map(renderCard).join('\n\n')
  };
}

function applyIndexFragments(html, fragments) {
  if (!html.includes('<!-- BLOG_FEATURED_START -->') || !html.includes('<!-- BLOG_LIST_START -->')) {
    throw new Error('blogs/index.html is missing BLOG_FEATURED_START or BLOG_LIST_START markers.');
  }
  return html
    .replace(
      /<!-- BLOG_FEATURED_START -->[\s\S]*?<!-- BLOG_FEATURED_END -->/,
      `<!-- BLOG_FEATURED_START -->\n${fragments.featured}\n          <!-- BLOG_FEATURED_END -->`
    )
    .replace(
      /<!-- BLOG_LIST_START -->[\s\S]*?<!-- BLOG_LIST_END -->/,
      `<!-- BLOG_LIST_START -->\n${fragments.list}\n          <!-- BLOG_LIST_END -->`
    );
}

function generateBlogIndex(options = {}) {
  const dir = options.postsDir || postsDir;
  const posts = loadMarkdownPosts(dir);
  const mdFiles = listedPostFiles(dir);
  if (options.writeJson !== false && !options.postsDir) {
    fs.writeFileSync(options.indexPath || indexPath, `${JSON.stringify(mdFiles, null, 2)}\n`, 'utf8');
  }
  if (options.writePage !== false && !options.postsDir) {
    const target = options.pagePath || pagePath;
    const html = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, applyIndexFragments(html, renderIndexFragments(posts)), 'utf8');
  }
  return mdFiles;
}

if (require.main === module) {
  try {
    const mdFiles = generateBlogIndex();
    console.log(`Generated blog index with ${mdFiles.length} published posts:`);
    mdFiles.forEach((file) => console.log(`   - ${file}`));
  } catch (error) {
    console.error(`Error generating blog index: ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  listedPostFiles,
  generateBlogIndex,
  renderIndexFragments,
  applyIndexFragments
};
