// Generate sitemap including blog posts.
// Static page lastmod follows the last commit that touched the source file,
// or today's date when that file has uncommitted edits.
// Blog lastmod uses frontmatter updated, then date, then the filename date.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const repoRoot = path.join(__dirname, '../..');
const postsDir = path.join(__dirname, '../blogs/posts');
const sitemapPath = path.join(__dirname, '../sitemap.xml');

function parseFrontmatter(content) {
  const frontmatterRegex = /^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/;
  const match = content.match(frontmatterRegex);
  if (!match) {
    return { frontmatter: {}, body: content };
  }
  const frontmatterText = match[1];
  const frontmatter = {};
  let currentKey = null;
  frontmatterText.split('\n').forEach(line => {
    if (/^\s+\S/.test(line) && currentKey && typeof frontmatter[currentKey] === 'string') {
      const extra = line.trim();
      if (extra) {
        frontmatter[currentKey] = `${frontmatter[currentKey]} ${extra}`.replace(/\s+/g, ' ').trim();
      }
      return;
    }
    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      const key = line.substring(0, colonIndex).trim();
      let value = line.substring(colonIndex + 1).trim();
      currentKey = key;
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (value.startsWith('[') && value.endsWith(']')) {
        value = value.slice(1, -1).split(',').map(v => v.trim().replace(/['"]/g, ''));
      }
      if (value === 'true') value = true;
      else if (value === 'false') value = false;
      frontmatter[key] = value;
    } else {
      currentKey = null;
    }
  });
  return { frontmatter, body: match[2] };
}

function isDraftPost(frontmatter) {
  return frontmatter.draft === true;
}

function isoDay(value) {
  if (!value) return null;
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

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
  ...locationPages()
];

const baseUrls = pages.map((page) => ({
  loc: page.loc,
  priority: page.priority,
  changefreq: page.changefreq,
  lastmod: sourceLastmod(page.file, '2025-12-04')
}));

let blogPosts = [];
try {
  const indexPath = path.join(postsDir, 'index.json');
  if (fs.existsSync(indexPath)) {
    const postsIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));

    blogPosts = postsIndex
      .map(postFile => {
        const mdPath = path.join(postsDir, postFile);
        if (!fs.existsSync(mdPath)) return null;
        const content = fs.readFileSync(mdPath, 'utf8');
        const { frontmatter } = parseFrontmatter(content);
        if (isDraftPost(frontmatter)) return null;

        const dateMatch = postFile.match(/^(\d{4}-\d{2}-\d{2})-/);
        const filenameDay = dateMatch ? dateMatch[1] : '2025-12-04';
        const lastmod = isoDay(frontmatter.updated)
          || isoDay(frontmatter.updated_at)
          || isoDay(frontmatter.date_modified)
          || isoDay(frontmatter.date)
          || filenameDay;
        const slug = postFile.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace('.md', '');

        return {
          loc: `https://www.brandiblemg.com/blogs/${slug}/`,
          priority: '0.7',
          changefreq: 'monthly',
          lastmod
        };
      })
      .filter(Boolean);
  }
} catch (error) {
  console.warn('Warning: Could not read blog posts index:', error.message);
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

fs.writeFileSync(sitemapPath, sitemapXml, 'utf8');
console.log(`✅ Generated sitemap with ${allUrls.length} URLs (${blogPosts.length} blog posts)`);
