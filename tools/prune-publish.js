/**
 * Remove internal and draft files from the publish directory (Brandible/) at the
 * end of a Netlify build, so they are not served on the live site.
 *
 * Runs only on Netlify (NETLIFY=true) so a local `npm run build` never deletes
 * anything from the working tree. Pass --force to run it by hand on a throwaway
 * copy. Git is not touched: every file stays in the repo.
 *
 * Kept on purpose: blogs/posts/index.json and every published blogs/posts/*.md
 * (the blog pages fetch them in the browser) and admin/ (Decap CMS).
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'Brandible');
const force = process.argv.includes('--force');

if (process.env.NETLIFY !== 'true' && !force) {
  console.log('prune-publish: not a Netlify build, nothing removed.');
  process.exit(0);
}

const internal = [
  'scripts',                 // build and blog-automation tooling
  'blogs/editorial',         // voice guide, topic queue, research
  'blogs/[slug]',            // post HTML template
  'locations',               // town JSON + page template (pages are generated first)
  'env.template.js',         // unused Supabase stub
  'project-structure.md'
];

let removed = 0;
for (const rel of internal) {
  const target = path.join(root, rel);
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
    removed += 1;
    console.log(`prune-publish: removed ${rel}`);
  }
}

// Draft posts: front matter contains `draft: true`.
const postsDir = path.join(root, 'blogs', 'posts');
if (fs.existsSync(postsDir)) {
  for (const file of fs.readdirSync(postsDir)) {
    if (!file.endsWith('.md')) continue;
    const full = path.join(postsDir, file);
    const head = fs.readFileSync(full, 'utf8').split(/\r?\n---\r?\n/)[0];
    if (/^draft:\s*true\s*$/m.test(head)) {
      fs.rmSync(full);
      removed += 1;
      console.log(`prune-publish: removed draft blogs/posts/${file}`);
    }
  }
}
console.log(`prune-publish: ${removed} item(s) removed from publish dir.`);
