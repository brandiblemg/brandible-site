// Generate static HTML files for blog posts with correct meta tags and article body.
// Markdown in blogs/posts remains the source of truth. Netlify runs this during build.
const fs = require('fs');
const path = require('path');
const { documentTitle } = require('../assets/js/blog-document-title');
const {
  escapeHtml,
  estimateReadTime,
  formatDisplayDate,
  generateSlug,
  isDraftPost,
  loadMarkdownPosts,
  sortNewest,
  visibleImageUrl
} = require('./blog-content');
const { prerenderProblems, renderMarkdown } = require('./blog-markdown');

const postsDir = path.join(__dirname, '../blogs/posts');
const outputDir = path.join(__dirname, '../blogs');

function toIso8601Date(value) {
  if (!value) return new Date().toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function countWords(markdownBody) {
  if (!markdownBody || !String(markdownBody).trim()) return undefined;
  const n = String(markdownBody).trim().split(/\s+/).length;
  return n > 0 ? n : undefined;
}

/** Related service URLs for topic clusters — keep in sync with getRelatedServices() in blog-post-renderer.js */
const CATEGORY_SERVICE = {
  Marketing: {
    name: 'Digital Marketing',
    url: '/services/digital-marketing/',
    description: 'Data-driven SEO, ads, and growth strategy for local businesses.'
  },
  'Web Design': {
    name: 'Web Design & Development',
    url: '/services/web-design/',
    description: 'Fast, conversion-focused websites that build trust with visitors.'
  },
  SEO: {
    name: 'Digital Marketing & SEO',
    url: '/services/digital-marketing/',
    description: 'Search visibility, content structure, and measurable growth.'
  },
  'Social Media': {
    name: 'Media Management',
    url: '/services/media-management/',
    description: 'Social content, creative, and channel management.'
  },
  'Business Tips': {
    name: 'Our Services',
    url: '/services/',
    description: 'Full-service marketing support for established local brands.'
  },
  'Case Studies': {
    name: 'Portfolio',
    url: '/portfolio/',
    description: 'Real client work and results from the Brandible team.'
  },
  Branding: {
    name: 'Branding & Identity',
    url: '/services/branding/',
    description: 'Logos, visual systems, and brand strategy.'
  }
};

const CATEGORY_EXTRA_SERVICE = {
  SEO: {
    name: 'Web Design & Development',
    url: '/services/web-design/',
    description: 'Technical SEO and site structure start with a solid website foundation.'
  },
  'Web Design': {
    name: 'Digital Marketing',
    url: '/services/digital-marketing/',
    description: 'Drive traffic to your site with search and paid campaigns.'
  },
  Marketing: {
    name: 'Branding & Identity',
    url: '/services/branding/',
    description: 'Align your look and message across every channel.'
  }
};

const TAG_TO_SERVICE = [
  ['website', CATEGORY_SERVICE['Web Design']],
  ['web design', CATEGORY_SERVICE['Web Design']],
  ['development', CATEGORY_SERVICE['Web Design']],
  ['seo', CATEGORY_SERVICE.SEO],
  ['marketing', CATEGORY_SERVICE.Marketing],
  ['advertising', CATEGORY_SERVICE.Marketing],
  ['social media', CATEGORY_SERVICE['Social Media']],
  ['branding', CATEGORY_SERVICE.Branding],
  ['brand', CATEGORY_SERVICE.Branding]
];

const DEFAULT_SERVICE_FALLBACKS = [
  CATEGORY_SERVICE['Web Design'],
  CATEGORY_SERVICE.SEO,
  CATEGORY_SERVICE.Branding
];

function collectRelatedServiceEntries(frontmatter, max = 3) {
  const entries = [];
  const seen = new Set();

  function push(svc) {
    if (!svc || !svc.url || seen.has(svc.url)) return;
    seen.add(svc.url);
    entries.push(svc);
  }

  const cat = frontmatter.category;
  if (cat && CATEGORY_SERVICE[cat]) {
    push(CATEGORY_SERVICE[cat]);
  }
  if (cat && CATEGORY_EXTRA_SERVICE[cat]) {
    push(CATEGORY_EXTRA_SERVICE[cat]);
  }

  if (frontmatter.tags && Array.isArray(frontmatter.tags)) {
    for (const tag of frontmatter.tags) {
      const lower = String(tag).toLowerCase();
      for (const [key, svc] of TAG_TO_SERVICE) {
        if (lower.includes(key)) {
          push(svc);
          if (entries.length >= max) return entries.slice(0, max);
        }
      }
    }
  }

  for (const svc of DEFAULT_SERVICE_FALLBACKS) {
    push(svc);
    if (entries.length >= max) break;
  }

  return entries.slice(0, max);
}

function buildStaticTopicClusterHtml() {
  return '';
}

function shareUrls(title, postUrl) {
  const encodedTitle = encodeURIComponent(title);
  const encodedUrl = encodeURIComponent(postUrl);
  const encodedText = encodeURIComponent(`${title} - Brandible Marketing Group`);
  return {
    facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`,
    linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`,
    email: `mailto:?subject=${encodedTitle}&body=${encodedText}%20${encodedUrl}`
  };
}

function buildRelatedServicesHtml(frontmatter) {
  return collectRelatedServiceEntries(frontmatter, 3)
    .map(
      (service) => `    <a href="${escapeHtml(service.url)}" class="blog-service-link">
      <span class="blog-service-name">${escapeHtml(service.name)}</span>
      <span class="blog-service-desc">${escapeHtml(service.description)}</span>
    </a>`
    )
    .join('\n');
}

function buildRelatedPostsHtml(post, publishedPosts) {
  const others = sortNewest(publishedPosts.filter((item) => item.slug !== post.slug)).slice(0, 2);
  if (!others.length) return '';
  return others
    .map((item) => {
      const title = escapeHtml(item.frontmatter.title);
      const excerpt = item.frontmatter.excerpt ? escapeHtml(item.frontmatter.excerpt) : '';
      const metaParts = [
        formatDisplayDate(item.frontmatter.date),
        item.frontmatter.category ? escapeHtml(item.frontmatter.category) : ''
      ].filter(Boolean);
      return `      <article class="blog-list-item blog-related-item">
        <p class="blog-list-meta">${metaParts.join(' · ')}</p>
        <h4 class="blog-list-title">
          <a href="/blogs/${item.slug}/">${title}</a>
        </h4>
        ${excerpt ? `<p class="blog-list-excerpt">${excerpt}</p>` : ''}
        <a href="/blogs/${item.slug}/" class="blog-list-read" aria-label="Read: ${title}">
          Read
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path>
          </svg>
        </a>
      </article>`;
    })
    .join('\n');
}

function buildPostMetaHtml(frontmatter, body) {
  const title = escapeHtml(frontmatter.title);
  const metaParts = [
    frontmatter.category ? escapeHtml(frontmatter.category) : '',
    formatDisplayDate(frontmatter.date),
    estimateReadTime(body),
    frontmatter.author ? `By ${escapeHtml(frontmatter.author)}` : ''
  ].filter(Boolean);
  return `<nav aria-label="Breadcrumb" class="blog-breadcrumb">
        <ol>
          <li><a href="/">Home</a></li>
          <li><a href="/blogs/">Blog</a></li>
          <li aria-current="page">${title}</li>
        </ol>
      </nav>
      <p class="blog-post-meta">${metaParts.join(' · ')}</p>`;
}

function buildArticleHtml(post, publishedPosts) {
  const frontmatter = post.frontmatter;
  const body = post.body;
  const title = frontmatter.title || 'Blog Post';
  const postUrl = `https://www.brandiblemg.com/blogs/${post.slug}/`;
  const shares = shareUrls(title, postUrl);
  const imgSrc = visibleImageUrl(frontmatter.featured_image);
  const imgAlt = escapeHtml(
    frontmatter.featured_image_alt || (title ? `Featured image for ${title}` : 'Blog post featured image')
  );
  const tags = Array.isArray(frontmatter.tags) ? frontmatter.tags : [];
  const related = buildRelatedPostsHtml(post, publishedPosts);
  const escapedTitle = escapeHtml(title);

  return `${imgSrc ? `<div class="blog-post-hero-media">
        <img src="${escapeHtml(imgSrc)}" alt="${imgAlt}" loading="lazy" decoding="async" />
      </div>` : ''}

      ${frontmatter.excerpt ? `<p class="blog-post-dek">${escapeHtml(frontmatter.excerpt)}</p>` : ''}

      <div class="blog-share">
        <span class="blog-share-label">Share</span>
        <div class="blog-share-actions">
          <a href="${shares.facebook}" target="_blank" rel="noopener noreferrer" class="blog-share-btn" aria-label="Share on Facebook">
            <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>
          </a>
          <a href="${shares.linkedin}" target="_blank" rel="noopener noreferrer" class="blog-share-btn" aria-label="Share on LinkedIn">
            <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>
          </a>
          <a href="${shares.email}" class="blog-share-btn" aria-label="Share via Email">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 4.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
          </a>
          <button type="button" data-share-url="${postUrl}" data-share-title="${escapedTitle}" class="blog-share-btn messages-share-btn" aria-label="Share via Messages">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"/></svg>
          </button>
          <button type="button" data-copy-url="${escapeHtml(postUrl)}" class="blog-share-btn copy-link-btn" aria-label="Copy link to clipboard" title="Copy link">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
          </button>
        </div>
      </div>

      <div class="prose prose-blog">
        ${renderMarkdown(body)}
      </div>
      ${tags.length ? `
      <footer class="blog-post-tags">
        <span class="blog-tags-label">Tags</span>
        <div class="blog-tags">
          ${tags.map((tag) => `<span class="blog-tag">${escapeHtml(tag)}</span>`).join('')}
        </div>
      </footer>` : ''}

      <div class="blog-related-services">
        <h3 class="blog-section-heading">Related Services</h3>
        <div class="blog-service-links">
${buildRelatedServicesHtml(frontmatter)}
        </div>
      </div>

      <section class="blog-related-posts">
        <h3 class="blog-section-heading">More from Our Blog</h3>
        <div class="blog-list" id="related-posts-container">
          ${related || '<div class="blog-list-status"><p class="text-slate-500 text-sm">No other posts available</p></div>'}
        </div>
        <div class="blog-related-footer">
          <a href="/blogs/" class="blog-list-read">
            View all posts
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path>
            </svg>
          </a>
        </div>
      </section>`;
}

function buildBlogPostingSchema(frontmatter, body, postUrl, title, description, imageUrl) {
  const datePublished = toIso8601Date(frontmatter.date);
  const dateModified = toIso8601Date(
    frontmatter.updated || frontmatter.updated_at || frontmatter.date_modified || frontmatter.date
  );

  const schema = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: title,
    description,
    image: [imageUrl],
    datePublished,
    dateModified,
    author: {
      '@type': 'Organization',
      name: frontmatter.author || 'Brandible Marketing Group',
      url: 'https://www.brandiblemg.com/'
    },
    publisher: {
      '@type': 'Organization',
      name: 'Brandible Marketing Group',
      url: 'https://www.brandiblemg.com/',
      logo: {
        '@type': 'ImageObject',
        url: 'https://www.brandiblemg.com/assets/brand/logo-full-navy.png'
      }
    },
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': postUrl
    },
    url: postUrl,
    inLanguage: 'en-US',
    isPartOf: {
      '@type': 'Blog',
      '@id': 'https://www.brandiblemg.com/blogs/#blog',
      name: 'Brandible Marketing Group Blog',
      publisher: {
        '@type': 'Organization',
        name: 'Brandible Marketing Group',
        url: 'https://www.brandiblemg.com/'
      }
    }
  };

  const wc = countWords(body);
  if (wc) schema.wordCount = wc;
  if (frontmatter.category) schema.articleSection = frontmatter.category;
  if (frontmatter.tags && Array.isArray(frontmatter.tags) && frontmatter.tags.length > 0) {
    schema.keywords = frontmatter.tags.join(', ');
  }

  return schema;
}

