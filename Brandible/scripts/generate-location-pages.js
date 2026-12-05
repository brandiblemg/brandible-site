// Town landing pages share one HTML template and one section order.
// To add Bridgewater, Clinton, or Hillsborough:
// 1. Copy Brandible/locations/towns/flemington.json and edit the copy.
// 2. Add a 301 (no slash -> slash) and a 200 (slash -> index.html) in netlify.toml.
// 3. Run npm run build:locations. The sitemap picks up every towns/*.json file.
const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '../..');
const townsDir = path.join(__dirname, '../locations/towns');
const templatePath = path.join(__dirname, '../locations/page.template.html');
const netlifyPath = path.join(repoRoot, 'netlify.toml');
const site = 'https://www.brandiblemg.com';

const REQUIRED_SERVICES = [
  '/services/web-design/',
  '/services/digital-marketing/',
  '/services/branding/',
  '/services/media-management/',
  '/services/ai/'
];

const SECTION_TYPES = ['prose', 'services', 'prose'];

const BANNED = [
  { pattern: /parkside/i, label: 'Parkside' },
  { pattern: /\bkarl\b/i, label: 'Karl' },
  { pattern: /\bmena\b/i, label: 'Mena' },
  { pattern: /doorstep/i, label: 'Doorstep' },
  { pattern: /\$\s?\d/, label: 'a price' },
  { pattern: /\b08822\b/, label: 'a ZIP code' },
  { pattern: /\b\d+\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?\s+(?:Street|St|Avenue|Ave|Road|Rd|Drive|Dr|Lane|Ln|Boulevard|Blvd)\b/, label: 'a street address' }
];

function fail(file, message) {
  throw new Error(`${file}: ${message}`);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInline(text, file) {
  const pattern = /\[([^\]]+)\]\(([^)]+)\)/g;
  let html = '';
  let last = 0;
  let match = pattern.exec(text);
  while (match) {
    html += escapeHtml(text.slice(last, match.index));
    const href = match[2].trim();
    if (!href.startsWith('/') || href.startsWith('//')) {
      fail(file, `copy links must be site paths, got ${href}`);
    }
    html += `<a href="${escapeHtml(href)}" class="local-link">${escapeHtml(match[1])}</a>`;
    last = match.index + match[0].length;
    match = pattern.exec(text);
  }
  html += escapeHtml(text.slice(last));
  return html;
}

