// Individual Blog Post Renderer
// Renders a single blog post from markdown file

// Parse frontmatter from markdown content
function parseFrontmatter(content) {
  const frontmatterRegex = /^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/;
  const match = content.match(frontmatterRegex);
  
  if (!match) {
    return { frontmatter: {}, body: content };
  }
  
  const frontmatterText = match[1];
  const body = match[2];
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
      
      // Remove quotes if present
      if ((value.startsWith('"') && value.endsWith('"')) || 
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      
      // Handle arrays (tags)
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
  
  return { frontmatter, body };
}

function isDraftPost(frontmatter) {
  return frontmatter.draft === true;
}

function socialImageUrl(frontmatter) {
  const raw = frontmatter.og_image || frontmatter.featured_image;
  if (!raw) return null;
  if (raw.startsWith('http')) return raw;
  return `https://www.brandiblemg.com${raw.startsWith('/') ? raw : `/${raw}`}`;
}

function visibleFeaturedImageUrl(raw) {
  if (!raw) return '';
  const value = String(raw).trim();
  if (!value) return '';
  if (value.startsWith('https://') || value.startsWith('http://')) return value;
  return value.startsWith('/') ? value : `/${value}`;
}

// Format date
function formatDate(dateString) {
  if (!dateString) return '';
  const date = new Date(dateString);
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

function estimateReadTime(body) {
  if (!body) return '';
  const words = body.trim().split(/\s+/).filter(Boolean).length;
  const minutes = Math.max(1, Math.round(words / 200));
  return `${minutes} min read`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pageDocumentTitle(seoTitle) {
  if (typeof BrandibleBlogTitle !== 'undefined' && BrandibleBlogTitle.documentTitle) {
    return BrandibleBlogTitle.documentTitle(seoTitle);
  }
  const headline = String(seoTitle || '').trim();
  return headline ? `${headline} | Brandible` : 'Blog | Brandible';
}

function bindShareControls(shareRoot) {
  if (!shareRoot) return;

  const copyButton = shareRoot.querySelector('.copy-link-btn');
  if (copyButton && !copyButton.dataset.bound) {
    copyButton.dataset.bound = 'true';
    copyButton.addEventListener('click', function() {
      const urlToCopy = this.getAttribute('data-copy-url');
      if (urlToCopy) {
        copyToClipboard(urlToCopy);
      }
    });
  }

  const messagesButtons = shareRoot.querySelectorAll('.messages-share-btn');
  messagesButtons.forEach(button => {
    if (button.dataset.bound) return;
    button.dataset.bound = 'true';
    button.addEventListener('click', async function() {
      const url = this.getAttribute('data-share-url');
      const title = this.getAttribute('data-share-title');

      if (navigator.share) {
        try {
          await navigator.share({
            title: title,
            text: `${title} - Brandible Marketing Group`,
            url: url
          });
        } catch (err) {
          if (err.name !== 'AbortError') {
            window.location.href = `sms:?body=${encodeURIComponent(`${title} - Brandible Marketing Group`)}%20${encodeURIComponent(url)}`;
          }
        }
      } else {
        window.location.href = `sms:?body=${encodeURIComponent(`${title} - Brandible Marketing Group`)}%20${encodeURIComponent(url)}`;
      }
    });
  });
}

// Load and render blog post
async function loadBlogPost() {
  const postContainer = document.getElementById('blog-post-content');
  if (!postContainer) return;

  if (postContainer.getAttribute('data-prerendered') === 'true') {
    bindShareControls(postContainer);
    return;
  }

  // Get slug from URL query parameter or path
  const urlParams = new URLSearchParams(window.location.search);
  let slug = urlParams.get('slug');
  
  // If no query param, try to get from path (e.g., /blogs/[slug]/)
  if (!slug) {
    const pathParts = window.location.pathname.split('/').filter(p => p); // Remove empty strings
    // If path is /blogs/[slug]/, the slug is the last part
    // If path is /blogs/post.html, we don't have a slug
    if (pathParts.length >= 2 && pathParts[0] === 'blogs' && pathParts[1] !== 'post.html') {
      slug = pathParts[1]; // Get the slug part
    }
  }
  
  if (!slug || slug === 'blogs' || slug === 'post.html') {
    postContainer.innerHTML = '<p class="text-red-500">Post not found</p>';
    return;
  }

  try {
    // Try to find the post file - check common date patterns
    let postFile = null;
    const possibleFiles = [
      `${slug}.md`,
      `20*-*-*-${slug}.md` // Pattern for date-prefixed files
    ];

    // First, try to get from posts index
    try {
      const indexResponse = await fetch('/blogs/posts/index.json');
      if (indexResponse.ok) {
        const postsList = await indexResponse.json();
        // Find post that matches slug
        postFile = postsList.find(file => 
          file.includes(slug) || file.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace('.md', '') === slug
        );
      }
    } catch (e) {
      console.log('No posts index found');
    }

    // If not found in index, try direct filename patterns
    if (!postFile) {
      // Try with date prefix patterns
      const currentYear = new Date().getFullYear();
      for (let year = currentYear; year >= currentYear - 2; year--) {
        for (let month = 12; month >= 1; month--) {
          for (let day = 31; day >= 1; day--) {
            const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const testFile = `${dateStr}-${slug}.md`;
            try {
              const testResponse = await fetch(`/blogs/posts/${testFile}`);
              if (testResponse.ok) {
                postFile = testFile;
                break;
              }
            } catch (e) {
              // Continue searching
            }
          }
          if (postFile) break;
        }
        if (postFile) break;
      }
    }

    if (!postFile) {
      postContainer.innerHTML = '<p class="text-red-500">Post not found</p>';
      return;
    }

    // Load the markdown file
    const response = await fetch(`/blogs/posts/${postFile}`);
    if (!response.ok) {
      throw new Error('Post not found');
    }

    const markdown = await response.text();
    const { frontmatter, body } = parseFrontmatter(markdown);

    if (isDraftPost(frontmatter)) {
      postContainer.innerHTML = '<p class="text-red-500">This post is not available.</p>';
      return;
    }

    // Load marked.js if not already loaded
    if (typeof marked === 'undefined') {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/marked@4.3.0/marked.min.js';
      script.onload = () => renderPost(frontmatter, body, postContainer);
      document.head.appendChild(script);
    } else {
      renderPost(frontmatter, body, postContainer);
    }

    // Generate post URL for sharing (slug is already defined above)
    // Use the static HTML file format for better SEO and social sharing
    const postUrl = `https://www.brandiblemg.com/blogs/${slug}/`;

    const seoTitle = frontmatter.meta_title || frontmatter.title;
    const seoDescription =
      frontmatter.meta_description ||
      frontmatter.excerpt ||
      (frontmatter.title ? `Read our latest blog post: ${frontmatter.title}` : '');

    // Update page metadata
    if (seoTitle) {
      document.title = pageDocumentTitle(seoTitle);

      // Update static H1 tag for SEO crawlers (visible in HTML before JS executes)
      const staticH1 = document.getElementById('blog-post-title');
      if (staticH1) {
        staticH1.textContent = frontmatter.title || seoTitle;
        staticH1.classList.remove('sr-only');
      }

      // Update Open Graph title (include brand name for SEO)
      const ogTitle = document.querySelector('meta[property="og:title"]');
      if (ogTitle) {
        ogTitle.setAttribute('content', pageDocumentTitle(seoTitle));
      }

      // Update Twitter Card title (include brand name for SEO)
      const twitterTitle = document.querySelector('meta[name="twitter:title"]');
      if (twitterTitle) {
        twitterTitle.setAttribute('content', pageDocumentTitle(seoTitle));
      }
    }

    if (seoDescription) {
      const metaDesc = document.querySelector('meta[name="description"]');
      if (metaDesc) {
        metaDesc.setAttribute('content', seoDescription);
      }

      const ogDesc = document.querySelector('meta[property="og:description"]');
      if (ogDesc) {
        ogDesc.setAttribute('content', seoDescription);
      }

      const twitterDesc = document.querySelector('meta[name="twitter:description"]');
      if (twitterDesc) {
        twitterDesc.setAttribute('content', seoDescription);
      }
    }

    const shareImageUrl = socialImageUrl(frontmatter);
    const ogImage = document.querySelector('meta[property="og:image"]');
    if (ogImage && shareImageUrl) {
      ogImage.setAttribute('content', shareImageUrl);
    }

    const twitterImage = document.querySelector('meta[name="twitter:image"]');
    if (twitterImage && shareImageUrl) {
      twitterImage.setAttribute('content', shareImageUrl);
    }

    // Preferred absolute URL (HTTPS, www, trailing slash) — never mirror query params or alternate hosts
    const ogUrl = document.querySelector('meta[property="og:url"]');
    if (ogUrl && slug) {
      ogUrl.setAttribute('content', postUrl);
    }

    const canonicalLink = document.querySelector('link[rel="canonical"]');
    if (canonicalLink && slug) {
      canonicalLink.setAttribute('href', postUrl);
    }

    // Add Article structured data
    addArticleSchema(frontmatter, postFile, body);
    addFaqSchema(body);

  } catch (error) {
    console.error('Error loading blog post:', error);
    postContainer.innerHTML = `
      <div class="text-center py-12">
        <p class="text-red-500 text-lg mb-2">Error loading blog post</p>
        <p class="text-gray-400 text-sm">Please try again later</p>
      </div>
    `;
  }
}

// Generate social share URLs
function getSocialShareUrls(title, url) {
  const encodedTitle = encodeURIComponent(title);
  const encodedUrl = encodeURIComponent(url);
  const encodedText = encodeURIComponent(`${title} - Brandible Marketing Group`);
  
  return {
    facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`,
    linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`,
    email: `mailto:?subject=${encodedTitle}&body=${encodedText}%20${encodedUrl}`,
    messages: `sms:?body=${encodedText}%20${encodedUrl}`
  };
}

// Copy URL to clipboard
function copyToClipboard(url) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(() => {
      // Show feedback
      const button = document.querySelector('.copy-link-btn');
      if (button) {
        const originalHTML = button.innerHTML;
        button.innerHTML = `
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/>
          </svg>
        `;
        button.classList.add('is-copied');
        setTimeout(() => {
          button.innerHTML = originalHTML;
          button.classList.remove('is-copied');
        }, 2000);
      }
    }).catch(err => {
      console.error('Failed to copy:', err);
      // Fallback for older browsers
      fallbackCopyToClipboard(url);
    });
  } else {
    // Fallback for older browsers
    fallbackCopyToClipboard(url);
  }
}

// Fallback copy method for older browsers
function fallbackCopyToClipboard(text) {
  const textArea = document.createElement('textarea');
  textArea.value = text;
  textArea.style.position = 'fixed';
  textArea.style.left = '-999999px';
  textArea.style.top = '-999999px';
  document.body.appendChild(textArea);
  textArea.focus();
  textArea.select();
  try {
    document.execCommand('copy');
    const button = document.querySelector('.copy-link-btn');
    if (button) {
      const originalHTML = button.innerHTML;
      button.innerHTML = `
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/>
        </svg>
      `;
      button.classList.add('is-copied');
      setTimeout(() => {
        button.innerHTML = originalHTML;
        button.classList.remove('is-copied');
      }, 2000);
    }
  } catch (err) {
    console.error('Fallback copy failed:', err);
  }
  document.body.removeChild(textArea);
}

// Load and render the 2 newest blog posts (excluding current post)
async function loadRelatedPosts(currentSlug) {
  try {
    // Fetch posts index
    const indexResponse = await fetch('/blogs/posts/index.json');
    if (!indexResponse.ok) return '';
    
    const postsList = await indexResponse.json();
    
    // Load all posts and parse frontmatter
    const posts = await Promise.all(
      postsList.map(async (postFile) => {
        try {
          const response = await fetch(`/blogs/posts/${postFile}`);
          if (!response.ok) return null;
          
          const markdown = await response.text();
          const { frontmatter } = parseFrontmatter(markdown);

          if (isDraftPost(frontmatter)) return null;

          // Generate slug from filename
          const slug = postFile.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace('.md', '');

          // Skip current post
          if (slug === currentSlug) return null;
          
          return {
            slug,
            title: frontmatter.title || 'Untitled',
            date: frontmatter.date || '',
            excerpt: frontmatter.excerpt || '',
            category: frontmatter.category || ''
          };
        } catch (error) {
          console.error(`Error loading post ${postFile}:`, error);
          return null;
        }
      })
    );
    
    // Filter out null posts and sort by date (newest first)
    const validPosts = posts
      .filter(p => p !== null)
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .slice(0, 2); // Get only the 2 newest
    
    if (validPosts.length === 0) return '';
    
    return validPosts.map(post => {
      const title = escapeHtml(post.title);
      const excerpt = post.excerpt ? escapeHtml(post.excerpt) : '';
      const metaParts = [formatDate(post.date), post.category ? escapeHtml(post.category) : ''].filter(Boolean);
      return `
      <article class="blog-list-item blog-related-item">
        <p class="blog-list-meta">${metaParts.join(' · ')}</p>
        <h4 class="blog-list-title">
          <a href="/blogs/${post.slug}/">${title}</a>
        </h4>
        ${excerpt ? `<p class="blog-list-excerpt">${excerpt}</p>` : ''}
        <a href="/blogs/${post.slug}/" class="blog-list-read" aria-label="Read: ${title}">
          Read
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path>
          </svg>
        </a>
      </article>
    `;
    }).join('');

  } catch (error) {
    console.error('Error loading related posts:', error);
    return '';
  }
}

function stripMarkdownInline(value) {
  return String(value || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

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

function addFaqSchema(markdownBody) {
  if (document.querySelector('script[type="application/ld+json"][data-schema="faq-page"]')) return;
  const items = extractFaqItems(markdownBody);
  if (!items.length) return;

  const schema = {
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

  const script = document.createElement('script');
  script.type = 'application/ld+json';
  script.setAttribute('data-schema', 'faq-page');
  script.textContent = JSON.stringify(schema);
  document.head.appendChild(script);
}

// Add BlogPosting structured data (only when static HTML did not already include it)
function addArticleSchema(frontmatter, postFile, body) {
  if (document.querySelector('script[type="application/ld+json"][data-schema="blog-posting"]')) {
    return;
  }

  const existingSchema = document.querySelector('script[data-schema="article"]');
  if (existingSchema) {
    existingSchema.remove();
  }

  const slug = postFile.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace('.md', '');
  const postUrl = `https://www.brandiblemg.com/blogs/${slug}/`;

  const schemaImage = socialImageUrl(frontmatter) || 'https://www.brandiblemg.com/assets/brand/og-image-v2.png';
  const schemaDescription =
    frontmatter.meta_description ||
    frontmatter.excerpt ||
    frontmatter.title ||
    '';

  const datePublished = frontmatter.date
    ? new Date(frontmatter.date).toISOString()
    : new Date().toISOString();
  const dateModified = frontmatter.updated || frontmatter.updated_at || frontmatter.date_modified || frontmatter.date
    ? new Date(frontmatter.updated || frontmatter.updated_at || frontmatter.date_modified || frontmatter.date).toISOString()
    : datePublished;

  const articleSchema = {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: pageDocumentTitle(frontmatter.meta_title || frontmatter.title || 'Blog Post'),
    description: schemaDescription,
    image: [schemaImage],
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

  if (body) {
    const wordCount = body.split(/\s+/).length;
    if (wordCount > 0) {
      articleSchema.wordCount = wordCount;
    }
  }

  if (frontmatter.category) {
    articleSchema.articleSection = frontmatter.category;
  }

  if (frontmatter.tags && frontmatter.tags.length > 0) {
    articleSchema.keywords = frontmatter.tags.join(', ');
  }

  const script = document.createElement('script');
  script.type = 'application/ld+json';
  script.setAttribute('data-schema', 'blog-posting');
  script.textContent = JSON.stringify(articleSchema);
  document.head.appendChild(script);
}

// Render the post content
function renderPost(frontmatter, body, container) {
  const hadStaticCluster = !!document.querySelector('[data-static-internal-links="true"]');
  const htmlBody = marked.parse(body);
  const readTime = estimateReadTime(body);

  const urlParams = new URLSearchParams(window.location.search);
  let slug = urlParams.get('slug') || window.location.pathname.split('/').slice(-2, -1)[0];
  if (!slug || slug === 'post.html' || slug === 'blogs') {
    const pathParts = window.location.pathname.split('/').filter(p => p);
    slug = pathParts[pathParts.length - 1] || slug;
  }
  const postUrl = `https://www.brandiblemg.com/blogs/${slug}/`;
  const shareUrls = getSocialShareUrls(frontmatter.title || 'Blog Post', postUrl);

  const metaParts = [
    frontmatter.category ? escapeHtml(frontmatter.category) : '',
    formatDate(frontmatter.date),
    readTime,
    frontmatter.author ? `By ${escapeHtml(frontmatter.author)}` : ''
  ].filter(Boolean);

  const imgSrc = visibleFeaturedImageUrl(frontmatter.featured_image);
  const imgAlt = escapeHtml(
    frontmatter.featured_image_alt ||
    (frontmatter.title ? `Featured image for ${frontmatter.title}` : 'Blog post featured image')
  );

  container.innerHTML = `
    ${imgSrc ? `
      <div class="blog-post-hero-media">
        <img src="${escapeHtml(imgSrc)}" alt="${imgAlt}" loading="lazy" decoding="async" />
      </div>
    ` : ''}

    ${frontmatter.excerpt ? `<p class="blog-post-dek">${escapeHtml(frontmatter.excerpt)}</p>` : ''}

    <div class="blog-share">
      <span class="blog-share-label">Share</span>
      <div class="blog-share-actions">
        <a href="${shareUrls.facebook}" target="_blank" rel="noopener noreferrer" class="blog-share-btn" aria-label="Share on Facebook">
          <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z"/></svg>
        </a>
        <a href="${shareUrls.linkedin}" target="_blank" rel="noopener noreferrer" class="blog-share-btn" aria-label="Share on LinkedIn">
          <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>
        </a>
        <a href="${shareUrls.email}" class="blog-share-btn" aria-label="Share via Email">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 4.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
        </a>
        <button type="button" data-share-url="${postUrl}" data-share-title="${escapeHtml(frontmatter.title || 'Blog Post')}" class="blog-share-btn messages-share-btn" aria-label="Share via Messages">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"/></svg>
        </button>
        <button type="button" data-copy-url="${postUrl.replace(/"/g, '&quot;')}" class="blog-share-btn copy-link-btn" aria-label="Copy link to clipboard" title="Copy link">
          <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
        </button>
      </div>
    </div>

    <div class="prose prose-blog">
      ${htmlBody}
    </div>

    ${frontmatter.tags && frontmatter.tags.length > 0 ? `
      <footer class="blog-post-tags">
        <span class="blog-tags-label">Tags</span>
        <div class="blog-tags">
          ${frontmatter.tags.map(tag => `<span class="blog-tag">${escapeHtml(tag)}</span>`).join('')}
        </div>
      </footer>
    ` : ''}

    ${hadStaticCluster ? '' : `
    <div class="blog-related-services">
      <h3 class="blog-section-heading">Related Services</h3>
      <div class="blog-service-links">
        ${getRelatedServices(frontmatter.category, frontmatter.tags)}
      </div>
    </div>

    <section class="blog-related-posts">
      <h3 class="blog-section-heading">More from Our Blog</h3>
      <div class="blog-list" id="related-posts-container">
        <div class="blog-list-status"><p class="text-slate-500 text-sm">Loading related posts...</p></div>
      </div>
      <div class="blog-related-footer">
        <a href="/blogs/" class="blog-list-read">
          View all posts
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path>
          </svg>
        </a>
      </div>
    </section>
    `}
  `;

  const metaSlot = document.getElementById('blog-post-meta');
  if (metaSlot) {
    metaSlot.innerHTML = `
      <nav aria-label="Breadcrumb" class="blog-breadcrumb">
        <ol>
          <li><a href="/">Home</a></li>
          <li><a href="/blogs/">Blog</a></li>
          <li aria-current="page">${escapeHtml(frontmatter.title || 'Post')}</li>
        </ol>
      </nav>
      <p class="blog-post-meta">${metaParts.join(' · ')}</p>
    `;
  }

  bindShareControls(container);

  if (!hadStaticCluster) {
    loadRelatedPosts(slug).then(relatedPostsHTML => {
      const relatedPostsContainer = container.querySelector('#related-posts-container');
      if (relatedPostsContainer && relatedPostsHTML) {
        relatedPostsContainer.innerHTML = relatedPostsHTML;
      } else if (relatedPostsContainer) {
        relatedPostsContainer.innerHTML = `
        <div class="blog-list-status"><p class="text-slate-500 text-sm">No other posts available</p></div>
      `;
      }
    });
  }
}

/** Topic → service links — keep aligned with collectRelatedServiceEntries in generate-blog-posts.js */
function collectRelatedServicesEntries(category, tags, max = 3) {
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

  const entries = [];
  const seen = new Set();

  function push(svc) {
    if (!svc || !svc.url || seen.has(svc.url)) return;
    seen.add(svc.url);
    entries.push(svc);
  }

  if (category && CATEGORY_SERVICE[category]) {
    push(CATEGORY_SERVICE[category]);
  }
  if (category && CATEGORY_EXTRA_SERVICE[category]) {
    push(CATEGORY_EXTRA_SERVICE[category]);
  }

  if (tags && Array.isArray(tags)) {
    for (const tag of tags) {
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

function getRelatedServices(category, tags) {
  const relatedServices = collectRelatedServicesEntries(category, tags, 3);

  return relatedServices.map(service => `
    <a href="${service.url}" class="blog-service-link">
      <span class="blog-service-name">${service.name}</span>
      <span class="blog-service-desc">${service.description}</span>
    </a>
  `).join('');
}

// Initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', loadBlogPost);
} else {
  loadBlogPost();
}