function stripMarkdownInline(value) {
  return String(value || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Visible "## FAQ" section (### question, following paragraphs) → FAQPage mainEntity. */
function extractFaqItems(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  let inFaq = false;
  const items = [];
  let current = null;

  function flush() {
    if (!current) return;
    const answer = stripMarkdownInline(current.answer.join(' '));
    const question = stripMarkdownInline(current.question);
    if (question && answer) items.push({ question, answer });
    current = null;
  }

  for (const line of lines) {
    const heading = line.match(/^(#{2,3})\s+(.+?)\s*$/);
    if (heading && heading[1] === '##') {
      flush();
      inFaq = /^faq\b/i.test(heading[2].trim());
      continue;
    }
    if (!inFaq) continue;
    if (heading && heading[1] === '###') {
      flush();
      current = { question: heading[2], answer: [] };
      continue;
    }
    if (current && line.trim()) current.answer.push(line.trim());
  }
  flush();
  return items;
}

function buildFaqPageSchema(items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.answer
      }
    }))
  };
}

// Get category color class
function getCategoryColor(category) {
  const categoryColors = {
    'Marketing': 'bg-blue-100 text-blue-700',
    'Web Design': 'bg-purple-100 text-purple-700',
    'SEO': 'bg-yellow-100 text-yellow-700',
    'Social Media': 'bg-green-100 text-green-700',
    'Business Tips': 'bg-red-100 text-red-700',
    'Case Studies': 'bg-indigo-100 text-indigo-700'
  };
  return categoryColors[category] || 'bg-gray-100 text-gray-700';
}