function plainText(value) {
  return String(value).replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

function wordsOf(town) {
  const parts = [town.h1, town.heroLead];
  town.sections.forEach((section) => {
    parts.push(section.kicker, section.heading, section.intro || '');
    (section.paragraphs || []).forEach((paragraph) => parts.push(plainText(paragraph)));
    (section.items || []).forEach((item) => parts.push(item.name, item.text));
  });
  town.faqs.forEach((faq) => parts.push(faq.question, faq.answer));
  parts.push(
    town.cta.kicker,
    town.cta.heading,
    town.cta.text,
    town.cta.primary.label,
    town.cta.secondary.label
  );
  return parts.filter(Boolean).join(' ').trim().split(/\s+/).filter(Boolean);
}

function requireString(town, file, key) {
  if (typeof town[key] !== 'string' || !town[key].trim()) {
    fail(file, `missing ${key}`);
  }
}

function validate(town, file, netlify) {
  ['slug', 'town', 'title', 'description', 'eyebrow', 'h1', 'heroLead'].forEach((key) => {
    requireString(town, file, key);
  });
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(town.slug)) {
    fail(file, 'slug must be lowercase words separated by hyphens');
  }
  if ([...town.title].length > 60) {
    fail(file, `title is ${[...town.title].length} characters; keep it at 60 or under`);
  }
  if ([...town.description].length > 160) {
    fail(file, `description is ${[...town.description].length} characters; keep it at 160 or under`);
  }
  if (!Array.isArray(town.sections) || town.sections.map((section) => section.type).join() !== SECTION_TYPES.join()) {
    fail(file, 'sections must be prose, then services, then prose');
  }

  const prose = [town.sections[0], town.sections[2]];
  prose.forEach((section) => {
    if (!section.kicker || !section.heading || !Array.isArray(section.paragraphs) || section.paragraphs.length < 2) {
      fail(file, `prose section ${section.id || ''} needs a kicker, heading, and at least two paragraphs`);
    }
  });

  const services = town.sections[1];
  if (!services.kicker || !services.heading || !services.intro || !Array.isArray(services.items)) {
    fail(file, 'services section needs a kicker, heading, intro, and items');
  }
  const hrefs = services.items.map((item) => item.href);
  REQUIRED_SERVICES.forEach((href) => {
    if (!hrefs.includes(href)) fail(file, `services list is missing ${href}`);
  });
  services.items.forEach((item) => {
    if (!item.name || !item.text || !item.href || !item.href.startsWith('/')) {
      fail(file, 'each service needs a name, text, and site path');
    }
  });

  if (!Array.isArray(town.faqs) || town.faqs.length < 3 || town.faqs.length > 5) {
    fail(file, 'include 3 to 5 FAQs');
  }
  town.faqs.forEach((faq) => {
    if (!faq.question || !faq.answer) fail(file, 'each FAQ needs a question and answer');
    if (/[[\]]/.test(faq.question) || /[[\]]/.test(faq.answer)) {
      fail(file, 'FAQ text must be plain, with links in the body instead');
    }
  });

  ['kicker', 'heading', 'text'].forEach((key) => {
    if (!town.cta || typeof town.cta[key] !== 'string' || !town.cta[key].trim()) {
      fail(file, `cta.${key} is required`);
    }
  });
  ['primary', 'secondary'].forEach((key) => {
    const link = town.cta[key];
    if (!link || !link.href || !link.href.startsWith('/') || !link.label) {
      fail(file, `cta.${key} needs a site path and a label`);
    }
  });
  const ctaHrefs = `${town.cta.primary.href} ${town.cta.secondary.href}`;
  if (!ctaHrefs.includes('/contact/') || !ctaHrefs.includes('/contact/#book-call')) {
    fail(file, 'the page needs a contact link and a consultation booking link');
  }

  if (!Array.isArray(town.sources) || town.sources.length < 1) {
    fail(file, 'cite at least one public source');
  }
  town.sources.forEach((source) => {
    if (!source.title || !source.url || !/^https:\/\//.test(source.url) || !source.usedFor) {
      fail(file, 'each source needs a title, https url, and usedFor note');
    }
  });

  const wordCount = wordsOf(town).length;
  if (wordCount < 600 || wordCount > 900) {
    fail(file, `page copy is ${wordCount} words; keep it between 600 and 900`);
  }

  const visible = wordsOf(town).join(' ');
  BANNED.forEach(({ pattern, label }) => {
    if (pattern.test(visible)) fail(file, `copy includes ${label}`);
  });

  const slash = `from = "/${town.slug}/"`;
  const bare = `from = "/${town.slug}"`;
  if (!netlify.includes(bare) || !netlify.includes(slash)) {
    fail(file, `netlify.toml needs a 301 for /${town.slug} and a 200 for /${town.slug}/`);
  }
  if (!netlify.includes(`to = "/${town.slug}/index.html"`)) {
    fail(file, `netlify.toml must rewrite /${town.slug}/ to its index.html`);
  }

  return wordCount;
}

function paragraphsHtml(paragraphs, file) {
  return paragraphs.map((paragraph) => `          <p class="text-slate-600 text-lg mt-4">${renderInline(paragraph, file)}</p>`).join('\n');
}

function serviceItemsHtml(items) {
  return items.map((item) => `          <li>
            <strong><a href="${escapeHtml(item.href)}" class="local-link">${escapeHtml(item.name)}</a></strong>
            ${escapeHtml(item.text)}
          </li>`).join('\n');
}

function faqItemsHtml(faqs) {
  return faqs.map((faq, index) => {
    const id = `loc-faq-${index + 1}`;
    return `          <div class="faq-item">
            <button type="button" class="faq-question" aria-expanded="false" aria-controls="${id}">
              <span>${escapeHtml(faq.question)}</span>
              <svg class="faq-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M6 9l6 6 6-6" stroke-width="2" stroke-linecap="round"/></svg>
            </button>
            <div id="${id}" class="faq-answer">${escapeHtml(faq.answer)}</div>
          </div>`;
  }).join('\n');
}

