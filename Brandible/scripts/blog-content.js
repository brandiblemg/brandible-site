'use strict';

const fs = require('fs');
const path = require('path');

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
];

function parseFrontmatter(content) {
  const frontmatterRegex = /^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/;
  const match = String(content || '').match(frontmatterRegex);

  if (!match) {
    return { frontmatter: {}, body: String(content || '') };
  }

  const frontmatterText = match[1];
  const body = match[2];
  const frontmatter = {};
  let currentKey = null;

  frontmatterText.split('\n').forEach((line) => {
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

      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }

      if (value.startsWith('[') && value.endsWith(']')) {
        value = value
          .slice(1, -1)
          .split(',')
          .map((item) => item.trim().replace(/['"]/g, ''))
          .filter(Boolean);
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

function generateSlug(filename) {
  return String(filename || '').replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/\.md$/, '');
}

function isDraftPost(frontmatter) {
  return Boolean(frontmatter) && frontmatter.draft === true;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function isoDay(value) {
  if (!value) return null;
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function formatDisplayDate(value) {
  const day = isoDay(value);
  if (!day) return '';
  const month = MONTHS[Number(day.slice(5, 7)) - 1];
  if (!month) return '';
  return `${month} ${Number(day.slice(8, 10))}, ${day.slice(0, 4)}`;
}

function estimateReadTime(body) {
  if (!body || !String(body).trim()) return '';
  const words = String(body).trim().split(/\s+/).filter(Boolean).length;
  const minutes = Math.max(1, Math.round(words / 200));
  return `${minutes} min read`;
}

function visibleImageUrl(raw) {
  if (!raw) return '';
  const value = String(raw).trim();
  if (!value) return '';
  if (value.startsWith('https://') || value.startsWith('http://')) return value;
  return value.startsWith('/') ? value : `/${value}`;
}

function postLastmod(frontmatter, filename) {
  const fields = frontmatter || {};
  const dateMatch = String(filename || '').match(/^(\d{4}-\d{2}-\d{2})-/);
  const filenameDay = dateMatch ? dateMatch[1] : '2025-12-04';
  return (
    isoDay(fields.updated) ||
    isoDay(fields.updated_at) ||
    isoDay(fields.date_modified) ||
    isoDay(fields.date) ||
    filenameDay
  );
}

function postTime(post) {
  const raw = post && post.frontmatter ? post.frontmatter.date : '';
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) return parsed;
  const day = isoDay(post && post.filename);
  const fallback = day ? Date.parse(`${day}T00:00:00Z`) : 0;
  return Number.isNaN(fallback) ? 0 : fallback;
}

function sortNewest(posts) {
  return posts.slice().sort((a, b) => postTime(b) - postTime(a) || b.filename.localeCompare(a.filename));
}

function loadMarkdownPosts(postsDir) {
  if (!fs.existsSync(postsDir)) return [];
  return fs
    .readdirSync(postsDir)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((filename) => {
      const raw = fs.readFileSync(path.join(postsDir, filename), 'utf8');
      const parsed = parseFrontmatter(raw);
      const frontmatter = parsed.frontmatter;
      return {
        filename,
        slug: generateSlug(filename),
        frontmatter,
        body: parsed.body,
        published: Boolean(frontmatter.title) && !isDraftPost(frontmatter)
      };
    });
}

module.exports = {
  parseFrontmatter,
  generateSlug,
  isDraftPost,
  escapeHtml,
  isoDay,
  formatDisplayDate,
  estimateReadTime,
  visibleImageUrl,
  postLastmod,
  sortNewest,
  loadMarkdownPosts
};