// Generate full image URL (paths from CMS are usually absolute on site, e.g. /assets/...)
function getImageUrl(imagePath) {
  if (!imagePath) {
    return 'https://www.brandiblemg.com/assets/brand/og-image-v3.jpg';
  }
  if (imagePath.startsWith('http')) {
    return imagePath;
  }
  return `https://www.brandiblemg.com${imagePath.startsWith('/') ? imagePath : `/${imagePath}`}`;
}

function generateBlogPosts(options = {}) {
  const sourceDir = options.postsDir || postsDir;
  const destDir = options.outputDir || outputDir;
  const templatePath = options.templatePath || path.join(outputDir, 'post.html');
  const template = fs.readFileSync(templatePath, 'utf8');
  const posts = loadMarkdownPosts(sourceDir);

  if (posts.length === 0) {
    return [];
  }

  const publishedPosts = sortNewest(posts.filter((post) => post.published));
  const generated = [];

  posts.forEach((post) => {
    const mdFile = post.filename;
    try {
      const { frontmatter, body } = post;

      if (!frontmatter.title) {
        console.log(`⚠️  Skipping ${mdFile} - no title found`);
        return;
      }

      const slug = post.slug;
      const slugDir = path.join(destDir, slug);
      const outputPath = path.join(slugDir, 'index.html');

      if (isDraftPost(frontmatter)) {
        if (fs.existsSync(outputPath)) {
          fs.unlinkSync(outputPath);
          try {
            fs.rmdirSync(slugDir);
          } catch (e) {
            /* directory not empty or other */
          }
        }
        console.log(`⏭️  Skipped (draft): ${mdFile}`);
        return;
      }

      const postUrl = `https://www.brandiblemg.com/blogs/${slug}/`;
      const imageUrl = getImageUrl(frontmatter.og_image || frontmatter.featured_image);
      const title = frontmatter.title;
      const seoHeadline = frontmatter.meta_title || title;
      const titleWithBrand = documentTitle(seoHeadline);
      const description =
        frontmatter.meta_description ||
        frontmatter.excerpt ||
        `Read our latest blog post: ${title}`;
      
      // Replace meta tags in template
      let html = template;
      
      // Fix asset paths: from /blogs/post.html we use ../assets/
      // but from /blogs/[slug]/index.html we need ../../assets/
      // Replace every occurrence (e.g. both URLs in srcset) so logo and all assets load
      html = html.replace(/\.\.\/assets\//g, '../../assets/');

      const escapedTitle = escapeHtml(titleWithBrand);
      const escapedTitleForH1 = escapeHtml(title);
      const escapedDescription = escapeHtml(description);
      
      // Update H1 for SEO (crawlers see this without JavaScript)
      html = html.replace(/\{\{BLOG_POST_TITLE\}\}/g, escapedTitleForH1);
      
      // Update title
      html = html.replace(
        /<title>.*?<\/title>/,
        `<title>${escapedTitle}</title>`
      );
      
      // Update meta description
      html = html.replace(
        /<meta name="description" content="[^"]*" \/>/,
        `<meta name="description" content="${escapedDescription}" />`
      );
      
      // Update Open Graph tags
      html = html.replace(
        /<meta property="og:title" content="[^"]*" \/>/,
        `<meta property="og:title" content="${escapedTitle}" />`
      );
      
      html = html.replace(
        /<meta property="og:description" content="[^"]*" \/>/,
        `<meta property="og:description" content="${escapedDescription}" />`
      );
      
      // Update og:image first - this is critical for Facebook
      html = html.replace(
        /<meta property="og:image" content="[^"]*" \/>/,
        `<meta property="og:image" content="${imageUrl}" />`
      );
      
      // Add og:image:secure_url and other image meta tags for better iMessage support
      // Detect image type from file extension
      let imageType = 'image/jpeg'; // default
      if (imageUrl.endsWith('.svg') || imageUrl.includes('.svg')) {
        imageType = 'image/svg+xml';
      } else if (imageUrl.endsWith('.png') || imageUrl.includes('.png')) {
        imageType = 'image/png';
      } else if (imageUrl.endsWith('.webp') || imageUrl.includes('.webp')) {
        imageType = 'image/webp';
      } else if (imageUrl.endsWith('.gif') || imageUrl.includes('.gif')) {
        imageType = 'image/gif';
      }
      
      // Insert og:image:secure_url right after og:image tag
      // Match the og:image tag we just updated (use generic pattern to avoid regex escaping issues)
      if (!html.includes('og:image:secure_url')) {
        // Insert secure_url and type tags right after og:image
        html = html.replace(
          /(<meta property="og:image" content="[^"]*" \/>)/,
          `$1\n  <meta property="og:image:secure_url" content="${imageUrl}" />\n  <meta property="og:image:type" content="${imageType}" />`
        );
      } else {
        // Update existing og:image:secure_url
        html = html.replace(
          /<meta property="og:image:secure_url" content="[^"]*" \/>/,
          `<meta property="og:image:secure_url" content="${imageUrl}" />`
        );
        // Update image type if it exists
        if (html.includes('og:image:type')) {
          html = html.replace(
            /<meta property="og:image:type" content="[^"]*" \/>/,
            `<meta property="og:image:type" content="${imageType}" />`
          );
        }
      }
      
      html = html.replace(
        /<meta property="og:url" content="[^"]*" \/>/,
        `<meta property="og:url" content="${postUrl}" />`
      );
      
      // Update Twitter Card tags
      html = html.replace(
        /<meta name="twitter:title" content="[^"]*" \/>/,
        `<meta name="twitter:title" content="${escapedTitle}" />`
      );
      
      html = html.replace(
        /<meta name="twitter:description" content="[^"]*" \/>/,
        `<meta name="twitter:description" content="${escapedDescription}" />`
      );
      
      html = html.replace(
        /<meta name="twitter:image" content="[^"]*" \/>/,
        `<meta name="twitter:image" content="${imageUrl}" />`
      );
      
      // Update canonical URL (single preferred URL; no runtime window.location override)
      html = html.replace(
        /<link rel="canonical" href="[^"]*" \/>/,
        `<link rel="canonical" href="${postUrl}" />`
      );

      // Published posts must be indexable; post.html template uses noindex as a crawl fallback
      html = html.replace(
        /<meta name="robots" content="[^"]*" \/>/,
        `<meta name="robots" content="index, follow" />`
      );
      
      // Update breadcrumb structured data
      const breadcrumbSchema = {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        "itemListElement": [
          {
            "@type": "ListItem",
            "position": 1,
            "name": "Home",
            "item": "https://www.brandiblemg.com/"
          },
          {
            "@type": "ListItem",
            "position": 2,
            "name": "Blog",
            "item": "https://www.brandiblemg.com/blogs/"
          },
          {
            "@type": "ListItem",
            "position": 3,
            "name": title,
            "item": postUrl
          }
        ]
      };
      
      // Find and replace the breadcrumb script tag
      const breadcrumbRegex = /<script type="application\/ld\+json">[\s\S]*?BreadcrumbList[\s\S]*?<\/script>/;
      html = html.replace(
        breadcrumbRegex,
        `<script type="application/ld+json">\n  ${JSON.stringify(breadcrumbSchema, null, 2)}\n  </script>`
      );

      const blogPostingSchema = buildBlogPostingSchema(
        frontmatter,
        body,
        postUrl,
        titleWithBrand,
        description,
        imageUrl
      );
      const blogPostingScript = `<script type="application/ld+json" data-schema="blog-posting">\n  ${JSON.stringify(blogPostingSchema, null, 2)}\n  </script>`;
      const faqItems = extractFaqItems(body);
      const faqScript = faqItems.length
        ? `<script type="application/ld+json" data-schema="faq-page">\n  ${JSON.stringify(buildFaqPageSchema(faqItems), null, 2)}\n  </script>\n`
        : '';

      if (!html.includes('<!-- INJECT_BLOG_POSTING_SCHEMA -->')) {
        console.warn(`⚠️  BlogPosting placeholder missing in template for ${mdFile}`);
      } else {
        html = html.replace('  <!-- INJECT_BLOG_POSTING_SCHEMA -->\n', `  ${blogPostingScript}\n  ${faqScript}`);
      }

      const topicClusterHtml = buildStaticTopicClusterHtml();
      if (!html.includes('<!-- INJECT_STATIC_TOPIC_CLUSTER -->')) {
        console.warn(`⚠️  Topic cluster placeholder missing for ${mdFile}`);
      } else {
        html = html.replace(
          '        <!-- INJECT_STATIC_TOPIC_CLUSTER -->\n',
          `${topicClusterHtml}\n`
        );
      }

      const gaps = prerenderProblems(body);
      if (gaps.length) {
        throw new Error(gaps.join(' '));
      }
      const articleHtml = buildArticleHtml(post, publishedPosts);
      const metaHtml = buildPostMetaHtml(frontmatter, body);
      if (!html.includes('<!-- INJECT_POST_BODY -->') || !html.includes('<!-- INJECT_POST_META -->')) {
        throw new Error('Post template is missing INJECT_POST_BODY or INJECT_POST_META');
      }
      html = html.replace('<!-- INJECT_POST_META -->', metaHtml);
      html = html.replace(
        '<div id="blog-post-content" class="min-h-[400px]"><!-- INJECT_POST_BODY --></div>',
        `<div id="blog-post-content" class="min-h-[400px]" data-prerendered="true">\n${articleHtml}\n        </div>`
      );

      if (!fs.existsSync(slugDir)) {
        fs.mkdirSync(slugDir, { recursive: true });
      }

      fs.writeFileSync(outputPath, html, 'utf8');
      generated.push({ slug, file: outputPath, title: titleWithBrand });
      console.log(`✅ Generated: /blogs/${slug}/index.html`);
    } catch (error) {
      throw new Error(`${mdFile}: ${error.message}`);
    }
  });

  return generated;
}

function main() {
  try {
    const generated = generateBlogPosts();
    if (!generated.length && loadMarkdownPosts(postsDir).length === 0) {
      console.log('⚠️  No blog posts found');
      return;
    }
    console.log(`\n✅ Successfully generated ${generated.length} blog post HTML files with full article HTML`);
  } catch (error) {
    console.error('❌ Error generating blog posts:', error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  generateBlogPosts,
  buildArticleHtml,
  documentTitle
};