function jsonLd(town) {
  const url = `${site}/${town.slug}/`;
  const graph = [
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${site}/` },
        { '@type': 'ListItem', position: 2, name: town.town, item: url }
      ]
    },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: town.faqs.map((faq) => ({
        '@type': 'Question',
        name: faq.question,
        acceptedAnswer: { '@type': 'Answer', text: faq.answer }
      }))
    },
    {
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: town.title,
      url,
      description: town.description,
      about: { '@type': 'City', name: `${town.town}, New Jersey` }
    }
  ];
  return graph.map((block) => {
    const json = JSON.stringify(block, null, 2).replace(/</g, '\\u003c');
    return `  <script type="application/ld+json">\n  ${json}\n  </script>`;
  }).join('\n');
}

function fill(template, slots) {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(slots, key)) {
      throw new Error(`Template slot ${key} was not filled`);
    }
    return slots[key];
  });
}

function renderTown(town, template) {
  const place = town.sections[0];
  const services = town.sections[1];
  const start = town.sections[2];
  const url = `${site}/${town.slug}/`;
  return fill(template, {
    TITLE: escapeHtml(town.title),
    DESCRIPTION: escapeHtml(town.description),
    CANONICAL: escapeHtml(url),
    IMAGE: `${site}/assets/brand/og-image-v3.jpg`,
    JSONLD: jsonLd(town),
    TOWN: escapeHtml(town.town),
    EYEBROW: escapeHtml(town.eyebrow),
    H1: escapeHtml(town.h1),
    HERO_LEAD: escapeHtml(town.heroLead),
    PLACE_ID: escapeHtml(place.id || 'place'),
    PLACE_KICKER: escapeHtml(place.kicker),
    PLACE_HEADING: escapeHtml(place.heading),
    PLACE_PARAGRAPHS: paragraphsHtml(place.paragraphs, town.slug),
    SERVICES_KICKER: escapeHtml(services.kicker),
    SERVICES_HEADING: escapeHtml(services.heading),
    SERVICES_INTRO: escapeHtml(services.intro),
    SERVICE_ITEMS: serviceItemsHtml(services.items),
    START_ID: escapeHtml(start.id || 'start'),
    START_KICKER: escapeHtml(start.kicker),
    START_HEADING: escapeHtml(start.heading),
    START_PARAGRAPHS: paragraphsHtml(start.paragraphs, town.slug),
    FAQ_ITEMS: faqItemsHtml(town.faqs),
    CTA_KICKER: escapeHtml(town.cta.kicker),
    CTA_HEADING: escapeHtml(town.cta.heading),
    CTA_TEXT: escapeHtml(town.cta.text),
    CTA_PRIMARY_HREF: escapeHtml(town.cta.primary.href),
    CTA_PRIMARY_LABEL: escapeHtml(town.cta.primary.label),
    CTA_SECONDARY_HREF: escapeHtml(town.cta.secondary.href),
    CTA_SECONDARY_LABEL: escapeHtml(town.cta.secondary.label)
  });
}

function main() {
  const template = fs.readFileSync(templatePath, 'utf8');
  const netlify = fs.readFileSync(netlifyPath, 'utf8');
  const files = fs.readdirSync(townsDir).filter((name) => name.endsWith('.json')).sort();
  if (files.length === 0) throw new Error('No town files in Brandible/locations/towns');

  files.forEach((name) => {
    const filePath = path.join(townsDir, name);
    const town = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const wordCount = validate(town, name, netlify);
    const html = renderTown(town, template);
    if (html.includes('{{')) fail(name, 'unfilled template slot');
    if (/"@type":\s*"(?:PostalAddress|GeoCoordinates|Map)"/.test(html) || /hasMap|geo"/.test(html)) {
      fail(name, 'location pages must not include an address, geo, or map');
    }
    const outDir = path.join(__dirname, '..', town.slug);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.html'), html);
    console.log(`Wrote ${town.slug}/index.html (${wordCount} words)`);
  });
}

main();
