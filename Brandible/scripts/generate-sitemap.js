// Generate sitemap including blog posts.
// Static page lastmod follows the last commit that touched the source file,
// or today's date when that file has uncommitted edits.
// Blog lastmod uses frontmatter updated, then date, then the filename date.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { loadMarkdownPosts, postLastmod } = require('./blog-content');

const repoRoot = path.join(__dirname, '../..');
const postsDir = path.join(__dirname, '../blogs/posts');
const sitemapPath = path.join(__dirname, '../sitemap.xml');

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function sourceLastmod(relFromRepo, fallback) {
  try {
    const porcelain = execSync(`git status --porcelain -- ${relFromRepo}`, {
      cwd: repoRoot,
      encoding: 'utf8'
    }).trim();
    if (porcelain) return todayIso();

    const committed = execSync(`git log -1 --format=%cs -- ${relFromRepo}`, {
      cwd: repoRoot,
      encoding: 'utf8'
    }).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(committed)) return committed;
  } catch (error) {
    /* git history unavailable */
  }
  return fallback;
}

function locationPages() {
  const dir = path.join(__dirname, '../locations/towns');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const town = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (!town.slug) throw new Error(`Location file ${name} is missing slug`);
      return {
        loc: `https://www.brandiblemg.com/${town.slug}/`,
        file: `Brandible/${town.slug}/index.html`,
        priority: '0.7',
        changefreq: 'monthly'
      };
    });
}

const pages = [
  { loc: 'https://www.brandiblemg.com/', file: 'Brandible/index.html', priority: '1.0', changefreq: 'weekly' },
  { loc: 'https://www.brandiblemg.com/about/', file: 'Brandible/about/index.html', priority: '0.8', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/careers/', file: 'Brandible/careers/index.html', priority: '0.7', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/services/', file: 'Brandible/services/index.html', priority: '0.9', changefreq: 'weekly' },
  { loc: 'https://www.brandiblemg.com/services/web-design/', file: 'Brandible/services/web-design/index.html', priority: '0.8', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/services/digital-marketing/', file: 'Brandible/services/digital-marketing/index.html', priority: '0.8', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/services/branding/', file: 'Brandible/services/branding/index.html', priority: '0.8', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/services/media-management/', file: 'Brandible/services/media-management/index.html', priority: '0.8', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/services/ai/', file: 'Brandible/services/ai/index.html', priority: '0.8', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/portfolio/', file: 'Brandible/portfolio/index.html', priority: '0.8', changefreq: 'weekly' },
  { loc: 'https://www.brandiblemg.com/contact/', file: 'Brandible/contact/index.html', priority: '0.9', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/faqs/', file: 'Brandible/faqs/index.html', priority: '0.7', changefreq: 'monthly' },
  { loc: 'https://www.brandiblemg.com/blogs/', file: 'Brandible/blogs/index.html', priority: '0.8', changefreq: 'weekly' },
  { loc: 'https://www.brandiblemg.com/privacy/', file: 'Brandible/privacy/index.html', priority: '0.3', changefreq: 'yearly' },
  { loc: 'https://www.brandiblemg.com/terms/', file: 'Brandible/terms/index.html', priority: '0.3', changefreq: 'yearly' },
  { loc: 'https://www.brandiblemg.com/accessibility/', file: 'Brandible/accessibility/index.html', priority: '0.3', changefreq: 'yearly' },
  ...locationPages()
];

const baseUrls = pages.map((page) => ({
  loc: page.loc,
  priority: page.priority,
  changefreq: page.changefreq,
  lastmod: sourceLastmod(page.file, '2025-12-04')
}));

function collectBlogSitemapEntries(dir) {
  return loadMarkdownPosts(dir || postsDir)
    .filter((post) => post.published)
    .sort((a, b) => b.filename.localeCompare(a.filename))
    .map((post) => ({
      loc: `https://www.brandiblemg.com/blogs/${post.slug}/`,
      priority: '0.7',
      changefreq: 'monthly',
      lastmod: postLastmod(post.frontmatter, post.filename)
    }));
}

let blogPosts = [];
try {
  blogPosts = collectBlogSitemapEntries(postsDir);
} catch (error) {
  console.warn('Warning: Could not read blog posts:', error.message);
}

const allUrls = [...baseUrls, ...blogPosts];

const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${allUrls.map(url => `  <url>
    <loc>${url.loc}</loc>
    <lastmod>${url.lastmod}</lastmod>
    <changefreq>${url.changefreq}</changefreq>
    <priority>${url.priority}</priority>
  </url>`).join('\n')}
</urlset>
`;

function writeSitemap() {
  fs.writeFileSync(sitemapPath, sitemapXml, 'utf8');
  console.log(`✅ Generated sitemap with ${allUrls.length} URLs (${blogPosts.length} blog posts)`);
}

if (require.main === module) {
  writeSitemap();
}

module.exports = {
  collectBlogSitemapEntries
};
