'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadFacts, buildAllowlist, factsForPrompt, moneySetHas } = require('./facts');
const { buildAllowedClaims, isAbsoluteUpgrade, toSafeWording, toPlainDisplayText } = require('./allowed-claims');
const {
  assembleArticle,
  resolveClaimTokens,
  renderCitedClaim,
  buildSourcedClaims,
  mergeNonSourcedClaims,
  refreshAssemblyState,
  unwrapClaimTokenWrappers,
  SOURCE_LINK_LABEL,
  citationMarkup
} = require('./assemble');
const {
  validateGeneratedArticle,
  assertRevisionResolutions,
  stampProblems,
  splitSentences,
  excerptSupportsClaim,
  boundExcerptSupportsClaim
} = require('./validate');
const { applySafetyFallback, collectSafetyRepairs, dedupeInternalLink, MAX_DELETED_SEGMENTS, MAX_DETERMINISTIC_ROUNDS, runDeterministicRepairsToFixedPoint, compileRepairs, quotedFromMessage } = require('./safety-fallback');
const { segmentMarkdownSentences, isMarkdownHeading } = require('./segments');
const { extractMarkdownLinks, extractMarkdownHrefs } = require('./markdown-links');
const { conciseGeminiError } = require('../blog-image-check');
const {
  GENERATION_TOOL_NAME,
  REVISION_TOOL_NAME,
  GENERATION_INPUT_SCHEMA,
  REVISION_INPUT_SCHEMA,
  CLAIM_KIND_ENUM,
  extractAnthropicToolInput,
  validateToolInput,
  completeAnthropicStructured
} = require('./anthropic-structured');
const {
  topicNeedsResearch,
  topicProductScope,
  topicAllowedProducts,
  productsCompatible,
  sourceFitsTopic
} = require('./research');
const { parseQueueTopics, findTopic } = require('./queue');
const { occupiedTopicIdsFromCms, titlesMatchTopic, eligibleTopics } = require('../blog-automation');

const EDITORIAL_DIR = path.resolve(__dirname, '../../blogs/editorial');

let failed = 0;

function assert(name, condition, detail) {
  if (condition) {
    console.log(`PASS  ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ''}`);
}

function hasCode(problems, code) {
  return problems.some((item) => item.code === code);
}

function gbpPack() {
  return {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://support.google.com/business/answer/7091?hl=en',
        title: 'Tips to improve your local ranking on Google',
        excerpt:
          'Local results are mainly based on relevance, distance, and popularity. Together, these factors help Google find the best match for customers searches. Businesses with complete and accurate info are more likely to show up in local search results.'
      }
    ]
  };
}

function adsPack() {
  return {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://support.google.com/google-ads/answer/1722122',
        title: 'About Ad Rank',
        excerpt:
          'Google Ads uses Ad Rank to determine whether your ad is eligible to show and where it appears. Ad Rank is recalculated each time your ad is eligible to compete in an auction.'
      }
    ]
  };
}

function baseFields() {
  return {
    title: 'Why local businesses struggle to get found',
    slug: 'why-local-businesses-struggle-to-get-found',
    meta_title: 'Why local businesses struggle to get found',
    meta_description:
      'A practical look at the listing gaps that keep a local business from showing up, and what to fix before spending on ads.',
    excerpt: 'Most of the work is on the listing and the site, not on a new campaign.',
    category: 'SEO'
  };
}

function approvedClaimSentence(claim) {
  return String((claim && (claim.safe_wording || claim.claim)) || '').replace(/\s+/g, ' ').trim();
}

function tokenAfterClaim(claim) {
  return `${approvedClaimSentence(claim)} {{${claim.id}}}`;
}

function adsVoiceAround(claim) {
  return [
    'Keeping spend honest matters.',
    tokenAfterClaim(claim),
    'That does not mean raising the bid first.'
  ].join(' ');
}

function editorialAround(claim) {
  return [
    "There's no way Brandible can skip the mechanics.",
    tokenAfterClaim(claim),
    'That does not mean raising the bid first.'
  ].join(' ');
}

const OPERATIONAL_PADDING = [
  'A shop can get the listing honest before it spends another dollar on ads.',
  'The order of operations is still the listing, the site, then the campaign.',
  'Keep notes on what you changed and look at the phone log afterward.',
  'None of that requires a new slogan or a new platform rule.',
  'Write down who answers the phone, how fast they answer, and whether the page matches the promise you made in the ad.'
].join(' ');

function validGenerationPayload() {
  return {
    title: 'Why local businesses struggle to get found',
    slug: 'why-local-businesses-struggle-to-get-found',
    meta_title: 'Why local businesses struggle to get found',
    meta_description: 'A practical look at listing gaps that keep a local business from showing up.',
    excerpt: 'Most of the work is on the listing and the site, not on a new campaign.',
    category: 'SEO',
    body: '## Local ranking\n\nFix the listing first.\n',
    claims: [{ claim: 'Listings matter more than a new campaign.', kind: 'opinion' }],
    cta: {
      names_brandible: true,
      fit_case: 'If tracking is not in place, Brandible can set it up.',
      walk_away_case: 'If tracking is already in place, you may not need Brandible.'
    }
  };
}

function validRevisionPayload() {
  return {
    ...validGenerationPayload(),
    resolutions: [
      {
        failure_id: 'V9_QUANTIFIER_1',
        action: 'deleted',
        resulting_sentence: 'deleted'
      }
    ]
  };
}

function markdownSegmentFixtures() {
  const headingUnits = segmentMarkdownSentences(
    [
      'That depends on what the site actually has.',
      '',
      '### No Reviews',
      '',
      '[Prominence means how well-known a business is.](https://support.google.com/business/answer/7091?hl=en)'
    ].join('\n')
  );
  assert(
    'commentary before ### is its own sentence',
    headingUnits[0] === 'That depends on what the site actually has.',
    JSON.stringify(headingUnits)
  );
  assert(
    '### heading is its own unit',
    headingUnits[1] === '### No Reviews' && isMarkdownHeading(headingUnits[1]),
    JSON.stringify(headingUnits)
  );
  assert(
    'canonical citation beginning with [ is its own unit',
    headingUnits[2] ===
      '[Prominence means how well-known a business is.](https://support.google.com/business/answer/7091?hl=en)' &&
      headingUnits.length === 3,
    JSON.stringify(headingUnits)
  );

  const adjacentUnits = segmentMarkdownSentences(
    [
      'That depends on what the site actually has.',
      '### No Reviews',
      '[Prominence means how well-known a business is.](https://support.google.com/business/answer/7091?hl=en)'
    ].join('\n')
  );
  assert(
    'headings stay separate from adjacent prose without blank lines',
    adjacentUnits.length === 3 &&
      adjacentUnits[0] === 'That depends on what the site actually has.' &&
      adjacentUnits[1] === '### No Reviews' &&
      adjacentUnits[2].startsWith('[Prominence means'),
    JSON.stringify(adjacentUnits)
  );

  const proseUnits = segmentMarkdownSentences(
    'Sentence one. Sentence two. [Approved fact](https://example.com/fact). Sentence four.'
  );
  assert(
    'ordinary multi-sentence paragraphs still segment correctly',
    proseUnits.length === 4 &&
      proseUnits[0] === 'Sentence one.' &&
      proseUnits[1] === 'Sentence two.' &&
      proseUnits[2] === '[Approved fact](https://example.com/fact).' &&
      proseUnits[3] === 'Sentence four.',
    JSON.stringify(proseUnits)
  );

  const validateSrc = fs.readFileSync(path.join(__dirname, 'validate.js'), 'utf8');
  const fallbackSrc = fs.readFileSync(path.join(__dirname, 'safety-fallback.js'), 'utf8');
  const catalogSrc = fs.readFileSync(path.join(__dirname, 'catalog.js'), 'utf8');
  const linksSrc = fs.readFileSync(path.join(__dirname, 'markdown-links.js'), 'utf8');
  assert(
    'validator and fallback use the shared Markdown segmenter',
    /require\('\.\/segments'\)/.test(validateSrc) &&
      /require\('\.\/segments'\)/.test(fallbackSrc) &&
      !/function splitSentences/.test(validateSrc) &&
      !/function splitSentences/.test(fallbackSrc)
  );
  assert(
    'catalog and validate use the bounded Markdown-link parser',
    /require\('\.\/markdown-links'\)/.test(catalogSrc) &&
      /require\('\.\/markdown-links'\)/.test(validateSrc) &&
      /extractMarkdownLinks\(body\)/.test(validateSrc) &&
      /INLINE_LINK_RE/.test(linksSrc) &&
      !validateSrc.includes('[^\\]]+') &&
      !catalogSrc.includes('[^\\]]*')
  );

  markdownLinkFixtures();
}

function markdownLinkFixtures() {
  const valid = extractMarkdownLinks('[valid link](https://example.com)');
  assert(
    '[valid link](https://example.com) parses',
    valid.length === 1 && valid[0].label === 'valid link' && valid[0].href === 'https://example.com',
    JSON.stringify(valid)
  );

  const broken = extractMarkdownLinks('[broken link\n\nlater prose](https://example.com)');
  assert(
    'broken link spanning a blank line does not parse as one link',
    broken.length === 0,
    JSON.stringify(broken)
  );

  const nested = extractMarkdownLinks('[outer [nested] label](https://example.com)');
  assert(
    'nested brackets in a label do not parse as a valid canonical link',
    nested.length === 0,
    JSON.stringify(nested)
  );

  const twoInOne = extractMarkdownLinks(
    'See [one](https://example.com/a) and [two](https://example.com/b) in the same sentence.'
  );
  assert(
    'two valid links in one ordinary paragraph parse independently',
    twoInOne.length === 2 &&
      twoInOne[0].label === 'one' &&
      twoInOne[0].href === 'https://example.com/a' &&
      twoInOne[1].label === 'two' &&
      twoInOne[1].href === 'https://example.com/b' &&
      twoInOne[0].segment === twoInOne[1].segment,
    JSON.stringify(twoInOne)
  );

  const internal = extractMarkdownLinks(
    'Start with [website design](/services/web-design/) if the site is the leak.'
  );
  assert(
    'internal catalog links continue to parse',
    internal.length === 1 &&
      internal[0].label === 'website design' &&
      internal[0].href === '/services/web-design/' &&
      extractMarkdownHrefs('Start with [website design](/services/web-design/) if the site is the leak.')[0] ===
        '/services/web-design/',
    JSON.stringify(internal)
  );
}

function extractNamedFunction(src, name) {
  const needle = `function ${name}(`;
  const start = src.indexOf(needle);
  if (start === -1) throw new Error(`missing ${name}`);
  const brace = src.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${name}`);
}

function evalNamedFunction(src, name) {
  const fnSrc = extractNamedFunction(src, name);
  return new Function(`${fnSrc}\nreturn ${name};`)();
}

function featuredImageUrlFixtures() {
  const rendererSrc = fs.readFileSync(
    path.join(__dirname, '../../assets/js/blog-post-renderer.js'),
    'utf8'
  );
  const visibleFeaturedImageUrl = evalNamedFunction(rendererSrc, 'visibleFeaturedImageUrl');
  const socialImageUrl = evalNamedFunction(rendererSrc, 'socialImageUrl');
  const imgSrcAssign = rendererSrc.match(/const imgSrc = ([^;]+);/);
  const socialFnSrc = extractNamedFunction(rendererSrc, 'socialImageUrl');
  const visibleFnSrc = extractNamedFunction(rendererSrc, 'visibleFeaturedImageUrl');
  const postsGenSrc = fs.readFileSync(path.join(__dirname, '../generate-blog-posts.js'), 'utf8');
  const getImageUrlSrc = extractNamedFunction(postsGenSrc, 'getImageUrl');

  assert(
    'article hero uses visibleFeaturedImageUrl, not a production-domain rewrite',
    imgSrcAssign &&
      imgSrcAssign[1].trim() === 'visibleFeaturedImageUrl(frontmatter.featured_image)' &&
      !/`https:\/\/www\.brandiblemg\.com\$\{frontmatter\.featured_image\}`/.test(rendererSrc),
    imgSrcAssign && imgSrcAssign[0]
  );
  assert(
    'socialImageUrl still rewrites local paths to the Brandible production origin',
    /https:\/\/www\.brandiblemg\.com/.test(socialFnSrc) &&
      !/visibleFeaturedImageUrl/.test(socialFnSrc),
    socialFnSrc
  );
  assert(
    'visible featured image helper does not hardcode the production origin',
    !/brandiblemg\.com/.test(visibleFnSrc),
    visibleFnSrc
  );
  assert(
    'static OG image helper still uses the Brandible production origin',
    /https:\/\/www\.brandiblemg\.com/.test(getImageUrlSrc),
    getImageUrlSrc
  );

  assert(
    'local visible featured image remains root-relative',
    visibleFeaturedImageUrl('/assets/blog-images/example.webp') === '/assets/blog-images/example.webp' &&
      visibleFeaturedImageUrl('assets/blog-images/example.webp') === '/assets/blog-images/example.webp'
  );
  assert(
    'absolute external featured image remains absolute',
    visibleFeaturedImageUrl('https://cdn.example.com/cover.webp') === 'https://cdn.example.com/cover.webp' &&
      visibleFeaturedImageUrl('http://cdn.example.com/cover.webp') === 'http://cdn.example.com/cover.webp'
  );
  assert(
    'social/OG image remains absolute Brandible production URL',
    socialImageUrl({ featured_image: '/assets/blog-images/example.webp' }) ===
      'https://www.brandiblemg.com/assets/blog-images/example.webp' &&
      socialImageUrl({ featured_image: 'assets/blog-images/example.webp' }) ===
        'https://www.brandiblemg.com/assets/blog-images/example.webp' &&
      socialImageUrl({
        og_image: '/assets/blog-images/og.webp',
        featured_image: '/assets/blog-images/example.webp'
      }) === 'https://www.brandiblemg.com/assets/blog-images/og.webp' &&
      socialImageUrl({ featured_image: 'https://cdn.example.com/cover.webp' }) ===
        'https://cdn.example.com/cover.webp'
  );
}

async function structuredOutputFixtures() {
  const validInput = validGenerationPayload();
  const malformedText =
    '{"title": "broken", "body": "Expected \',\' or \'}\' after property value in JSON at position 1663"';

  const mixedPayload = {
    content: [
      { type: 'text', text: malformedText },
      { type: 'tool_use', name: GENERATION_TOOL_NAME, input: validInput }
    ]
  };
  const mixed = extractAnthropicToolInput(mixedPayload, GENERATION_TOOL_NAME);
  assert(
    'malformed free-form text is ignored when tool_use is present',
    mixed.ok === true && mixed.input === validInput,
    JSON.stringify(mixed)
  );

  const correct = extractAnthropicToolInput(
    {
      content: [{ type: 'tool_use', name: GENERATION_TOOL_NAME, input: validInput }]
    },
    GENERATION_TOOL_NAME
  );
  assert(
    'correct tool name with valid object succeeds',
    correct.ok === true && correct.input === validInput,
    JSON.stringify(correct)
  );

  const missing = extractAnthropicToolInput(
    { content: [{ type: 'text', text: malformedText }] },
    GENERATION_TOOL_NAME
  );
  assert(
    'missing tool_use fails clearly',
    missing.ok === false && /submit_blog_draft/.test(missing.error),
    JSON.stringify(missing)
  );

  const wrongName = extractAnthropicToolInput(
    {
      content: [
        { type: 'text', text: malformedText },
        { type: 'tool_use', name: GENERATION_TOOL_NAME, input: validInput }
      ]
    },
    REVISION_TOOL_NAME
  );
  assert(
    'wrong tool name fails clearly',
    wrongName.ok === false && /submit_blog_revision/.test(wrongName.error),
    JSON.stringify(wrongName)
  );

  assert(
    'generation schema does not permit sourced_fact',
    !CLAIM_KIND_ENUM.includes('sourced_fact') &&
      !(GENERATION_INPUT_SCHEMA.properties.claims.items.properties.kind.enum || []).includes('sourced_fact')
  );
  const sourcedFactErrors = validateToolInput(
    {
      ...validInput,
      claims: [{ claim: 'Primary category is one of the most important ranking factors.', kind: 'sourced_fact' }]
    },
    GENERATION_INPUT_SCHEMA
  );
  assert(
    'generation schema rejects sourced_fact',
    sourcedFactErrors.some((item) => /kind/.test(item) && /sourced_fact|first_party|hypothetical|opinion/.test(item)),
    sourcedFactErrors.join(' | ')
  );

  assert(
    'revision schema requires resolutions',
    (REVISION_INPUT_SCHEMA.required || []).includes('resolutions')
  );
  const missingResolutions = validateToolInput(validGenerationPayload(), REVISION_INPUT_SCHEMA);
  assert(
    'revision schema rejects a payload without resolutions',
    missingResolutions.some((item) => /resolutions is required/.test(item)),
    missingResolutions.join(' | ')
  );
  const validRevisionErrors = validateToolInput(validRevisionPayload(), REVISION_INPUT_SCHEMA);
  assert(
    'revision schema accepts a complete revision payload',
    validRevisionErrors.length === 0,
    validRevisionErrors.join(' | ')
  );

  const previousFetch = global.fetch;
  let capturedBody = null;
  global.fetch = async (url, options) => {
    capturedBody = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => mixedPayload
    };
  };
  try {
    const structured = await completeAnthropicStructured({
      model: 'claude-test',
      apiKey: 'test-key',
      prompt: 'Return the draft.',
      toolName: GENERATION_TOOL_NAME,
      inputSchema: GENERATION_INPUT_SCHEMA
    });
    assert(
      'completeAnthropicStructured uses tool_use.input and ignores malformed text',
      structured === validInput,
      JSON.stringify(structured)
    );
    assert(
      'completeAnthropicStructured forces strict tool_choice',
      capturedBody &&
        capturedBody.tools &&
        capturedBody.tools[0] &&
        capturedBody.tools[0].strict === true &&
        capturedBody.tool_choice &&
        capturedBody.tool_choice.type === 'tool' &&
        capturedBody.tool_choice.name === GENERATION_TOOL_NAME,
      JSON.stringify(capturedBody && { tools: capturedBody.tools, tool_choice: capturedBody.tool_choice })
    );
  } finally {
    global.fetch = previousFetch;
  }

  assert(
    'fixed-point runner allows at most 8 deterministic rounds',
    MAX_DETERMINISTIC_ROUNDS === 8
  );

  const draftSrc = fs.readFileSync(path.join(__dirname, '../draft-blog.js'), 'utf8');
  const completeArticleSrc = draftSrc.slice(
    draftSrc.indexOf('async function completeArticle'),
    draftSrc.indexOf('function askTopic')
  );
  const generateFromTopicSrc = draftSrc.slice(
    draftSrc.indexOf('async function generateFromTopic'),
    draftSrc.indexOf('async function main')
  );
  const anthropicBranch = completeArticleSrc.split("if (provider === 'anthropic')")[1] || '';
  const anthropicOnly = anthropicBranch.split('return parseModelJson')[0] || '';
  assert(
    'Anthropic generation and revision do not call parseModelJson',
    /completeAnthropicStructured/.test(anthropicOnly) && !/parseModelJson/.test(anthropicOnly),
    anthropicOnly.slice(0, 400)
  );
  assert(
    'generateFromTopic does not call parseModelJson',
    /completeArticle\(/.test(generateFromTopicSrc) && !/parseModelJson/.test(generateFromTopicSrc),
    generateFromTopicSrc.match(/let parsed[\s\S]{0,200}/)
      ? generateFromTopicSrc.match(/let parsed[\s\S]{0,200}/)[0]
      : 'generateFromTopic missing parsed assignment'
  );
  assert(
    'generateFromTopic has exactly one revision completion',
    (generateFromTopicSrc.match(/mode: 'revision'/g) || []).length === 1 &&
      (generateFromTopicSrc.match(/mode: 'generation'/g) || []).length === 1,
    generateFromTopicSrc.match(/mode: '[^']+'/g) && generateFromTopicSrc.match(/mode: '[^']+'/g).join(', ')
  );
  assert(
    'deterministic generateFromTopic skips the revision model call',
    /Skipping model revision/.test(generateFromTopicSrc) &&
      /if \(!deterministic\)/.test(generateFromTopicSrc)
  );
  assert(
    'deterministic generateFromTopic uses the fixed-point repair runner',
    /runDeterministicRepairsToFixedPoint/.test(generateFromTopicSrc) &&
      !/applySafetyFallback\(/.test(generateFromTopicSrc)
  );
  const automationSrc = fs.readFileSync(path.join(__dirname, '../blog-automation.js'), 'utf8');
  assert(
    'GitHub automation does not force --deterministic',
    !/'--deterministic'/.test(automationSrc) &&
      !/mode: 'revision'/.test(automationSrc) &&
      /One revision pass when the first structured draft fails validation/.test(automationSrc) &&
      /draft-blog\.js'\)\s*,\s*\['--topic',\s*topic\.id\]/.test(automationSrc)
  );

  geminiPreflightFixtures();
}

function geminiPreflightFixtures() {
  const workflowSrc = fs.readFileSync(path.join(__dirname, '../../../.github/workflows/blog-draft.yml'), 'utf8');
  const checkPath = path.join(__dirname, '../blog-image-check.js');
  const checkSrc = fs.readFileSync(checkPath, 'utf8');
  const preflightIdx = workflowSrc.indexOf('name: Gemini preflight');
  const generateIdx = workflowSrc.indexOf('name: Generate draft package');
  const switchIdx = workflowSrc.indexOf('name: Check automation switch');
  const installIdx = workflowSrc.indexOf('run: npm ci');
  assert(
    'workflow runs Gemini preflight before Generate draft package',
    preflightIdx !== -1 && generateIdx !== -1 && preflightIdx < generateIdx &&
      /run: node Brandible\/scripts\/blog-image-check\.js/.test(workflowSrc),
    'Gemini preflight step missing or out of order'
  );
  assert(
    'automation switch runs before npm ci and Gemini preflight',
    switchIdx !== -1 && installIdx !== -1 && switchIdx < installIdx && switchIdx < preflightIdx &&
      /BLOG_AUTOMATION_ENABLED/.test(workflowSrc.slice(switchIdx, installIdx)),
    'automation switch is missing or ordered after install'
  );
  assert(
    'install, Gemini preflight, and draft generation are skipped when automation is disabled',
    /name: Install dependencies\n\s+if: steps\.automation\.outputs\.enabled == 'true'/.test(workflowSrc) &&
      /name: Gemini preflight\n\s+if: steps\.automation\.outputs\.enabled == 'true'/.test(workflowSrc) &&
      /name: Generate draft package\n\s+if: steps\.automation\.outputs\.enabled == 'true'/.test(workflowSrc),
    'expensive steps are not gated on the automation switch'
  );
  assert(
    'workflow runs only on workflow_dispatch (no GitHub cron)',
    !/^\s*schedule\s*:/m.test(workflowSrc) && /^\s*workflow_dispatch\s*:/m.test(workflowSrc),
    'workflow must be started by workflow_dispatch and must not define a schedule'
  );
  assert(
    'preflight script uses the shared Gemini client and env helpers',
    /require\('\.\/blog-image\/gemini'\)/.test(checkSrc) &&
      /generateContent/.test(checkSrc) &&
      /getGeminiApiKey/.test(checkSrc) &&
      /getBriefModel/.test(checkSrc) &&
      /Reply with OK/.test(checkSrc) &&
      /Gemini preflight passed:/.test(checkSrc)
  );

  const authError = conciseGeminiError(
    new Error(
      'Gemini request failed (400) for gemini-3.6-flash: {"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}'
    )
  );
  assert(
    'preflight error extracts a concise API-key failure',
    /Gemini authentication failed/.test(authError) &&
      /API key not valid/.test(authError) &&
      !/"error"/.test(authError),
    authError
  );

  const missingKey = spawnSync(process.execPath, [checkPath], {
    env: { ...process.env, GEMINI_API_KEY: '' },
    encoding: 'utf8'
  });
  assert(
    'missing GEMINI_API_KEY fails before a Gemini request',
    missingKey.status === 1 && /GEMINI_API_KEY is not set/.test(String(missingKey.stderr || '')),
    JSON.stringify({ status: missingKey.status, stdout: missingKey.stdout, stderr: missingKey.stderr })
  );
}

async function run() {
  const facts = loadFacts(EDITORIAL_DIR);
  const allowlist = buildAllowlist(facts);
  const catalog = { posts: [], services: [], core: [] };
  const cmsCategories = ['Marketing', 'Web Design', 'SEO', 'Social Media', 'Business Tips', 'Case Studies'];

  assert('allowlist includes 750', allowlist.money.has(750));
  assert('allowlist includes 4.02', moneySetHas(allowlist, 4.02));
  assert('allowlist includes 0.19', moneySetHas(allowlist, 0.19));
  assert('allowlist does not include 3000', !moneySetHas(allowlist, 3000) && !allowlist.money.has(3000));
  assert('allowlist includes 15 percent', allowlist.percents.has(15));
  assert('allowlist includes 95 percent', allowlist.percents.has(95));
  assert('allowlist includes 250 customers', allowlist.counts.has(250));
  assert('allowlist includes PEAC 1963 impressions', allowlist.counts.has(1963));
  assert('allowlist does not treat 0.19 cents as a count of 19', !allowlist.counts.has(19));

  const sanitized = JSON.parse(factsForPrompt(facts, allowlist));
  const digitalDisplay = sanitized.services['digital-marketing'].price_display;
  assert(
    'sanitized digital-marketing price_display does not contain 3000',
    !/3,?000/.test(digitalDisplay),
    `got ${digitalDisplay}`
  );
  assert('sanitized digital-marketing price_display keeps 750', /750/.test(digitalDisplay), `got ${digitalDisplay}`);

  const allowed = buildAllowedClaims(gbpPack());
  assert('allowed_claims built from excerpt sentences', allowed.length >= 1, `count=${allowed.length}`);
  assert(
    'allowed_claims preserve more likely',
    allowed.some((item) => /more likely/i.test(item.safe_wording || item.claim)),
    JSON.stringify(allowed.map((item) => item.safe_wording || item.claim))
  );
  assert(
    'allowed_claims do not upgrade to will',
    allowed.every((item) => !/\bwill\b/i.test(item.safe_wording || item.claim))
  );
  assert('allowed_claims require citation', allowed.every((item) => item.requires_citation === true));
  assert(
    'isAbsoluteUpgrade catches more likely -> will',
    isAbsoluteUpgrade('Businesses are more likely to show up.', 'Businesses will show up.')
  );
  assert(
    'isAbsoluteUpgrade allows more likely -> more likely',
    !isAbsoluteUpgrade('Businesses are more likely to show up.', 'Businesses are more likely to show up.')
  );

  const emptyTopic = { title: 'Why local businesses struggle to get found', service: 'Digital Marketing', type: 'evergreen' };

  function ctx(sourcePack, allowedClaims, catalogOverride) {
    return {
      facts,
      catalog: catalogOverride || catalog,
      sourcePack,
      topic: emptyTopic,
      allowlist,
      allowedClaims: allowedClaims || buildAllowedClaims(sourcePack),
      cmsCategories
    };
  }

  const adsAllowed = buildAllowedClaims(adsPack());
  const adsClaim = adsAllowed[0];
  const resolved = resolveClaimTokens(adsVoiceAround(adsClaim), adsAllowed);
  assert('claim token is removed during resolution', !resolved.text.includes(`{{${adsClaim.id}}}`), resolved.text);
  assert(
    'renderer inserts reader-facing markdown citation',
    resolved.text.includes(`](${adsClaim.url})`) && resolved.text.includes(`[${SOURCE_LINK_LABEL}](`),
    resolved.text
  );
  assert(
    'renderer keeps approved wording as Brandible prose, not as the link label',
    resolved.text.includes((adsClaim.safe_wording || adsClaim.claim).replace(/[.!?]$/, '')) &&
      (resolved.text.match(/\[[^\]]+\]\([^)]+\)/g) || []).every((item) => item.startsWith(`[${SOURCE_LINK_LABEL}](`)),
    resolved.text
  );

  const foreignUrl = 'https://example.com/not-the-approved-source';
  const linkedEvidencePack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: adsClaim.url,
        title: 'About Ad Rank',
        excerpt: 'Ad Rank is recalculated each time your ad is eligible to compete in an auction.',
        evidence: [
          {
            about: 'ad rank',
            quote: `[Google Ads uses Ad Rank to determine whether your ad is eligible to show and where it appears.](${foreignUrl})`
          }
        ]
      }
    ]
  };
  const linkedEvidenceClaims = buildAllowedClaims(linkedEvidencePack);
  const linkedEvidenceClaim = linkedEvidenceClaims.find((item) => /ad rank to determine/i.test(item.evidence));
  assert('markdown evidence still stored verbatim', linkedEvidenceClaim && linkedEvidenceClaim.evidence.includes(foreignUrl));
  assert(
    'safe_wording strips research markdown links to plain claim text',
    linkedEvidenceClaim &&
      linkedEvidenceClaim.safe_wording ===
        'Google Ads uses Ad Rank to determine whether your ad is eligible to show and where it appears.' &&
      !linkedEvidenceClaim.safe_wording.includes(foreignUrl) &&
      !/\[/.test(linkedEvidenceClaim.safe_wording),
    linkedEvidenceClaim && linkedEvidenceClaim.safe_wording
  );

  const citedFromMarkdown = resolveClaimTokens(tokenAfterClaim(linkedEvidenceClaim), linkedEvidenceClaims);
  const citedLinks = citedFromMarkdown.text.match(/\[[^\]]+\]\([^)]+\)/g) || [];
  assert(
    'renderer ignores research URL and links with allowed.url',
    citedFromMarkdown.text.includes(`](${adsClaim.url})`) && !citedFromMarkdown.text.includes(foreignUrl),
    citedFromMarkdown.text
  );
  assert(
    'rendered AC claim contains exactly one short Source marker',
    citedLinks.length === 1 && citedLinks[0] === `[${SOURCE_LINK_LABEL}](${adsClaim.url})`,
    JSON.stringify(citedLinks)
  );

  assert(
    'toSafeWording strips an unmatched leading citation bracket',
    toSafeWording("[There's no way to request or pay for a better local ranking on Google.") ===
      "There's no way to request or pay for a better local ranking on Google."
  );

  const unmatchedBracketPack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://support.google.com/business/answer/7091?hl=en',
        title: 'Tips to improve your local ranking on Google',
        excerpt: 'Local results are mainly based on relevance, distance, and popularity.',
        evidence: [
          {
            about: 'paid ranking',
            quote: "[There's no way to request or pay for a better local ranking on Google."
          }
        ]
      }
    ]
  };
  const unmatchedClaims = buildAllowedClaims(unmatchedBracketPack);
  const unmatchedClaim = unmatchedClaims.find((item) => /no way to request or pay/i.test(item.evidence));
  const unmatchedRendered = resolveClaimTokens(
    `Start with the listing. ${tokenAfterClaim(unmatchedClaim)}`,
    unmatchedClaims
  );
  assert(
    'unmatched leading bracket does not survive in safe_wording',
    unmatchedClaim && !unmatchedClaim.safe_wording.startsWith('[') && !unmatchedClaim.safe_wording.includes('[['),
    unmatchedClaim && unmatchedClaim.safe_wording
  );
  assert(
    'rendered sentence does not retain malformed Markdown',
    unmatchedRendered.text.includes(`](${unmatchedClaim.url})`) &&
      !unmatchedRendered.text.includes('[[') &&
      !/^\s*\[There's no way/m.test(unmatchedRendered.text) &&
      (unmatchedRendered.text.match(/\[[^\]]+\]\([^)]+\)/g) || []).length === 1,
    unmatchedRendered.text
  );

  const quotedWrapper = '"[Google Ads uses Ad Rank to determine whether your ad is eligible to show and where it appears.]"';
  assert(
    'quoted citation wrapper becomes plain claim text',
    toPlainDisplayText(quotedWrapper) ===
      'Google Ads uses Ad Rank to determine whether your ad is eligible to show and where it appears.' &&
      !toPlainDisplayText(quotedWrapper).includes('http'),
    toPlainDisplayText(quotedWrapper)
  );
  const quotedRendered = renderCitedClaim(
    {
      safe_wording: toSafeWording(quotedWrapper),
      url: adsClaim.url,
      requires_citation: true
    },
    { cite: true }
  );
  assert(
    'quoted citation wrapper renders a clean canonical Source marker',
    quotedRendered === `[${SOURCE_LINK_LABEL}](${adsClaim.url})` &&
      !quotedRendered.includes('[[') &&
      (quotedRendered.match(/\[[^\]]+\]\([^)]+\)/g) || []).length === 1,
    quotedRendered
  );

  const nestedArtifact = `[[Google Ads uses Ad Rank to determine whether your ad is eligible to show and where it appears.](${foreignUrl})]`;
  const nestedPlain = toPlainDisplayText(nestedArtifact);
  const nestedRendered = renderCitedClaim(
    {
      safe_wording: toSafeWording(nestedArtifact),
      url: adsClaim.url,
      requires_citation: true
    },
    { cite: true }
  );
  assert(
    'nested bracket artifact cannot produce [[text](url)',
    !nestedPlain.startsWith('[') &&
      !nestedPlain.includes(foreignUrl) &&
      !nestedRendered.includes('[[') &&
      nestedRendered === `[${SOURCE_LINK_LABEL}](${adsClaim.url})` &&
      (nestedRendered.match(/\[[^\]]+\]\([^)]+\)/g) || []).length === 1,
    `${nestedPlain} | ${nestedRendered}`
  );

  const fakeModelClaims = [
    { claim: 'Invented Google ranking guarantee.', kind: 'sourced_fact', source_id: 'S9', allowed_claim_id: 'AC99' },
    { claim: 'If tracking is already in place, you may not need Brandible.', kind: 'opinion', source_id: null }
  ];
  const sourced = buildSourcedClaims(resolved.rendered, adsAllowed);
  const merged = mergeNonSourcedClaims(fakeModelClaims, sourced);
  assert(
    'programmatic ledger uses allowed_claim_id from the token',
    sourced.length === 1 && sourced[0].allowed_claim_id === adsClaim.id && sourced[0].source_id === adsClaim.source_id,
    JSON.stringify(sourced)
  );
  assert(
    'programmatic ledger wording is the user-facing Brandible sentence',
    sourced[0].claim === approvedClaimSentence(adsClaim)
  );
  assert(
    'model sourced_fact rows are discarded',
    merged.every((item) => item.claim !== 'Invented Google ranking guarantee.')
  );
  assert('non-sourced claims are kept', merged.some((item) => item.kind === 'opinion'));

  const unapproved = {
    ...baseFields(),
    body: [
      'A listing that is incomplete will not help the phone ring.',
      '',
      'Brandible typical monthly digital marketing engagements run $750–$3,000+/month.',
      '',
      'If the listing is already converting, you may not need Brandible. If that gap is still open, Brandible can help.'
    ].join('\n'),
    claims: [],
    cta: {
      names_brandible: true,
      fit_case: 'If that gap is still open, Brandible can help.',
      walk_away_case: 'If the listing is already converting, you may not need Brandible.'
    }
  };
  const unapprovedProblems = validateGeneratedArticle(unapproved, ctx({ needed: false, sources: [] }, []));
  assert(
    'V1 flags unapproved $3,000',
    hasCode(unapprovedProblems, 'V1_UNAPPROVED_FIRST_PARTY_NUMBER'),
    unapprovedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const labeledApproved = {
    ...baseFields(),
    body: [
      'Start with the listing, then the site.',
      '',
      'Brandible website projects typically start at $2,000.',
      '',
      'If the listing is already converting, you may not need Brandible. If that gap is still open, Brandible can help.'
    ].join('\n'),
    claims: [
      {
        claim: 'Brandible website projects typically start at $2,000.',
        kind: 'first_party',
        source_id: null,
        allowed_claim_id: null
      }
    ],
    cta: {
      names_brandible: true,
      fit_case: 'If that gap is still open, Brandible can help.',
      walk_away_case: 'If the listing is already converting, you may not need Brandible.'
    }
  };
  const labeledProblems = validateGeneratedArticle(labeledApproved, ctx({ needed: false, sources: [] }, []));
  assert(
    'approved labeled $2,000 is not V1',
    !hasCode(labeledProblems, 'V1_UNAPPROVED_FIRST_PARTY_NUMBER'),
    labeledProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const noCta = {
    ...baseFields(),
    body: [
      'Fix the listing first.',
      '',
      'Brandible can rebuild the profile and the site that sits behind it. Book a call if you want help.'
    ].join('\n'),
    claims: [],
    cta: { names_brandible: true, fit_case: '', walk_away_case: '' }
  };
  const ctaProblems = validateGeneratedArticle(assembleArticle(noCta, []), ctx({ needed: false, sources: [] }, []));
  assert(
    'V2 flags CTA without walk-away contract',
    hasCode(ctaProblems, 'V2_CTA_SELF_QUALIFY'),
    ctaProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const ctaAssembled = assembleArticle(
    {
      ...baseFields(),
      body: 'Fix the listing first.\n',
      claims: [],
      cta: {
        names_brandible: true,
        fit_case: 'If that gap is still open, Brandible can help.',
        walk_away_case: 'If the listing is already converting, you may not need Brandible.'
      }
    },
    []
  );
  assert(
    'deterministic CTA inserts walk-away',
    /may not need Brandible/i.test(ctaAssembled.body),
    ctaAssembled.body
  );
  assert(
    'deterministic CTA inserts fit case',
    /gap is still open/i.test(ctaAssembled.body),
    ctaAssembled.body
  );
  const ctaAssembledProblems = validateGeneratedArticle(ctaAssembled, ctx({ needed: false, sources: [] }, []));
  assert(
    'assembled CTA with both fields is not V2',
    !hasCode(ctaAssembledProblems, 'V2_CTA_SELF_QUALIFY'),
    ctaAssembledProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const missingLink = {
    ...baseFields(),
    title: 'What to check before you raise ad spend',
    slug: 'what-to-check-before-you-raise-ad-spend',
    meta_title: 'What to check before you raise ad spend',
    category: 'Marketing',
    body: [
      '## How the auction works',
      '',
      'Google Ads uses Ad Rank to determine whether your ad is eligible to show and where it appears.',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n'),
    claims: [],
    cta: {
      names_brandible: true,
      fit_case: 'If it is not, Brandible can set it up.',
      walk_away_case: 'If tracking is already in place, you may not need Brandible.'
    }
  };
  const rawFactProblems = validateGeneratedArticle(
    assembleArticle(missingLink, adsAllowed),
    ctx(adsPack(), adsAllowed)
  );
  assert(
    'V7 rejects raw platform fact outside a claim token',
    hasCode(rawFactProblems, 'V7_CLAIM_LEDGER'),
    rawFactProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const unlabeled = {
    ...baseFields(),
    body: [
      'Website projects typically start at $2,000 for a custom build.',
      '',
      'If the listing is already converting, you may not need Brandible. If that gap is still open, Brandible can help.'
    ].join('\n'),
    claims: [],
    cta: {
      names_brandible: true,
      fit_case: 'If that gap is still open, Brandible can help.',
      walk_away_case: 'If the listing is already converting, you may not need Brandible.'
    }
  };
  const unlabeledProblems = validateGeneratedArticle(unlabeled, ctx({ needed: false, sources: [] }, []));
  assert(
    'V5 flags unlabeled approved price',
    hasCode(unlabeledProblems, 'V5_UNLABELED_FIRST_PARTY'),
    unlabeledProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const gbpAllowed = buildAllowedClaims(gbpPack());
  const likely = gbpAllowed.find((item) => /more likely/i.test(item.claim));
  const upgraded = {
    ...baseFields(),
    body: [
      '## Local results',
      '',
      'Businesses with complete and accurate info will show up in local search results.',
      '',
      'If the listing is already converting, you may not need Brandible. If that gap is still open, Brandible can help.'
    ].join('\n'),
    claims: likely
      ? [
          {
            claim: 'Businesses with complete and accurate info will show up in local search results.',
            kind: 'sourced_fact',
            source_id: likely.source_id,
            allowed_claim_id: likely.id
          }
        ]
      : [],
    cta: {
      names_brandible: true,
      fit_case: 'If that gap is still open, Brandible can help.',
      walk_away_case: 'If the listing is already converting, you may not need Brandible.'
    }
  };
  const upgradeProblems = validateGeneratedArticle(upgraded, ctx(gbpPack(), gbpAllowed));
  assert(
    'V6 flags more likely upgraded to will',
    hasCode(upgradeProblems, 'V6_ABSOLUTE_WORDING'),
    upgradeProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const untracked = {
    ...baseFields(),
    body: [
      '## Content',
      '',
      "If there's no real content, there's nothing to rank.",
      '',
      'If the listing is already converting, you may not need Brandible. If that gap is still open, Brandible can help.'
    ].join('\n'),
    claims: [],
    cta: {
      names_brandible: true,
      fit_case: 'If that gap is still open, Brandible can help.',
      walk_away_case: 'If the listing is already converting, you may not need Brandible.'
    }
  };
  const untrackedProblems = validateGeneratedArticle(
    assembleArticle(untracked, gbpAllowed),
    ctx(gbpPack(), gbpAllowed)
  );
  assert(
    'V7 flags untracked platform assertion',
    hasCode(untrackedProblems, 'V7_CLAIM_LEDGER'),
    untrackedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const stronger = {
    ...baseFields(),
    body: [
      '## Categories',
      '',
      OPERATIONAL_PADDING,
      '',
      'Choose the primary category that completes the ranking formula.',
      '',
      'If the listing is already converting, you may not need Brandible. If that gap is still open, Brandible can help.'
    ].join('\n'),
    claims: [
      {
        claim: 'Primary category is one of the most important ranking factors.',
        kind: 'sourced_fact',
        source_id: 'S1',
        allowed_claim_id: gbpAllowed[0] && gbpAllowed[0].id
      }
    ],
    cta: {
      names_brandible: true,
      fit_case: 'If that gap is still open, Brandible can help.',
      walk_away_case: 'If the listing is already converting, you may not need Brandible.'
    }
  };
  const strongerProblems = validateGeneratedArticle(stronger, ctx(gbpPack(), gbpAllowed));
  assert(
    'V3 flags sourced_fact stronger than stored excerpt',
    hasCode(strongerProblems, 'V3_SOURCE_ENTAILMENT'),
    strongerProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const stamped = stampProblems([
    { code: 'V1_UNAPPROVED_FIRST_PARTY_NUMBER', message: 'Price $3,000 is not approved.' },
    { code: 'V2_CTA_SELF_QUALIFY', message: 'CTA missing walk-away.' }
  ]);
  assert('stamp assigns V1_UNAPPROVED_FIRST_PARTY_NUMBER_1', stamped[0].id === 'V1_UNAPPROVED_FIRST_PARTY_NUMBER_1');
  assert('stamp assigns V2_CTA_SELF_QUALIFY_1', stamped[1].id === 'V2_CTA_SELF_QUALIFY_1');

  const missing = assertRevisionResolutions(stamped, { resolutions: [] });
  assert('missing resolutions are rejected', missing.length === 2, missing.join(' | '));

  const wrongAction = assertRevisionResolutions(stamped, {
    resolutions: [
      { failure_id: 'V1_UNAPPROVED_FIRST_PARTY_NUMBER_1', action: 'replaced_with_token', resulting_sentence: '{{AC1}}' },
      {
        failure_id: 'V2_CTA_SELF_QUALIFY_1',
        action: 'self_qualified',
        resulting_sentence: 'If the listing is already converting, you may not need Brandible.'
      }
    ]
  });
  assert(
    'V1 replaced_with_token is rejected',
    wrongAction.some((item) => /V1_UNAPPROVED_FIRST_PARTY_NUMBER_1/.test(item)),
    wrongAction.join(' | ')
  );

  const okResolutions = assertRevisionResolutions(stamped, {
    resolutions: [
      { failure_id: 'V1_UNAPPROVED_FIRST_PARTY_NUMBER_1', action: 'deleted', resulting_sentence: 'deleted' },
      {
        failure_id: 'V2_CTA_SELF_QUALIFY_1',
        action: 'self_qualified',
        resulting_sentence: 'If the listing is already converting, you may not need Brandible.'
      }
    ]
  });
  assert('complete valid resolutions accepted', okResolutions.length === 0, okResolutions.join(' | '));

  const everyoneArticle = {
    ...baseFields(),
    title: 'What to check before you raise ad spend',
    slug: 'what-to-check-before-you-raise-ad-spend',
    meta_title: 'What to check before you raise ad spend',
    category: 'Marketing',
    excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
    meta_description:
      'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
    body: [
      '## How the auction works',
      '',
      'Everyone can get an ad to show if they raise spend.',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n'),
    claims: [],
    cta: {
      names_brandible: true,
      fit_case: 'If it is not, Brandible can set it up.',
      walk_away_case: 'If tracking is already in place, you may not need Brandible.'
    }
  };
  const everyoneProblems = validateGeneratedArticle(everyoneArticle, ctx(adsPack(), adsAllowed));
  const v9Problems = everyoneProblems.filter((item) => item.code === 'V9_QUANTIFIER');
  assert(
    'validator produces V9_QUANTIFIER for everyone',
    v9Problems.length >= 1 && /\beveryone\b/i.test(everyoneArticle.body),
    everyoneProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const invalidV9 = assertRevisionResolutions(v9Problems, {
    resolutions: [
      {
        failure_id: v9Problems[0].id,
        action: 'attributed',
        resulting_sentence: 'Everyone can get an ad to show if they raise spend.'
      }
    ]
  });
  assert(
    'invalid V9 resolution action is rejected',
    invalidV9.some((item) => /V9_QUANTIFIER/.test(item)),
    invalidV9.join(' | ')
  );

  const validV9 = assertRevisionResolutions(v9Problems, {
    resolutions: [
      {
        failure_id: v9Problems[0].id,
        action: 'replaced_with_token',
        resulting_sentence: `{{${adsClaim.id}}}`
      }
    ]
  });
  assert('V9 replaced_with_token is accepted', validV9.length === 0, validV9.join(' | '));

  const rewrittenAuditParsed = {
    ...everyoneArticle,
    body: [
      '## How the auction works',
      '',
      'Raising spend does not by itself make an ad eligible to show.',
      '',
        adsVoiceAround(adsClaim),
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n'),
    resolutions: [
      {
        failure_id: v9Problems[0].id,
        action: 'rewritten_to_evidence',
        resulting_sentence: 'Raising budget alone does not make an ad eligible to show.'
      }
    ]
  };
  const rewrittenAuditGate = assertRevisionResolutions(v9Problems, rewrittenAuditParsed);
  assert(
    'V9 rewritten_to_evidence gate passes when audit sentence differs from revised prose',
    rewrittenAuditGate.length === 0,
    rewrittenAuditGate.join(' | ')
  );
  const rewrittenAssembled = assembleArticle(rewrittenAuditParsed, adsAllowed);
  const rewrittenFinal = validateGeneratedArticle(rewrittenAssembled, ctx(adsPack(), adsAllowed));
  assert(
    'rewritten V9 with quantifier removed is decided by final validation',
    rewrittenFinal.length === 0 && !/\beveryone\b/i.test(rewrittenAssembled.body),
    rewrittenFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const claimedRewriteParsed = {
    ...everyoneArticle,
    resolutions: [
      {
        failure_id: v9Problems[0].id,
        action: 'rewritten_to_evidence',
        resulting_sentence: 'Raising spend does not by itself make an ad eligible to show.'
      }
    ]
  };
  const claimedRewriteGate = assertRevisionResolutions(v9Problems, claimedRewriteParsed);
  assert(
    'V9 rewrite claim still requires a resolution even if prose does not match',
    claimedRewriteGate.length === 0,
    claimedRewriteGate.join(' | ')
  );
  const claimedRewriteFinal = validateGeneratedArticle(
    assembleArticle(claimedRewriteParsed, adsAllowed),
    ctx(adsPack(), adsAllowed)
  );
  assert(
    'V9 still fails final validation when everyone remains',
    hasCode(claimedRewriteFinal, 'V9_QUANTIFIER') && /\beveryone\b/i.test(claimedRewriteParsed.body),
    claimedRewriteFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const missingAc3 = assertRevisionResolutions(v9Problems, {
    ...everyoneArticle,
    resolutions: [
      {
        failure_id: v9Problems[0].id,
        action: 'replaced_with_token',
        resulting_sentence: '{{AC3}}'
      }
    ]
  });
  assert(
    'replaced_with_token {{AC3}} is rejected when the token is absent',
    missingAc3.some((item) => /\{\{AC3\}\}/.test(item) && /not present in the revised article/.test(item)),
    missingAc3.join(' | ')
  );

  const presentAc3 = assertRevisionResolutions(v9Problems, {
    ...everyoneArticle,
    body: [
      '## How the auction works',
      '',
      '{{AC3}}',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n'),
    resolutions: [
      {
        failure_id: v9Problems[0].id,
        action: 'replaced_with_token',
        resulting_sentence: '{{AC3}}'
      }
    ]
  });
  assert('replaced_with_token gate passes when {{AC3}} is present', presentAc3.length === 0, presentAc3.join(' | '));

  const v2Problems = ctaProblems.filter((item) => item.code === 'V2_CTA_SELF_QUALIFY');
  const selfQualifiedParsed = {
    ...baseFields(),
    title: 'What to check before you raise ad spend',
    slug: 'what-to-check-before-you-raise-ad-spend',
    meta_title: 'What to check before you raise ad spend',
    category: 'Marketing',
    excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
    meta_description:
      'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
    body: 'Fix the listing first.\n',
    claims: [],
    cta: {
      names_brandible: true,
      fit_case: 'If it is not, Brandible can set it up.',
      walk_away_case: 'If tracking is already in place, you may not need Brandible.'
    },
    resolutions: [
      {
        failure_id: v2Problems[0].id,
        action: 'self_qualified',
        resulting_sentence: 'Walk away if the shop already has tracking handled without Brandible.'
      }
    ]
  };
  const selfQualifiedGate = assertRevisionResolutions(v2Problems, selfQualifiedParsed);
  assert(
    'self_qualified gate passes when audit wording differs from the body',
    selfQualifiedGate.length === 0,
    selfQualifiedGate.join(' | ')
  );
  const selfQualifiedFinal = validateGeneratedArticle(
    assembleArticle(selfQualifiedParsed, []),
    ctx({ needed: false, sources: [] }, [])
  );
  assert(
    'self_qualified structured CTA fields are decided by final validation',
    !hasCode(selfQualifiedFinal, 'V2_CTA_SELF_QUALIFY'),
    selfQualifiedFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const repairedEveryone = assembleArticle(
    {
      ...everyoneArticle,
      body: [
        '## How the auction works',
        '',
        tokenAfterClaim(adsClaim),
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n')
    },
    adsAllowed
  );
  assert(
    'V9 token repair removes everyone from assembled body',
    !/\beveryone\b/i.test(repairedEveryone.body),
    repairedEveryone.body
  );
  const repairedEveryoneProblems = validateGeneratedArticle(repairedEveryone, ctx(adsPack(), adsAllowed));
  assert(
    'assembled V9 token repair is subjected to final validation',
    Array.isArray(repairedEveryoneProblems),
    'final validation did not run'
  );
  assert(
    'assembled V9 token repair passes final validation',
    repairedEveryoneProblems.length === 0,
    repairedEveryoneProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const tokenArticle = assembleArticle(
    {
      ...baseFields(),
      title: 'What to check before you raise ad spend',
      slug: 'what-to-check-before-you-raise-ad-spend',
      meta_title: 'What to check before you raise ad spend',
      category: 'Marketing',
      excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
      meta_description:
        'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
      body: [
        '## How the auction works',
        '',
          adsVoiceAround(adsClaim),
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n'),
      claims: [
        {
          claim: 'Invented Google ranking guarantee.',
          kind: 'sourced_fact',
          source_id: 'S9',
          allowed_claim_id: 'AC99'
        },
        {
          claim: 'If tracking is already in place, you may not need Brandible.',
          kind: 'opinion',
          source_id: null
        }
      ],
      cta: {
        names_brandible: true,
        fit_case: 'If it is not, Brandible can set it up.',
        walk_away_case: 'If tracking is already in place, you may not need Brandible.'
      }
    },
    adsAllowed
  );
  assert(
    'assembled article has no leftover claim tokens',
    !/\{\{\s*AC\d+\s*\}\}/.test(tokenArticle.body),
    tokenArticle.body
  );
  assert(
    'assembled sourced ledger has no invented source',
    tokenArticle.claims.every((item) => item.kind !== 'sourced_fact' || item.source_id !== 'S9'),
    JSON.stringify(tokenArticle.claims)
  );
  assert(
    'assembled sourced ledger is derived from used tokens',
    tokenArticle.claims.some(
      (item) => item.kind === 'sourced_fact' && item.allowed_claim_id === adsClaim.id && item.source_id === adsClaim.source_id
    ),
    JSON.stringify(tokenArticle.claims)
  );
  const passingProblems = validateGeneratedArticle(tokenArticle, ctx(adsPack(), adsAllowed));
  assert(
    'tokenized allowed claim with assembled CTA can pass',
    passingProblems.length === 0,
    passingProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const renderedOverstatement =
    'Ad Rank is recalculated every single time someone searches and separately for every position.';
  const renderedOverstatementArticle = {
    ...tokenArticle,
    body: tokenArticle.body.replace(approvedClaimSentence(adsClaim), renderedOverstatement)
  };
  const renderedOverstatementProblem = {
    code: 'V3_SOURCE_ENTAILMENT',
    message:
      `User-facing sourced wording is not supported by approved claim ${adsClaim.id}: ` +
      `Stored excerpt does not support the exact claim. Claim: “${renderedOverstatement}”`
  };
  const renderedOverstatementFallback = applySafetyFallback(
    renderedOverstatementArticle,
    [renderedOverstatementProblem],
    { allowedClaims: adsAllowed }
  );
  assert(
    'rendered V3 with an approved AC mapping is replaced instead of deleted',
    renderedOverstatementFallback.refused === false &&
      renderedOverstatementFallback.applied.includes('v6_replace_token') &&
      renderedOverstatementFallback.needsAssemble === true &&
      renderedOverstatementFallback.article.body.includes(`{{${adsClaim.id}}}`) &&
      !renderedOverstatementFallback.article.body.includes(renderedOverstatement),
    JSON.stringify({
      applied: renderedOverstatementFallback.applied,
      reason: renderedOverstatementFallback.reason,
      body: renderedOverstatementFallback.article.body
    })
  );
  const renderedOverstatementFinal = validateGeneratedArticle(
    assembleArticle(renderedOverstatementFallback.article, adsAllowed),
    ctx(adsPack(), adsAllowed)
  );
  assert(
    'rendered V3 replacement passes final validation',
    renderedOverstatementFinal.length === 0,
    renderedOverstatementFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const markdownCitedArticle = assembleArticle(
    {
      ...baseFields(),
      title: 'What to check before you raise ad spend',
      slug: 'what-to-check-before-you-raise-ad-spend',
      meta_title: 'What to check before you raise ad spend',
      category: 'Marketing',
      excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
      meta_description:
        'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
      body: [
        '## How the auction works',
        '',
        adsVoiceAround(linkedEvidenceClaim),
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n'),
      claims: [],
      cta: {
        names_brandible: true,
        fit_case: 'If it is not, Brandible can set it up.',
        walk_away_case: 'If tracking is already in place, you may not need Brandible.'
      }
    },
    linkedEvidenceClaims
  );
  assert(
    'assembled markdown-evidence claim uses the canonical URL once',
    markdownCitedArticle.body.includes(`](${linkedEvidenceClaim.url})`) &&
      !markdownCitedArticle.body.includes(foreignUrl) &&
      (markdownCitedArticle.body.match(/\[[^\]]+\]\([^)]+\)/g) || []).length === 1,
    markdownCitedArticle.body
  );
  const markdownCitedProblems = validateGeneratedArticle(
    markdownCitedArticle,
    ctx(linkedEvidencePack, linkedEvidenceClaims)
  );
  assert(
    'V4 passes for the deterministic canonical link',
    markdownCitedProblems.length === 0,
    markdownCitedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const missingCanonicalLink = {
    ...markdownCitedArticle,
    body: markdownCitedArticle.body.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  };
  const missingCanonicalProblems = validateGeneratedArticle(
    missingCanonicalLink,
    ctx(linkedEvidencePack, linkedEvidenceClaims)
  );
  assert(
    'V4 still fails when the approved URL is genuinely absent',
    hasCode(missingCanonicalProblems, 'V4_MISSING_SOURCE_LINK'),
    missingCanonicalProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const malformedRendered = {
    ...markdownCitedArticle,
    rendered_facts: (markdownCitedArticle.rendered_facts || []).map((item) => ({
      ...item,
      text: `[${item.text}`
    }))
  };
  const malformedRenderedProblems = validateGeneratedArticle(
    malformedRendered,
    ctx(linkedEvidencePack, linkedEvidenceClaims)
  );
  assert(
    'malformed rendered citation still fails V4',
    hasCode(malformedRenderedProblems, 'V4_MISSING_SOURCE_LINK'),
    malformedRenderedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const editorialAroundLink = assembleArticle(
    {
      ...baseFields(),
      title: 'What to check before you raise ad spend',
      slug: 'what-to-check-before-you-raise-ad-spend',
      meta_title: 'What to check before you raise ad spend',
      category: 'Marketing',
      excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
      meta_description:
        'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
      body: [
        '## How the auction works',
        '',
        editorialAround(adsClaim),
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n'),
      claims: [],
      cta: {
        names_brandible: true,
        fit_case: 'If it is not, Brandible can set it up.',
        walk_away_case: 'If tracking is already in place, you may not need Brandible.'
      }
    },
    adsAllowed
  );
  const editorialAroundProblems = validateGeneratedArticle(editorialAroundLink, ctx(adsPack(), adsAllowed));
  assert(
    'Brandible commentary around an approved sourced link is not source-owned',
    /There's no way Brandible can skip the mechanics/.test(editorialAroundLink.body) &&
      editorialAroundLink.body.includes(`](${adsClaim.url})`),
    editorialAroundLink.body
  );
  assert(
    'linked source validation passes when only the anchor is source-owned',
    editorialAroundProblems.length === 0 && !hasCode(editorialAroundProblems, 'V6_ABSOLUTE_WORDING'),
    editorialAroundProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const overstrongAnchor = {
    ...editorialAroundLink,
    body: `${editorialAroundLink.body.trim()}\n\n[There's no way your ad is eligible to show.](${adsClaim.url})\n`
  };
  const overstrongProblems = validateGeneratedArticle(overstrongAnchor, ctx(adsPack(), adsAllowed));
  assert(
    'genuinely overstrong anchor text still fails V6',
    hasCode(overstrongProblems, 'V6_ABSOLUTE_WORDING'),
    overstrongProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const adsCtx = ctx(adsPack(), adsAllowed);

  function insertBeforeCta(article, markdown) {
    const marker = 'If tracking is already in place';
    const idx = article.body.indexOf(marker);
    const extra = String(markdown).trim();
    const body =
      idx === -1
        ? `${article.body.trim()}\n\n${extra}\n`
        : `${article.body.slice(0, idx)}${extra}\n\n${article.body.slice(idx)}`;
    return { ...article, body };
  }

  const emDashArticle = {
    ...tokenArticle,
    title: 'What to check before you raise ad spend — tracking',
    excerpt: 'Get the tracking and the landing page honest before you add more budget — then judge spend.',
    meta_description:
      'A practical order of operations for local shops that want paid clicks to turn into calls — not just more spend.',
    body: tokenArticle.body.replace(
      'That does not mean raising the bid first.',
      'That does not mean raising the bid first — start with tracking.'
    )
  };
  const emDashProblems = validateGeneratedArticle(emDashArticle, adsCtx);
  assert(
    'revision em dash is V10_OTHER',
    hasCode(emDashProblems, 'V10_OTHER') && emDashProblems.some((item) => /em dash/i.test(item.message)),
    emDashProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const emDashFallback = applySafetyFallback(emDashArticle, emDashProblems);
  assert(
    'em dash fallback applies one deterministic repair',
    !emDashFallback.refused && emDashFallback.applied.join(',') === 'em_dash',
    JSON.stringify(emDashFallback.applied)
  );
  assert(
    'em dash fallback normalizes title, meta, excerpt, and body',
    ![
      emDashFallback.article.title,
      emDashFallback.article.meta_description,
      emDashFallback.article.excerpt,
      emDashFallback.article.body
    ].some((value) => String(value).includes('\u2014')),
    emDashFallback.article.body
  );
  const emDashFinal = validateGeneratedArticle(emDashFallback.article, adsCtx);
  assert(
    'em dash fallback passes V10 on final validation',
    emDashFinal.length === 0,
    emDashFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const everyoneBodyArticle = insertBeforeCta(
    tokenArticle,
    'Everyone should raise spend before the landing page is ready.'
  );
  const everyoneBodyProblems = validateGeneratedArticle(everyoneBodyArticle, adsCtx);
  assert(
    'revision everyone in body is V9_QUANTIFIER',
    hasCode(everyoneBodyProblems, 'V9_QUANTIFIER') &&
      everyoneBodyProblems.some((item) => /unsupported quantifier in body/i.test(item.message)),
    everyoneBodyProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const everyoneFallback = applySafetyFallback(everyoneBodyArticle, everyoneBodyProblems);
  assert(
    'V9 body fallback deletes the containing sentence',
    !everyoneFallback.refused &&
      everyoneFallback.applied.join(',') === 'v9_body' &&
      !/Everyone should raise spend before the landing page is ready/.test(everyoneFallback.article.body) &&
      !/\beveryone\b/i.test(everyoneFallback.article.body),
    everyoneFallback.article.body
  );
  const everyoneFinal = validateGeneratedArticle(everyoneFallback.article, adsCtx);
  assert(
    'V9 body deletion is removed on final validation',
    everyoneFinal.length === 0,
    everyoneFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const rawGoogleArticle = {
    ...tokenArticle,
    body: `${tokenArticle.body.trim()}\n\n## Extra fact\n\nGoogle Ads runs an auction every time a search happens.\n`
  };
  const rawGoogleProblems = validateGeneratedArticle(rawGoogleArticle, adsCtx);
  assert(
    'raw Google sentence surviving revision is V7_CLAIM_LEDGER',
    hasCode(rawGoogleProblems, 'V7_CLAIM_LEDGER') &&
      rawGoogleProblems.some((item) => /factual platform assertion is not an approved claim token/i.test(item.message)),
    rawGoogleProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const rawGoogleFallback = applySafetyFallback(rawGoogleArticle, rawGoogleProblems, { allowedClaims: adsAllowed });
  assert(
    'V7 fallback replaces a uniquely matching raw Google sentence with an approved claim token',
    !rawGoogleFallback.refused &&
      rawGoogleFallback.applied.join(',') === 'v6_replace_token' &&
      !/Google Ads runs an auction every time a search happens/.test(rawGoogleFallback.article.body) &&
      /\{\{AC2\}\}/.test(rawGoogleFallback.article.body) &&
      rawGoogleFallback.deletedSegments === 0,
    rawGoogleFallback.article.body
  );
  const rawGoogleFinalArticle = refreshAssemblyState(
    assembleArticle(rawGoogleFallback.article, adsAllowed),
    adsAllowed
  );
  const rawGoogleFinal = validateGeneratedArticle(rawGoogleFinalArticle, adsCtx);
  assert(
    'V7 approved-claim replacement passes final validation',
    rawGoogleFinal.length === 0,
    rawGoogleFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const budgetSentence =
    'You control the budget ceiling, but Google runs the auction and bills the platform directly.';
  const budgetClaimText =
    'Advertisers choose an average daily budget while campaigns participate in a Google Ads auction.';
  const budgetClaims = [
    {
      id: 'AC99',
      claim: budgetClaimText,
      safe_wording: budgetClaimText,
      evidence: budgetClaimText,
      source_id: 'S99',
      url: 'https://support.google.com/google-ads/answer/2375423',
      requires_citation: true
    }
  ];
  const budgetArticle = {
    ...tokenArticle,
    body: `${tokenArticle.body.trim()}\n\n${budgetSentence}\n`
  };
  const budgetFallback = applySafetyFallback(
    budgetArticle,
    [
      {
        code: 'V7_CLAIM_LEDGER',
        message:
          `Factual platform assertion is not an approved claim token: “${budgetSentence}” ` +
          'Replace it with an approved {{AC#}} token or delete it. Do not invent a new sourced sentence.'
      }
    ],
    { allowedClaims: budgetClaims }
  );
  assert(
    'V7 unique two-term budget and auction match uses approved wording without deletion',
    budgetFallback.refused === false &&
      budgetFallback.applied.join(',') === 'v6_replace_token' &&
      budgetFallback.article.body.includes('{{AC99}}') &&
      !budgetFallback.article.body.includes(budgetSentence) &&
      budgetFallback.deletedSegments === 0,
    JSON.stringify({
      applied: budgetFallback.applied,
      body: budgetFallback.article.body,
      deletedSegments: budgetFallback.deletedSegments
    })
  );

  const factualMetaArticle = {
    ...tokenArticle,
    meta_description:
      "Here's what Google Ads actually cost, how the auction works, and what to set up before you spend a dollar."
  };
  const factualMetaProblems = validateGeneratedArticle(factualMetaArticle, adsCtx);
  const factualMetaFallback = applySafetyFallback(factualMetaArticle, factualMetaProblems, {
    allowedClaims: adsAllowed
  });
  const factualMetaFinal = validateGeneratedArticle(factualMetaFallback.article, adsCtx);
  assert(
    'V7 factual meta description is rewritten as non-factual frontmatter',
    factualMetaProblems.some(
      (item) => item.code === 'V7_CLAIM_LEDGER' && /meta_description/i.test(item.message)
    ) &&
      factualMetaFallback.refused === false &&
      factualMetaFallback.applied.includes('v7_meta_description') &&
      !/Google Ads|auction/i.test(factualMetaFallback.article.meta_description) &&
      factualMetaFinal.length === 0,
    JSON.stringify({
      applied: factualMetaFallback.applied,
      meta: factualMetaFallback.article.meta_description,
      problems: factualMetaFinal
    })
  );
  const tooManyArticle = insertBeforeCta(
    tokenArticle,
    [
      'Google Ads runs an auction every time a search happens.',
      '',
      'Conversion tracking lets you track whether clicks become calls after the visit.',
      '',
      'Google Search ads use bidding for a position instead of a reserved placement.',
      '',
      'Google Ads determines whether a click is tracked after the auction finishes.',
      '',
      'Google Ads recalculates Ad Rank to determine whether your ad is eligible to show.',
      '',
      'Google doesn\'t accept payment to rank a site higher in the organic results.',
      '',
      'Google Search ads let you track whether the auction produced a click.',
      '',
      'A local shop can look at last month\'s calls and decide whether the site is doing its job. That is a process question, not a platform rule. Repeat that check every month and keep the notes in one place so the team does not argue from memory. The work is operational: who answers, how fast, and whether the page matches the promise. None of that needs a new platform claim. Keep the same practical checklist for a second month, a third month, and a fourth month until the pattern is obvious to the owner. Then decide whether to spend. Then look again at the phone log. Then look at the form log. Then look at the hours someone actually covers. Then write down what changed. Then wait a week. Then look again. Then keep the notes. Then share them. Then decide.'
    ].join('\n')
  );
  const tooManyProblems = validateGeneratedArticle(tooManyArticle, adsCtx);
  const tooManyCandidates = collectSafetyRepairs(tooManyArticle, tooManyProblems);
  const tooManyFallback = applySafetyFallback(tooManyArticle, tooManyProblems);
  assert(
    'more than 6 deleted segments are required',
    tooManyCandidates.length > MAX_DELETED_SEGMENTS,
    `candidates=${tooManyCandidates.length} problems=${tooManyProblems.map((item) => item.code).join(',')}`
  );
  assert(
    'fallback refuses when more than 6 deleted segments are required',
    tooManyFallback.refused && tooManyFallback.applied.length === 0 && tooManyFallback.article === tooManyArticle,
    JSON.stringify({ refused: tooManyFallback.refused, applied: tooManyFallback.applied, reason: tooManyFallback.reason })
  );
  assert(
    'refused fallback still fails validation',
    hasCode(tooManyProblems, 'V7_CLAIM_LEDGER'),
    tooManyProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const metaEveryoneArticle = {
    ...tokenArticle,
    meta_description:
      'Everyone needs a practical order of operations for local shops that want paid clicks to turn into calls.'
  };
  const metaEveryoneProblems = validateGeneratedArticle(metaEveryoneArticle, adsCtx);
  const metaEveryoneFallback = applySafetyFallback(metaEveryoneArticle, metaEveryoneProblems);
  assert(
    'V9 in meta description is not deleted deterministically',
    metaEveryoneFallback.applied.length === 0 &&
      metaEveryoneFallback.refused === true &&
      metaEveryoneFallback.article.meta_description === metaEveryoneArticle.meta_description,
    JSON.stringify({ applied: metaEveryoneFallback.applied, refused: metaEveryoneFallback.refused, reason: metaEveryoneFallback.reason })
  );
  assert(
    'V9 in meta description still fails validation',
    hasCode(metaEveryoneProblems, 'V9_QUANTIFIER') &&
      metaEveryoneProblems.some((item) => /unsupported quantifier in meta_description/i.test(item.message)),
    metaEveryoneProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const failedRunExcerpt =
    "Most business owners don't know what Google Ads really cost until the clicks start coming in. " +
    'Learn how bidding, targeting, landing pages, and follow-up affect your budget, where money gets wasted, and what to review before you spend another dollar on a campaign that is not ready to convert.';
  const failedRunArticle = {
    ...tokenArticle,
    excerpt: failedRunExcerpt.slice(0, 291).padEnd(291, ' Review the basics.')
  };
  const failedRunProblems = validateGeneratedArticle(failedRunArticle, adsCtx);
  assert(
    'failed-run excerpt reproduces V9 plus the 291-character V10 failure',
    failedRunArticle.excerpt.length === 291 &&
      failedRunProblems.some(
        (item) => item.code === 'V9_QUANTIFIER' && /unsupported quantifier in excerpt/i.test(item.message)
      ) &&
      failedRunProblems.some(
        (item) => item.code === 'V10_OTHER' && /excerpt should be about 40.+240 characters \(now 291\)/i.test(item.message)
      ),
    failedRunProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const failedRunFixed = runDeterministicRepairsToFixedPoint({
    article: failedRunArticle,
    ctx: adsCtx,
    allowedClaims: adsAllowed,
    catalog
  });
  assert(
    'failed-run excerpt is rewritten and shortened deterministically',
    failedRunFixed.refused === false &&
      failedRunFixed.article.excerpt.length >= 40 &&
      failedRunFixed.article.excerpt.length <= 240 &&
      !/\b(?:most|the majority of|everyone|everybody)\b/i.test(failedRunFixed.article.excerpt) &&
      failedRunFixed.article.body === failedRunArticle.body &&
      failedRunFixed.repairs.some((item) => item.action === 'rewritten_excerpt') &&
      failedRunFixed.repairs.some((item) => item.action === 'shortened_excerpt'),
    JSON.stringify({
      refused: failedRunFixed.refused,
      reason: failedRunFixed.reason,
      excerpt: failedRunFixed.article.excerpt,
      repairs: failedRunFixed.repairs
    })
  );
  assert(
    'failed-run excerpt passes final validation',
    failedRunFixed.problems.length === 0,
    failedRunFixed.problems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const entailmentFallback = applySafetyFallback(stronger, strongerProblems, { allowedClaims: gbpAllowed });
  const entailmentAfter = validateGeneratedArticle(
    entailmentFallback.refused ? entailmentFallback.article : entailmentFallback.article,
    ctx(gbpPack(), gbpAllowed)
  );
  assert(
    'source-entailment is repaired by deleting or dropping the unsupported fact',
    entailmentFallback.refused === false &&
      entailmentFallback.applied.some((item) => item === 'v3_body' || item === 'drop_sourced_claim' || item === 'deleted_segment'),
    JSON.stringify({ applied: entailmentFallback.applied, reason: entailmentFallback.reason, problems: strongerProblems.map((item) => item.code) })
  );
  assert(
    'source-entailment does not remain after deterministic V3 repair',
    !hasCode(entailmentAfter, 'V3_SOURCE_ENTAILMENT'),
    entailmentAfter.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const rankingPack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://support.google.com/business/answer/7091?hl=en',
        title: 'Tips to improve your local ranking on Google',
        excerpt:
          'Local results are mainly based on relevance, distance, and popularity. Together, these factors help Google find the best match for customers searches.',
        evidence: [
          {
            about: 'paid ranking',
            quote: "There's no way to request or pay for a better local ranking on Google."
          }
        ]
      }
    ]
  };
  const rankingClaims = buildAllowedClaims(rankingPack);
  const ac3 = rankingClaims.find((item) => item.id === 'AC3');
  assert('ranking pack exposes AC3', Boolean(ac3 && ac3.url && ac3.requires_citation), JSON.stringify(rankingClaims.map((item) => item.id)));
  const ac3Cited = renderCitedClaim(ac3, { cite: true });
  const rankingCtx = ctx(rankingPack, rankingClaims);

  function ac3Draft(body) {
    return {
      ...baseFields(),
      title: 'What to check before you raise ad spend',
      slug: 'what-to-check-before-you-raise-ad-spend',
      meta_title: 'What to check before you raise ad spend',
      category: 'Marketing',
      excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
      meta_description:
        'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
      body,
      claims: [
        {
          claim: 'If tracking is already in place, you may not need Brandible.',
          kind: 'opinion',
          source_id: null
        }
      ],
      cta: {
        names_brandible: true,
        fit_case: 'If it is not, Brandible can set it up.',
        walk_away_case: 'If tracking is already in place, you may not need Brandible.'
      }
    };
  }

  function runPostRevisionPipeline(tokenized) {
    const assembled = assembleArticle(tokenized, rankingClaims);
    const mid = validateGeneratedArticle(assembled, rankingCtx);
    const fallback = applySafetyFallback(assembled, mid, { allowedClaims: rankingClaims });
    let article = assembled;
    if (fallback.applied.length && !fallback.refused) {
      article = fallback.article;
      if (fallback.needsAssemble) {
        article = assembleArticle(article, rankingClaims);
      }
      article = refreshAssemblyState(article, rankingClaims);
    }
    const finalProblems = validateGeneratedArticle(article, rankingCtx);
    return { assembled, mid, fallback, article, finalProblems };
  }

  function assertAc3Canonical(namePrefix, article, problems) {
    const links = article.body.match(/\[[^\]]+\]\([^)]+\)/g) || [];
    assert(
      `${namePrefix}: V9 everyone is removed and AC3 remains`,
      !/\beveryone\b/i.test(article.body) && article.body.includes(ac3Cited),
      article.body
    );
    assert(
      `${namePrefix}: exactly one canonical AC3 link`,
      links.length === 1 && links[0] === ac3Cited.replace(/[.!?]$/, ''),
      JSON.stringify(links)
    );
    assert(
      `${namePrefix}: href equals allowed.url and has no nested brackets`,
      article.body.includes(`](${ac3.url})`) &&
        !article.body.includes('[[') &&
        !/\[/.test(article.body.replace(/\[[^\]]+\]\([^)]+\)/g, '')),
      article.body
    );
    assert(
      `${namePrefix}: rendered_facts matches the final body`,
      article.rendered_facts.length === 1 &&
        article.rendered_facts[0].id === 'AC3' &&
        article.body.includes(article.rendered_facts[0].text),
      JSON.stringify(article.rendered_facts)
    );
    assert(
      `${namePrefix}: sourced ledger contains AC3 because AC3 remains`,
      article.claim_tokens_used.includes('AC3') &&
        article.claims.some((item) => item.kind === 'sourced_fact' && item.allowed_claim_id === 'AC3') &&
        article.claims.some((item) => item.kind === 'opinion'),
      JSON.stringify(article.claims)
    );
    assert(
      `${namePrefix}: V4 does not appear`,
      !hasCode(problems, 'V4_MISSING_SOURCE_LINK') && problems.length === 0,
      problems.map((item) => `${item.id}: ${item.message}`).join(' | ')
    );
  }

  const separatePipeline = runPostRevisionPipeline(
    ac3Draft(
      [
        '## Local ranking',
        '',
        'Everyone can get a listing to show up overnight.',
        '',
        tokenAfterClaim(ac3),
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n')
    )
  );
  assert(
    'separate-paragraph pipeline applies V9 body fallback',
    separatePipeline.fallback.applied.join(',') === 'v9_body',
    JSON.stringify(separatePipeline.fallback)
  );
  assertAc3Canonical('separate paragraphs', separatePipeline.article, separatePipeline.finalProblems);

  const samePipeline = runPostRevisionPipeline(
    ac3Draft(
      [
        '## Local ranking',
        '',
        `Everyone can get a listing to show up overnight. ${tokenAfterClaim(ac3)}`,
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n')
    )
  );
  assert(
    'same-paragraph pipeline applies V9 body fallback',
    samePipeline.fallback.applied.join(',') === 'v9_body',
    JSON.stringify(samePipeline.fallback)
  );
  assertAc3Canonical('same paragraph', samePipeline.article, samePipeline.finalProblems);

  const leftoverPipeline = runPostRevisionPipeline(
    ac3Draft(
      [
        '## Local ranking',
        '',
        OPERATIONAL_PADDING,
        '',
        `Everyone can get a listing to show up overnight. ${tokenAfterClaim(ac3)}`,
        '',
        "There's no way to request or pay for a better local ranking on Google if the listing is incomplete.",
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n')
    )
  );
  assert(
    'same-paragraph leftover pipeline keeps AC3 after V9 fallback',
    leftoverPipeline.fallback.applied.includes('v9_body') && leftoverPipeline.article.body.includes(ac3Cited),
    leftoverPipeline.article.body
  );
  assert(
    'same-paragraph leftover pipeline does not fail V4',
    !hasCode(leftoverPipeline.finalProblems, 'V4_MISSING_SOURCE_LINK'),
    leftoverPipeline.finalProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const wrapperBodies = {
    '{{AC3}}': tokenAfterClaim(ac3),
    '[{{AC3}}]': `[{{AC3}}]`.replace('{{AC3}}', `{{${ac3.id}}}`),
    '"{{AC3}}"': `"{{${ac3.id}}}"`,
    '**{{AC3}}**': `**{{${ac3.id}}}**`,
    '[{{AC3}}](some-model-url)': `[{{${ac3.id}}}](https://example.com/not-the-approved-source)`
  };
  for (const [label, token] of Object.entries(wrapperBodies)) {
    const wrappedToken = /AC3/.test(token) && !token.includes(approvedClaimSentence(ac3))
      ? `${approvedClaimSentence(ac3)} ${token}`
      : token;
    assert(
      `wrapper ${label} unwraps to a bare token`,
      unwrapClaimTokenWrappers(token).replace(/\s+/g, '') === '{{AC3}}' ||
        unwrapClaimTokenWrappers(`Keep the profile complete. ${token}`).includes('{{AC3}}'),
      unwrapClaimTokenWrappers(token)
    );
    const wrapped = assembleArticle(
      ac3Draft(
        [
          '## Local ranking',
          '',
          wrappedToken,
          '',
          'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
        ].join('\n')
      ),
      rankingClaims
    );
    const wrappedLinks = wrapped.body.match(/\[[^\]]+\]\([^)]+\)/g) || [];
    const wrappedProblems = validateGeneratedArticle(wrapped, rankingCtx);
    assert(
      `wrapper ${label} renders one canonical AC3 link`,
      wrapped.body.includes(ac3Cited) &&
        wrappedLinks.length === 1 &&
        wrappedLinks[0].includes(ac3.url) &&
        !wrapped.body.includes('[[') &&
        !wrapped.body.includes('example.com/not-the-approved-source'),
      wrapped.body
    );
    assert(
      `wrapper ${label} passes V4`,
      !hasCode(wrappedProblems, 'V4_MISSING_SOURCE_LINK') && wrappedProblems.length === 0,
      wrappedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
    );
  }

  const pipelineMissingLink = {
    ...separatePipeline.article,
    body: separatePipeline.article.body.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  };
  const pipelineMissingLinkProblems = validateGeneratedArticle(pipelineMissingLink, rankingCtx);
  assert(
    'V4 still fails for a genuinely missing canonical link',
    hasCode(pipelineMissingLinkProblems, 'V4_MISSING_SOURCE_LINK'),
    pipelineMissingLinkProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const neverSplitPack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://support.google.com/business/answer/7091?hl=en',
        title: 'Tips to improve your local ranking on Google',
        excerpt: '',
        evidence: [
          {
            about: 'complete info',
            quote:
              'Businesses with complete and accurate info are more likely to show up in local search results.'
          },
          {
            about: 'category edit',
            quote: 'If you add or edit an existing category, you might be asked to verify the business again.'
          }
        ]
      }
    ]
  };
  const neverSplitClaims = buildAllowedClaims(neverSplitPack);
  const moreLikelyClaim = neverSplitClaims[0];
  const categoryClaim = neverSplitClaims[1];
  const moreLikelyCited = renderCitedClaim(moreLikelyClaim, { cite: true });
  const categoryCited = renderCitedClaim(categoryClaim, { cite: true });
  const claimedNeverPara = `If you've claimed the profile but never finished setting it up, you're in a similar position. ${approvedClaimSentence(moreLikelyClaim)} ${moreLikelyCited}`;
  const categoryNeverPara = `If you've never looked at your category selection, that's worth doing this week. ${approvedClaimSentence(categoryClaim)} ${categoryCited}`;
  const claimedNeverParts = splitSentences(claimedNeverPara);
  const categoryNeverParts = splitSentences(categoryNeverPara);
  assert(
    'never + AC citation splits commentary from the sourced unit',
    claimedNeverParts.length >= 2 &&
      /never finished/.test(claimedNeverParts[0]) &&
      claimedNeverParts.some((item) => /more likely/.test(item) && !/\bnever\b/i.test(item)) &&
      claimedNeverParts.some((item) => item.includes(moreLikelyCited) && !/\bnever\b/i.test(item)),
    JSON.stringify(claimedNeverParts)
  );
  assert(
    'never + category citation splits commentary from the sourced unit',
    categoryNeverParts.length >= 2 &&
      /never looked/.test(categoryNeverParts[0]) &&
      categoryNeverParts.some((item) => /might be asked/.test(item) && !/\bnever\b/i.test(item)) &&
      categoryNeverParts.some((item) => item.includes(categoryCited) && !/\bnever\b/i.test(item)),
    JSON.stringify(categoryNeverParts)
  );

  function neverDraft(body) {
    return {
      ...baseFields(),
      title: 'What to check before you raise ad spend',
      slug: 'what-to-check-before-you-raise-ad-spend',
      meta_title: 'What to check before you raise ad spend',
      category: 'Marketing',
      excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
      meta_description:
        'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
      body,
      claims: [],
      cta: {
        names_brandible: true,
        fit_case: 'If it is not, Brandible can set it up.',
        walk_away_case: 'If tracking is already in place, you may not need Brandible.'
      }
    };
  }

  const claimedNeverArticle = assembleArticle(
    neverDraft(
      [
        '## Local ranking',
        '',
        `If you've claimed the profile but never finished setting it up, you're in a similar position. ${tokenAfterClaim(moreLikelyClaim)}`,
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n')
    ),
    neverSplitClaims
  );
  const claimedNeverProblems = validateGeneratedArticle(claimedNeverArticle, ctx(neverSplitPack, neverSplitClaims));
  assert(
    'never commentary before cited more-likely claim is not V6',
    /never finished/.test(claimedNeverArticle.body) &&
      claimedNeverArticle.body.includes(moreLikelyCited) &&
      !hasCode(claimedNeverProblems, 'V6_ABSOLUTE_WORDING') &&
      claimedNeverProblems.length === 0,
    claimedNeverProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const categoryNeverArticle = assembleArticle(
    neverDraft(
      [
        '## Local ranking',
        '',
        `If you've never looked at your category selection, that's worth doing this week. ${tokenAfterClaim(categoryClaim)}`,
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n')
    ),
    neverSplitClaims
  );
  const categoryNeverProblems = validateGeneratedArticle(categoryNeverArticle, ctx(neverSplitPack, neverSplitClaims));
  assert(
    'never commentary before cited category claim is not V6',
    /never looked/.test(categoryNeverArticle.body) &&
      categoryNeverArticle.body.includes(categoryCited) &&
      !hasCode(categoryNeverProblems, 'V6_ABSOLUTE_WORDING') &&
      categoryNeverProblems.length === 0,
    categoryNeverProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const overstrongLinkedAc = {
    ...claimedNeverArticle,
    body: claimedNeverArticle.body.replace(
      moreLikelyCited,
      `[Businesses with complete and accurate info will show up in local search results.](${moreLikelyClaim.url})`
    )
  };
  const overstrongLinkedProblems = validateGeneratedArticle(overstrongLinkedAc, ctx(neverSplitPack, neverSplitClaims));
  assert(
    'genuinely overstrong linked AC fact still fails V6',
    hasCode(overstrongLinkedProblems, 'V6_ABSOLUTE_WORDING'),
    overstrongLinkedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  assert(
    'V6 linked diagnostic quotes the linked factual text and preserves the source id',
    overstrongProblems.some(
      (item) =>
        item.code === 'V6_ABSOLUTE_WORDING' &&
        /Linked factual text “There's no way your ad is eligible to show\.”/.test(item.message) &&
        /\(S\d+\)/.test(item.message)
    ),
    overstrongProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const malformedV7Article = assembleArticle(
    ac3Draft(
      [
        '## Local ranking',
        '',
        OPERATIONAL_PADDING,
        '',
        "[There's no way to request or pay for a better local ranking on Google.",
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n')
    ),
    rankingClaims
  );
  const malformedV7Problems = validateGeneratedArticle(malformedV7Article, rankingCtx);
  assert(
    'malformed leading-bracket Google sentence is V7',
    hasCode(malformedV7Problems, 'V7_CLAIM_LEDGER'),
    malformedV7Problems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const malformedV7Repairs = collectSafetyRepairs(malformedV7Article, malformedV7Problems);
  const malformedV7Fallback = applySafetyFallback(malformedV7Article, malformedV7Problems);
  assert(
    'malformed leading-bracket V7 is collected and deleted',
    malformedV7Repairs.some((item) => item.type === 'v7_body') &&
      malformedV7Fallback.applied.includes('v7_body') &&
      !/There's no way to request or pay for a better local ranking on Google/.test(malformedV7Fallback.article.body),
    JSON.stringify({ repairs: malformedV7Repairs, body: malformedV7Fallback.article.body })
  );

  const verifiedLabel = 'Only verified businesses can show their business info on Maps and Search';
  const verifiedUrl = 'https://support.google.com/business/answer/7091?hl=en';
  const verifiedHeading = '## Your Google Business Profile Might Be the First Problem';
  const verifiedPathForward = 'So the path forward is giving Google more signal.';
  const verifiedCommentary = 'For local searches, some commentary goes here.';
  const verifiedDisplay = `${verifiedLabel}.`;
  const verifiedCitation = `[${SOURCE_LINK_LABEL}](${verifiedUrl})`;
  const unmatchedGoogle = "[There's no way to request or pay for a better local ranking on Google.";
  const githubSpanBody = [
    unmatchedGoogle,
    '',
    verifiedPathForward,
    '',
    verifiedHeading,
    '',
    verifiedCommentary,
    '',
    verifiedDisplay,
    '',
    verifiedCitation,
    '',
    OPERATIONAL_PADDING,
    '',
    'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
  ].join('\n');
  const githubSpanLinks = extractMarkdownLinks(githubSpanBody);
  assert(
    'GitHub unmatched-bracket body parses exactly one Markdown link',
    githubSpanLinks.length === 1,
    JSON.stringify(githubSpanLinks)
  );
  assert(
    'GitHub parsed link label is the short Source marker',
    githubSpanLinks[0].label === SOURCE_LINK_LABEL,
    githubSpanLinks[0] && githubSpanLinks[0].label
  );
  assert(
    'GitHub unmatched opening bracket is not part of that link',
    !githubSpanLinks[0].label.includes("There's no way") &&
      !githubSpanLinks[0].segment.includes("There's no way") &&
      githubSpanLinks[0].segment === verifiedCitation,
    JSON.stringify(githubSpanLinks[0])
  );
  assert(
    'GitHub parsed link does not span a blank line or heading',
    !githubSpanLinks[0].segment.includes('\n') &&
      !isMarkdownHeading(githubSpanLinks[0].segment) &&
      !githubSpanLinks[0].segment.includes('Your Google Business Profile') &&
      githubSpanLinks[0].href === verifiedUrl,
    githubSpanLinks[0].segment
  );

  const verifiedPack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: verifiedUrl,
        title: 'Tips to improve your local ranking on Google',
        excerpt: `${verifiedLabel}. Completing the profile helps customers find the right business.`
      }
    ]
  };
  const verifiedClaims = buildAllowedClaims(verifiedPack);
  const githubSpanArticle = assembleArticle(neverDraft(githubSpanBody), verifiedClaims);
  const githubSpanCtx = ctx(verifiedPack, verifiedClaims);
  const githubSpanFirst = validateGeneratedArticle(githubSpanArticle, githubSpanCtx);
  const githubSpanV6 = githubSpanFirst.filter((item) => item.code === 'V6_ABSOLUTE_WORDING');
  assert(
    'GitHub unmatched-bracket V6 quotes only the verified-businesses label',
    githubSpanV6.every(
      (item) =>
        item.message.includes(`“${verifiedLabel}”`) &&
        !/There's no way/.test(item.message) &&
        !/So the path forward/.test(item.message) &&
        !/Your Google Business Profile/.test(item.message) &&
        !/some commentary goes here/.test(item.message)
    ),
    githubSpanV6.map((item) => item.message).join(' | ')
  );
  assert(
    'GitHub unmatched-bracket V7 identifies the raw Google sentence',
    githubSpanFirst.some(
      (item) =>
        item.code === 'V7_CLAIM_LEDGER' &&
        /There's no way to request or pay for a better local ranking on Google/.test(item.message)
    ),
    githubSpanFirst.map((item) => `${item.code}: ${item.message}`).join(' | ')
  );

  const githubSpanFixed = runDeterministicRepairsToFixedPoint({
    article: githubSpanArticle,
    ctx: githubSpanCtx,
    allowedClaims: verifiedClaims,
    catalog,
    validate: validateGeneratedArticle
  });
  assert(
    'GitHub unmatched-bracket fixed-point does not refuse',
    githubSpanFixed.refused === false,
    JSON.stringify({
      reason: githubSpanFixed.reason,
      problems: (githubSpanFixed.problems || []).map((item) => `${item.code}: ${item.message}`),
      repairs: githubSpanFixed.repairs
    })
  );
  assert(
    'GitHub unmatched-bracket V7 deletes only the raw Google sentence',
    !/There's no way to request or pay for a better local ranking on Google/.test(githubSpanFixed.article.body) &&
      githubSpanFixed.article.body.includes(verifiedHeading) &&
      githubSpanFixed.article.body.includes(verifiedPathForward) &&
      githubSpanFixed.article.body.includes(verifiedCommentary) &&
      githubSpanFixed.article.body.includes(unmatchedGoogle) === false,
    githubSpanFixed.article.body
  );
  if (!githubSpanV6.length) {
    assert(
      'GitHub verified-businesses citation survives when it does not exceed the source',
      githubSpanFixed.article.body.includes(verifiedCitation),
      githubSpanFixed.article.body
    );
  } else {
    assert(
      'GitHub V6 repair does not consume surrounding paragraphs or headings',
      githubSpanFixed.article.body.includes(verifiedHeading) &&
        githubSpanFixed.article.body.includes(verifiedPathForward) &&
        githubSpanFixed.article.body.includes(verifiedCommentary) &&
        !githubSpanFixed.article.body.includes(verifiedCitation),
      githubSpanFixed.article.body
    );
  }
  assert(
    'GitHub unmatched-bracket final validation is clean',
    githubSpanFixed.problems.length === 0,
    (githubSpanFixed.problems || []).map((item) => `${item.code}: ${item.message}`).join(' | ')
  );

  const overstrongLabel = 'Only verified businesses can never lose their business info on Maps and Search';
  const overstrongCitation = `[${overstrongLabel}](${verifiedUrl})`;
  const overstrongBody = `${githubSpanBody.replace(verifiedCitation, overstrongCitation)}\n\n${OPERATIONAL_PADDING}\n`;
  const overstrongLinks = extractMarkdownLinks(overstrongBody);
  assert(
    'overstrong verified-businesses citation still parses as one bounded link',
    overstrongLinks.length === 1 && overstrongLinks[0].label === overstrongLabel,
    JSON.stringify(overstrongLinks)
  );
  const overstrongArticle = assembleArticle(neverDraft(overstrongBody), verifiedClaims);
  const overstrongFirst = validateGeneratedArticle(overstrongArticle, githubSpanCtx);
  const overstrongV6 = overstrongFirst.filter((item) => item.code === 'V6_ABSOLUTE_WORDING');
  assert(
    'overstrong citation V6 quotes only that label',
    overstrongV6.some((item) => item.message.includes(`“${overstrongLabel}”`)) &&
      overstrongV6.every(
        (item) =>
          !/There's no way/.test(item.message) &&
          !/So the path forward/.test(item.message) &&
          !/Your Google Business Profile/.test(item.message)
      ),
    overstrongV6.map((item) => item.message).join(' | ')
  );
  const overstrongFixed = runDeterministicRepairsToFixedPoint({
    article: overstrongArticle,
    ctx: githubSpanCtx,
    allowedClaims: verifiedClaims,
    catalog,
    validate: validateGeneratedArticle
  });
  assert(
    'overstrong V6 deletes only the citation segment',
    overstrongFixed.refused === false &&
      !overstrongFixed.article.body.includes(overstrongCitation) &&
      !/There's no way to request or pay for a better local ranking on Google/.test(overstrongFixed.article.body) &&
      overstrongFixed.article.body.includes(verifiedHeading) &&
      overstrongFixed.article.body.includes(verifiedPathForward) &&
      overstrongFixed.article.body.includes(verifiedCommentary) &&
      overstrongFixed.problems.length === 0,
    JSON.stringify({
      reason: overstrongFixed.reason,
      body: overstrongFixed.article.body,
      problems: (overstrongFixed.problems || []).map((item) => `${item.code}: ${item.message}`)
    })
  );

  markdownSegmentFixtures();
  featuredImageUrlFixtures();
  await structuredOutputFixtures();

  const numberedEvidence = [];
  for (let i = 1; i <= 21; i += 1) {
    if (i === 6) {
      numberedEvidence.push({
        about: 'complete info',
        quote: 'Businesses with complete and accurate info are more likely to show up in local search results.'
      });
    } else if (i === 21) {
      numberedEvidence.push({
        about: 'category edit',
        quote: 'If you add or edit an existing category, you might be asked to verify the business again.'
      });
    } else {
      numberedEvidence.push({
        about: `filler ${i}`,
        quote: `Google Business Profile filler claim number ${i} stays long enough for an evidence unit.`
      });
    }
  }
  const numberedPack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://support.google.com/business/answer/7091?hl=en',
        title: 'Tips to improve your local ranking on Google',
        excerpt: '',
        evidence: numberedEvidence
      }
    ]
  };
  const numberedClaims = buildAllowedClaims(numberedPack);
  const ac6 = numberedClaims.find((item) => item.id === 'AC6');
  const ac21 = numberedClaims.find((item) => item.id === 'AC21');
  assert(
    'numbered pack exposes AC6 and AC21',
    Boolean(ac6 && ac21 && /more likely/.test(ac6.safe_wording) && /might be asked/.test(ac21.safe_wording)),
    JSON.stringify(numberedClaims.map((item) => item.id + ':' + (item.safe_wording || '').slice(0, 40)))
  );
  const ac6Cited = renderCitedClaim(ac6, { cite: true });
  const ac21Cited = renderCitedClaim(ac21, { cite: true });
  const numberedCtx = ctx(numberedPack, numberedClaims);
  const githubLikeDraft = neverDraft(
    [
      '## Local ranking',
      '',
      `If you've claimed the profile but never finished setting it up, you're in a similar position. ${tokenAfterClaim(ac6)}`,
      '',
      `If you've never looked at your category selection, that's worth doing this week. ${tokenAfterClaim(ac21)}`,
      '',
      'Everyone can get a listing to show up overnight.',
      '',
      "[There's no way to request or pay for a better local ranking on Google.",
      '',
      'Fix the listing first — then judge spend.',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  );
  const githubAssembled = assembleArticle(githubLikeDraft, numberedClaims);
  const githubMid = validateGeneratedArticle(githubAssembled, numberedCtx);
  const githubFallback = applySafetyFallback(githubAssembled, githubMid);
  let githubArticle = githubAssembled;
  if (githubFallback.applied.length && !githubFallback.refused) {
    githubArticle = githubFallback.article;
    if (githubFallback.needsAssemble) {
      githubArticle = assembleArticle(githubArticle, numberedClaims);
    }
    githubArticle = refreshAssemblyState(githubArticle, numberedClaims);
  }
  const githubFinal = validateGeneratedArticle(githubArticle, numberedCtx);
  assert(
    'GitHub-like pipeline applies em dash, V9, and V7 repairs',
    githubFallback.applied.includes('em_dash') &&
      githubFallback.applied.includes('v9_body') &&
      githubFallback.applied.includes('v7_body') &&
      githubFallback.applied.length === 3,
    JSON.stringify({ applied: githubFallback.applied, mid: githubMid.map((item) => item.code) })
  );
  assert(
    'GitHub-like pipeline preserves AC6 and AC21',
    githubArticle.body.includes(ac6Cited) && githubArticle.body.includes(ac21Cited),
    githubArticle.body
  );
  assert(
    'GitHub-like pipeline removes em dash, everyone, and raw V7',
    !githubArticle.body.includes('\u2014') &&
      !/\beveryone\b/i.test(githubArticle.body) &&
      !/\[There's no way to request or pay for a better local ranking on Google\.(?!])/m.test(githubArticle.body),
    githubArticle.body
  );
  assert(
    'GitHub-like pipeline has no false V6 and passes final validation',
    !hasCode(githubFinal, 'V6_ABSOLUTE_WORDING') && githubFinal.length === 0,
    githubFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const latestEvidence = [];
  for (let i = 1; i <= 5; i += 1) {
    if (i === 5) {
      latestEvidence.push({
        about: 'prominence',
        quote:
          'Prominence means how well-known a business is. A business that is prominent in the real world is more likely to be prominent in local search results.'
      });
    } else {
      latestEvidence.push({
        about: `filler ${i}`,
        quote: `Google Business Profile filler claim number ${i} stays long enough for an evidence unit.`
      });
    }
  }
  const latestPack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://support.google.com/business/answer/7091?hl=en',
        title: 'Tips to improve your local ranking on Google',
        excerpt: '',
        evidence: latestEvidence
      }
    ]
  };
  const latestClaims = buildAllowedClaims(latestPack);
  const ac5 = latestClaims.find((item) => item.id === 'AC5');
  assert(
    'latest-run pack exposes AC5 prominence claim',
    Boolean(ac5 && /Prominence means how well-known a business is/.test(ac5.safe_wording || ac5.claim)),
    JSON.stringify(ac5)
  );
  const ac5Cited = renderCitedClaim(ac5, { cite: true });
  const latestCtx = ctx(latestPack, latestClaims);
  const latestDraft = neverDraft(
    [
      'That depends on what the site actually has.',
      '',
      OPERATIONAL_PADDING,
      '',
      '### No Reviews, or Reviews That Never Get a Response',
      '',
      tokenAfterClaim(ac5),
      '',
      'Everyone assumes the listing fixes itself.',
      '',
      "[There's no way to request or pay for a better local ranking on Google.",
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  );
  const latestAssembled = assembleArticle(latestDraft, latestClaims);
  const latestUnits = segmentMarkdownSentences(latestAssembled.body);
  const commentaryUnit = latestUnits.find((item) => item === 'That depends on what the site actually has.');
  const headingUnit = latestUnits.find((item) => item === '### No Reviews, or Reviews That Never Get a Response');
  const prominenceUnit = latestUnits.find((item) => /Prominence means how well-known a business is/.test(item));
  const ac5CiteUnit = latestUnits.find((item) => item.includes(ac5Cited));
  assert(
    'latest-run commentary before ### is its own sentence',
    Boolean(commentaryUnit) && !/No Reviews/.test(commentaryUnit) && !/Prominence/.test(commentaryUnit),
    JSON.stringify(latestUnits)
  );
  assert(
    'latest-run ### No Reviews heading is its own unit',
    Boolean(headingUnit) &&
      isMarkdownHeading(headingUnit) &&
      !/That depends/.test(headingUnit) &&
      !/Prominence/.test(headingUnit),
    JSON.stringify(latestUnits)
  );
  assert(
    'latest-run AC5 is its own cited factual unit',
    Boolean(prominenceUnit) &&
      Boolean(ac5CiteUnit) &&
      prominenceUnit !== commentaryUnit &&
      prominenceUnit !== headingUnit &&
      ac5CiteUnit !== commentaryUnit &&
      ac5CiteUnit !== headingUnit,
    JSON.stringify({ ac5Cited, prominenceUnit, ac5CiteUnit, units: latestUnits })
  );

  const latestFirst = validateGeneratedArticle(latestAssembled, latestCtx);
  assert(
    'latest-run commentary/heading do not cause false V6 against AC5',
    !latestFirst.some((item) => item.code === 'V6_ABSOLUTE_WORDING' && /AC5/.test(item.message)),
    latestFirst.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  assert(
    'latest-run everyone produces V9',
    hasCode(latestFirst, 'V9_QUANTIFIER') &&
      latestFirst.some((item) => /unsupported quantifier in body/i.test(item.message)),
    latestFirst.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  assert(
    'latest-run malformed leading-[ raw Google assertion produces V7',
    latestFirst.some(
      (item) =>
        item.code === 'V7_CLAIM_LEDGER' &&
        /factual platform assertion is not an approved claim token/i.test(item.message) &&
        /There's no way to request or pay for a better local ranking on Google/i.test(item.message)
    ),
    latestFirst.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const latestRevised = latestAssembled;
  const latestAfterRevision = validateGeneratedArticle(latestRevised, latestCtx);
  const latestFallback = applySafetyFallback(latestRevised, latestAfterRevision);
  assert(
    'latest-run existing v7_body fallback deletes the raw Google assertion',
    !latestFallback.refused &&
      latestFallback.applied.includes('v7_body') &&
      latestFallback.applied.includes('v9_body') &&
      !/There's no way to request or pay for a better local ranking on Google/.test(latestFallback.article.body),
    JSON.stringify({ applied: latestFallback.applied, body: latestFallback.article.body })
  );

  let latestArticle = latestRevised;
  if (latestFallback.applied.length && !latestFallback.refused) {
    latestArticle = latestFallback.article;
    if (latestFallback.needsAssemble) {
      latestArticle = assembleArticle(latestArticle, latestClaims);
    }
    latestArticle = refreshAssemblyState(latestArticle, latestClaims);
  }
  const latestFinal = validateGeneratedArticle(latestArticle, latestCtx);
  assert(
    'latest-run everyone is deleted and AC5 remains intact',
    !/\beveryone\b/i.test(latestArticle.body) && latestArticle.body.includes(ac5Cited),
    latestArticle.body
  );
  assert(
    'latest-run refreshed sourced ledger still contains AC5',
    latestArticle.claim_tokens_used.includes('AC5') &&
      latestArticle.claims.some((item) => item.kind === 'sourced_fact' && item.allowed_claim_id === 'AC5') &&
      latestArticle.rendered_facts.some((item) => item.id === 'AC5' && latestArticle.body.includes(item.text)),
    JSON.stringify({
      used: latestArticle.claim_tokens_used,
      claims: latestArticle.claims,
      rendered: latestArticle.rendered_facts
    })
  );
  assert(
    'latest-run final validation has zero problems',
    latestFinal.length === 0,
    latestFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const webDesignCatalog = {
    posts: [],
    services: [
      { title: 'Web Design', url: '/services/web-design/' },
      { title: 'Digital Marketing', url: '/services/digital-marketing/' }
    ],
    core: []
  };
  const latestTripleCtx = ctx(latestPack, latestClaims, webDesignCatalog);
  const latestTripleDraft = neverDraft(
    [
      'That depends on what the site actually has.',
      '',
      '### No Reviews, or Reviews That Never Get a Response',
      '',
      tokenAfterClaim(ac5),
      '',
      'Everyone assumes the listing fixes itself.',
      '',
      "[There's no way to request or pay for a better local ranking on Google.",
      '',
      'Start with [website design](/services/web-design/) if the site is the leak.',
      '',
      'Brandible also does [digital marketing](/services/digital-marketing/) when search is the gap.',
      '',
      'A [web design service](/services/web-design/) is only useful after the listing is honest.',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  );
  const latestTripleAssembled = assembleArticle(latestTripleDraft, latestClaims);
  const latestTripleProblems = validateGeneratedArticle(latestTripleAssembled, latestTripleCtx);
  const latestTripleFallback = applySafetyFallback(latestTripleAssembled, latestTripleProblems);
  let latestTripleArticle = latestTripleAssembled;
  if (latestTripleFallback.applied.length && !latestTripleFallback.refused) {
    latestTripleArticle = latestTripleFallback.article;
    if (latestTripleFallback.needsAssemble) {
      latestTripleArticle = assembleArticle(latestTripleArticle, latestClaims);
    }
    latestTripleArticle = refreshAssemblyState(latestTripleArticle, latestClaims);
  }
  const latestTripleFinal = validateGeneratedArticle(latestTripleArticle, latestTripleCtx);
  const latestTripleHrefs = extractMarkdownHrefs(latestTripleArticle.body);
  const webDesignHrefs = latestTripleHrefs.filter((href) => href === '/services/web-design/');
  assert(
    'latest-run triple fallback applies v9, v7, and duplicate_internal_link',
    !latestTripleFallback.refused &&
      latestTripleFallback.applied.includes('v9_body') &&
      latestTripleFallback.applied.includes('v7_body') &&
      latestTripleFallback.applied.includes('duplicate_internal_link') &&
      latestTripleFallback.applied.length === 3,
    JSON.stringify({
      applied: latestTripleFallback.applied,
      problems: latestTripleProblems.map((item) => `${item.id}: ${item.message}`)
    })
  );
  assert(
    'latest-run first /services/web-design/ link remains and second becomes plain text',
    latestTripleArticle.body.includes('[website design](/services/web-design/)') &&
      !latestTripleArticle.body.includes('[web design service](/services/web-design/)') &&
      /A web design service is only useful after the listing is honest/.test(latestTripleArticle.body),
    latestTripleArticle.body
  );
  assert(
    'latest-run exactly one /services/web-design/ href remains and other internals are unchanged',
    webDesignHrefs.length === 1 &&
      latestTripleHrefs.filter((href) => href === '/services/digital-marketing/').length === 1 &&
      latestTripleArticle.body.includes('[digital marketing](/services/digital-marketing/)'),
    JSON.stringify({ hrefs: latestTripleHrefs, body: latestTripleArticle.body })
  );
  assert(
    'latest-run triple final validation has zero problems',
    latestTripleFinal.length === 0 &&
      !/\beveryone\b/i.test(latestTripleArticle.body) &&
      !/There's no way to request or pay for a better local ranking on Google/.test(latestTripleArticle.body) &&
      latestTripleArticle.body.includes(ac5Cited),
    latestTripleFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const externalRepeatBody = [
    `See [Ad Rank](${adsClaim.url}) once.`,
    '',
    `See [Ad Rank again](${adsClaim.url}) twice.`,
    '',
    'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
  ].join('\n');
  const externalRepeatArticle = {
    ...tokenArticle,
    body: `${tokenArticle.body.trim()}\n\n${externalRepeatBody}\n`
  };
  const externalRepeatProblems = [
    { code: 'V10_OTHER', message: `Internal link repeated: ${adsClaim.url}` },
    { code: 'V10_OTHER', message: 'Internal link repeated: https://example.com/repeat/' }
  ];
  const externalRepeatRepairs = collectSafetyRepairs(externalRepeatArticle, externalRepeatProblems);
  const externalRepeatDeduped = dedupeInternalLink(externalRepeatArticle.body, adsClaim.url);
  assert(
    'repeated external URL is not collected as duplicate_internal_link',
    externalRepeatRepairs.every((item) => item.type !== 'duplicate_internal_link'),
    JSON.stringify(externalRepeatRepairs)
  );
  assert(
    'repeated external URL is not modified by duplicate_internal_link repair',
    externalRepeatDeduped === externalRepeatArticle.body &&
      (externalRepeatArticle.body.match(new RegExp(`\\]\\(${adsClaim.url.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\)`, 'g')) || [])
        .length >= 2,
    externalRepeatDeduped
  );

  const v4Compiler = applySafetyFallback(missingCanonicalLink, missingCanonicalProblems, {
    allowedClaims: linkedEvidenceClaims
  });
  assert(
    'V4 still hard fails in the deterministic compiler',
    v4Compiler.refused === true && v4Compiler.applied.length === 0,
    JSON.stringify({ refused: v4Compiler.refused, reason: v4Compiler.reason, applied: v4Compiler.applied })
  );

  const percentLossArticle = {
    ...tokenArticle,
    body: [
      '## How the auction works',
      '',
      'Google Ads runs an auction every time a search happens and that sentence is long enough to dominate this short draft body for the content-loss budget check.',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n'),
    rendered_facts: [],
    claim_tokens_used: [],
    claims: (tokenArticle.claims || []).filter((item) => item.kind !== 'sourced_fact')
  };
  const percentLossProblems = validateGeneratedArticle(percentLossArticle, adsCtx);
  const percentLossFallback = applySafetyFallback(percentLossArticle, percentLossProblems, {
    allowedClaims: []
  });
  assert(
    '20% deleted content refuses the draft',
    percentLossFallback.refused === true && /20%/.test(String(percentLossFallback.reason || '')),
    JSON.stringify({
      refused: percentLossFallback.refused,
      reason: percentLossFallback.reason,
      deletedChars: percentLossFallback.deletedChars,
      bodyChars: percentLossArticle.body.length,
      problems: percentLossProblems.map((item) => item.code)
    })
  );

  const ciPack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://support.google.com/business/answer/7091?hl=en',
        title: 'Tips to improve your local ranking on Google',
        excerpt: '',
        evidence: [
          {
            about: 'complete info',
            quote:
              'Businesses with complete and accurate info are more likely to show up in local search results.'
          },
          {
            about: 'prominence',
            quote: 'Prominence means how well-known a business is.'
          }
        ]
      }
    ]
  };
  const ciClaims = buildAllowedClaims(ciPack);
  const ciLikely = ciClaims.find((item) => /more likely/.test(item.safe_wording || item.claim));
  const ciProminence = ciClaims.find((item) =>
    /Prominence means how well-known a business is/.test(item.safe_wording || item.claim)
  );
  assert(
    'CI-path pack exposes a more-likely claim and a prominence claim',
    Boolean(ciLikely && ciProminence && ciLikely.id !== ciProminence.id),
    JSON.stringify(ciClaims.map((item) => item.id + ':' + (item.safe_wording || '').slice(0, 40)))
  );
  const ciLikelyCited = renderCitedClaim(ciLikely, { cite: true });
  const ciProminenceCited = renderCitedClaim(ciProminence, { cite: true });
  const ciCatalog = {
    posts: [],
    services: [
      { title: 'Web Design', url: '/services/web-design/' },
      { title: 'Digital Marketing', url: '/services/digital-marketing/' }
    ],
    core: []
  };
  const ciCtx = ctx(ciPack, ciClaims, ciCatalog);
  const ciDraft = neverDraft(
    [
      '## Local ranking',
      '',
      'That depends on what the site actually has.',
      '',
      'A shop can get the listing honest before it spends another dollar on ads. The order of operations is still the listing, the site, then the campaign. Keep notes on what you changed and look at the phone log afterward. None of that requires a new slogan.',
      '',
      'Businesses with complete and accurate info will show up in local search results.',
      '',
      tokenAfterClaim(ciProminence),
      '',
      'Everyone assumes the listing fixes itself.',
      '',
      "[There's no way to request or pay for a better local ranking on Google.",
      '',
      'Real photos perform better than stock on a listing.',
      '',
      'See [Doorstep Detailer](https://www.doorstepdetailer.com/) for a nearby example.',
      '',
      'Start with [website design](/services/web-design/) if the site is the leak.',
      '',
      'Brandible also does [digital marketing](/services/digital-marketing/) when search is the gap.',
      '',
      'A [web design service](/services/web-design/) is only useful after the listing is honest.',
      '',
      'Fix the listing first — then judge spend.',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  );
  const ciAssembled = assembleArticle(ciDraft, ciClaims);
  const ciMid = validateGeneratedArticle(ciAssembled, ciCtx);
  const ciFallback = applySafetyFallback(ciAssembled, ciMid, { allowedClaims: ciClaims, catalog: ciCatalog });
  let ciArticle = ciAssembled;
  if (ciFallback.applied.length && !ciFallback.refused) {
    ciArticle = ciFallback.article;
    if (ciFallback.needsAssemble) {
      ciArticle = assembleArticle(ciArticle, ciClaims);
    }
    ciArticle = refreshAssemblyState(ciArticle, ciClaims);
  }
  const ciFinal = validateGeneratedArticle(ciArticle, ciCtx);
  const ciHrefs = extractMarkdownHrefs(ciArticle.body);
  assert(
    'CI-path compiler does not invoke a model revision',
    /Skipping model revision/.test(fs.readFileSync(path.join(__dirname, '../draft-blog.js'), 'utf8'))
  );
  assert(
    'CI-path compiler applies safe repairs without paraphrasing',
    !ciFallback.refused &&
      ciFallback.applied.includes('v9_body') &&
      ciFallback.applied.includes('v7_body') &&
      ciFallback.applied.includes('em_dash') &&
      ciFallback.applied.includes('duplicate_internal_link') &&
      ciFallback.applied.includes('unwrap_link') &&
      (ciFallback.applied.includes('v3_body') || ciFallback.applied.includes('deleted_segment')) &&
      ciFallback.applied.includes('v6_replace_token'),
    JSON.stringify({
      applied: ciFallback.applied,
      reason: ciFallback.reason,
      mid: ciMid.map((item) => `${item.id}: ${item.message}`)
    })
  );
  assert(
    'CI-path unsupported content is deleted and AC claims remain cited',
    !/\beveryone\b/i.test(ciArticle.body) &&
      !/There's no way to request or pay for a better local ranking on Google/.test(ciArticle.body) &&
      !/perform better than/.test(ciArticle.body) &&
      !/will show up in local search results/.test(ciArticle.body) &&
      /more likely to show up/.test(ciArticle.body) &&
      /Prominence means how well-known a business is/.test(ciArticle.body) &&
      (ciArticle.body.match(/\[Source\]\(/g) || []).length >= 2,
    ciArticle.body
  );
  assert(
    'CI-path link anchor text survives unwrapping',
    /See Doorstep Detailer for a nearby example/.test(ciArticle.body) &&
      !ciArticle.body.includes('https://www.doorstepdetailer.com/') &&
      ciArticle.body.includes('[website design](/services/web-design/)') &&
      !ciArticle.body.includes('[web design service](/services/web-design/)') &&
      /A web design service is only useful after the listing is honest/.test(ciArticle.body) &&
      ciHrefs.filter((href) => href === '/services/web-design/').length === 1 &&
      ciArticle.body.includes('[digital marketing](/services/digital-marketing/)') &&
      !ciArticle.body.includes('\u2014'),
    JSON.stringify({ hrefs: ciHrefs, body: ciArticle.body })
  );
  assert(
    'CI-path final validation has zero problems',
    ciFinal.length === 0,
    ciFinal.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const stagedS2Url = 'https://support.google.com/business/answer/7091?hl=en';
  const stagedPack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: adsClaim.url,
        title: 'About Ad Rank',
        excerpt:
          'Google Ads uses Ad Rank to determine whether your ad is eligible to show and where it appears. Ad Rank is recalculated each time your ad is eligible to compete in an auction.'
      },
      {
        id: 'S2',
        url: stagedS2Url,
        title: 'Tips to improve your local ranking on Google',
        excerpt: 'Businesses with complete and accurate info are more likely to show up in local search results.'
      }
    ]
  };
  const stagedClaims = buildAllowedClaims(stagedPack);
  const stagedAdsClaim = stagedClaims.find((item) => item.url === adsClaim.url) || stagedClaims[0];
  const stagedLeftover =
    'Ad Rank to determine whether your ad is eligible to show and where it appears.';
  const stagedPad = [
    OPERATIONAL_PADDING,
    OPERATIONAL_PADDING,
    OPERATIONAL_PADDING,
    OPERATIONAL_PADDING,
    'A shop can keep the same practical checklist for months without inventing a new platform rule.',
    'Write down who answers, how fast they answer, and whether the page matches the promise in the ad.',
    'None of that requires a ranking guarantee or a new Google assertion in the close of the article.'
  ].join(' ');
  const stagedDraft = neverDraft(
    [
      '## How the auction works',
      '',
      stagedPad,
      '',
      stagedLeftover,
      '',
      `Start with [There's no way to request or pay for a better local ranking on Google.]Everyone assumes the listing fixes itself {{${stagedAdsClaim.id}}}(${stagedS2Url})`,
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  );
  const stagedAssembled = assembleArticle(stagedDraft, stagedClaims);
  const stagedCtx = ctx(stagedPack, stagedClaims);
  const stagedRoundCodes = [];
  const stagedResult = runDeterministicRepairsToFixedPoint({
    article: stagedAssembled,
    ctx: stagedCtx,
    allowedClaims: stagedClaims,
    catalog,
    validate: (article, context) => {
      const problems = validateGeneratedArticle(article, context);
      stagedRoundCodes.push(problems.map((item) => item.code));
      return problems;
    }
  });
  assert(
    'staged emergence round 1 is V9 plus the leftover raw Ad Rank fragment',
    stagedRoundCodes[0] &&
      stagedRoundCodes[0].includes('V9_QUANTIFIER') &&
      stagedRoundCodes[0].includes('V7_CLAIM_LEDGER'),
    JSON.stringify(stagedRoundCodes)
  );
  assert(
    'staged leftover Ad Rank fragment is no longer hidden behind a giant evidence anchor',
    stagedRoundCodes[0].includes('V7_CLAIM_LEDGER') &&
      (stagedRoundCodes.length === 1 || (stagedRoundCodes[1] && stagedRoundCodes[1].length === 0) || stagedResult.problems.length === 0),
    JSON.stringify(stagedRoundCodes)
  );
  assert(
    'staged emergence finishes clean after deleting the leftover fragment and everyone',
    stagedResult.refused === false &&
      stagedResult.problems.length === 0 &&
      stagedRoundCodes[stagedRoundCodes.length - 1] &&
      stagedRoundCodes[stagedRoundCodes.length - 1].length === 0,
    JSON.stringify({
      refused: stagedResult.refused,
      reason: stagedResult.reason,
      rounds: stagedResult.rounds,
      codes: stagedRoundCodes,
      repairs: stagedResult.repairs
    })
  );
  assert(
    'staged emergence audit counts deletions against the original body',
    stagedResult.repairs.some((item) => item.code === 'V9_QUANTIFIER') &&
      stagedResult.repairs.some((item) => item.code === 'V7_CLAIM_LEDGER') &&
      stagedResult.originalBodyChars === stagedAssembled.body.length &&
      stagedResult.deletedChars <= Math.floor(stagedAssembled.body.length * 0.2) &&
      stagedResult.deletedSegments <= MAX_DELETED_SEGMENTS,
    JSON.stringify({
      repairs: stagedResult.repairs,
      originalBodyChars: stagedResult.originalBodyChars,
      assembledChars: stagedAssembled.body.length,
      deletedChars: stagedResult.deletedChars,
      deletedSegments: stagedResult.deletedSegments
    })
  );

  const lossA =
    'Google Ads runs an auction every time a search happens and that sentence is written long enough to take just over eleven percent of this body once the rest of the article is kept compact for the cumulative-loss check.';
  const lossB =
    'Conversion tracking lets you track whether clicks become calls after the visit and that sentence is also written long enough to take just over eleven percent on the second deterministic round.';
  const lossTarget = Math.ceil(Math.max(lossA.length, lossB.length) / 0.12);
  let lossPad = 'Keep the notes in one place and look at the phone log afterward.';
  const lossShell = () =>
    ['## How the auction works', '', lossPad, '', lossA, '', lossB, '', tokenArticle.body].join('\n');
  while (lossShell().length < lossTarget) {
    lossPad += ' Keep the notes in one place and look at the phone log afterward.';
  }
  const lossArticle = {
    ...tokenArticle,
    body: lossShell()
  };
  const lossOriginal = lossArticle.body.length;
  assert(
    'cumulative 11% + 11% sentences exceed 20% of the original body',
    lossA.length / lossOriginal > 0.1 &&
      lossB.length / lossOriginal > 0.1 &&
      (lossA.length + lossB.length) / lossOriginal > 0.2,
    JSON.stringify({ a: lossA.length, b: lossB.length, original: lossOriginal })
  );
  let lossCalls = 0;
  const lossResult = runDeterministicRepairsToFixedPoint({
    article: lossArticle,
    ctx: adsCtx,
    allowedClaims: [],
    catalog,
    validate: (article) => {
      lossCalls += 1;
      const body = String(article.body || '');
      if (lossCalls === 1 && body.includes(lossA)) {
        return stampProblems([
          {
            code: 'V7_CLAIM_LEDGER',
            message: `Factual platform assertion is not an approved claim token: “${lossA}” Replace it with an approved {{AC#}} token or delete it. Do not invent a new sourced sentence.`
          }
        ]);
      }
      if (body.includes(lossB)) {
        return stampProblems([
          {
            code: 'V7_CLAIM_LEDGER',
            message: `Factual platform assertion is not an approved claim token: “${lossB}” Replace it with an approved {{AC#}} token or delete it. Do not invent a new sourced sentence.`
          }
        ]);
      }
      return [];
    }
  });
  assert(
    'round 1 11% plus round 2 11% refuses the cumulative 20% budget',
    lossResult.refused === true &&
      /20%/.test(String(lossResult.reason || '')) &&
      lossResult.originalBodyChars === lossOriginal &&
      lossResult.deletedChars > Math.floor(lossOriginal * 0.2),
    JSON.stringify({
      refused: lossResult.refused,
      reason: lossResult.reason,
      originalBodyChars: lossResult.originalBodyChars,
      deletedChars: lossResult.deletedChars,
      calls: lossCalls
    })
  );

  const sevenV7 = [
    'Google Ads runs an auction every time a search happens.',
    'Conversion tracking lets you track whether clicks become calls after the visit.',
    'Google Search ads use bidding for a position instead of a reserved placement.',
    'Google Ads determines whether a click is tracked after the auction finishes.',
    'Google Ads recalculates Ad Rank to determine whether your ad is eligible to show.',
    "Google doesn't accept payment to rank a site higher in the organic results.",
    'Google Search ads let you track whether the auction produced a click.'
  ];
  const sevenArticle = insertBeforeCta(
    {
      ...tokenArticle,
      body: `${tokenArticle.body.trim()}\n\n${OPERATIONAL_PADDING}\n\n${OPERATIONAL_PADDING}\n\n${OPERATIONAL_PADDING}\n\n${OPERATIONAL_PADDING}\n`
    },
    sevenV7.join('\n\n')
  );
  let sevenCalls = 0;
  const sevenResult = runDeterministicRepairsToFixedPoint({
    article: sevenArticle,
    ctx: adsCtx,
    allowedClaims: [],
    catalog,
    validate: (article) => {
      sevenCalls += 1;
      const remaining = sevenV7.filter((sentence) => String(article.body || '').includes(sentence));
      const slice = sevenCalls === 1 ? remaining.slice(0, 4) : remaining.slice(0, 3);
      return stampProblems(
        slice.map((sentence) => ({
          code: 'V7_CLAIM_LEDGER',
          message: `Factual platform assertion is not an approved claim token: “${sentence}” Replace it with an approved {{AC#}} token or delete it. Do not invent a new sourced sentence.`
        }))
      );
    }
  });
  assert(
    'round 1 four deletions plus round 2 three more refuses at 7 total segments',
    sevenResult.refused === true &&
      /7 Markdown segments/.test(String(sevenResult.reason || '')) &&
      sevenResult.deletedSegments > MAX_DELETED_SEGMENTS,
    JSON.stringify({
      refused: sevenResult.refused,
      reason: sevenResult.reason,
      deletedSegments: sevenResult.deletedSegments,
      calls: sevenCalls
    })
  );

  let noProgressCalls = 0;
  const noProgressResult = runDeterministicRepairsToFixedPoint({
    article: tokenArticle,
    ctx: adsCtx,
    allowedClaims: adsAllowed,
    catalog,
    validate: () => {
      noProgressCalls += 1;
      return stampProblems([{ code: 'V10_OTHER', message: 'Contains an em dash.' }]);
    }
  });
  assert(
    'repeated identical validation state after a no-op repair refuses',
    noProgressResult.refused === true &&
      /no article change|identical validation state/i.test(String(noProgressResult.reason || '')),
    JSON.stringify({
      refused: noProgressResult.refused,
      reason: noProgressResult.reason,
      calls: noProgressCalls
    })
  );

  let v4RoundCalls = 0;
  const v4RoundArticle = insertBeforeCta(tokenArticle, 'Everyone assumes the listing fixes itself.');
  const v4RoundResult = runDeterministicRepairsToFixedPoint({
    article: v4RoundArticle,
    ctx: adsCtx,
    allowedClaims: adsAllowed,
    catalog,
    validate: () => {
      v4RoundCalls += 1;
      if (v4RoundCalls === 1) {
        return stampProblems([
          {
            code: 'V9_QUANTIFIER',
            message: 'Unsupported quantifier in body: “everyone”.'
          }
        ]);
      }
      return stampProblems([
        {
          code: 'V4_MISSING_SOURCE_LINK',
          message:
            'Approved claim AC1 is missing its reader-facing source link: “Ad Rank is recalculated.” Code should insert a markdown link to https://support.google.com/google-ads/answer/1722122.'
        }
      ]);
    }
  });
  assert(
    'V4 appearing in round 2 hard fails immediately',
    v4RoundResult.refused === true &&
      /V4_MISSING_SOURCE_LINK/.test(String(v4RoundResult.reason || '')) &&
      v4RoundResult.repairs.some((item) => item.round === 1 && item.code === 'V9_QUANTIFIER'),
    JSON.stringify({
      refused: v4RoundResult.refused,
      reason: v4RoundResult.reason,
      repairs: v4RoundResult.repairs,
      calls: v4RoundCalls
    })
  );
  assert(
    'later refusal keeps earlier-round fixes',
    !/Everyone assumes the listing fixes itself/.test(String(v4RoundResult.article.body || '')),
    v4RoundResult.article.body
  );

  const migratePack = {
    needed: true,
    sources: [
      {
        id: 'S1',
        url: 'https://developers.google.com/search/docs/crawling-indexing/site-move-with-url-changes',
        title: 'Site moves with URL changes',
        excerpt:
          'Expect temporary fluctuation in site ranking during the move. With any significant change to a site, you may experience ranking fluctuations while Google recrawls and reindexes your site.'
      }
    ]
  };
  const migrateClaims = buildAllowedClaims(migratePack);
  const migrateClaim =
    migrateClaims.find((item) => /significant change to a site/i.test(item.evidence || item.claim)) || migrateClaims[1];
  assert('migration pack exposes a significant-change claim', Boolean(migrateClaim), JSON.stringify(migrateClaims));
  const migrateCtx = ctx(migratePack, migrateClaims);
  const migrateParaphrase =
    'Google notes that significant site changes can cause temporary ranking fluctuations.';
  const conciseSourced = assembleArticle(
    {
      ...baseFields(),
      title: 'What to check before you raise ad spend',
      slug: 'what-to-check-before-you-raise-ad-spend',
      meta_title: 'What to check before you raise ad spend',
      category: 'Marketing',
      excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
      meta_description:
        'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
      body: [
        '## Site moves',
        '',
        `${migrateParaphrase} {{${migrateClaim.id}}}`,
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n'),
      claims: [],
      cta: {
        names_brandible: true,
        fit_case: 'If it is not, Brandible can set it up.',
        walk_away_case: 'If tracking is already in place, you may not need Brandible.'
      }
    },
    migrateClaims
  );
  const conciseLinks = extractMarkdownLinks(conciseSourced.body);
  const conciseProblems = validateGeneratedArticle(conciseSourced, migrateCtx);
  assert(
    'concise sourced claim keeps Brandible prose and a short Source marker',
    conciseSourced.body.includes(migrateParaphrase) &&
      conciseLinks.length === 1 &&
      conciseLinks[0].label === SOURCE_LINK_LABEL &&
      conciseLinks[0].href === migrateClaim.url &&
      !conciseSourced.body.includes(`[${String(migrateClaim.safe_wording || '').replace(/[.!?]$/, '')}](`),
    conciseSourced.body
  );
  assert(
    'concise sourced claim does not use the raw evidence sentence as the anchor',
    conciseLinks[0].label !== String(migrateClaim.evidence || '').replace(/[.!?]$/, '') &&
      conciseLinks[0].label.split(/\s+/).length <= 2,
    JSON.stringify(conciseLinks)
  );
  assert(
    'sourced claim audit mapping still passes',
    conciseSourced.rendered_facts.some(
      (item) =>
        item.id === migrateClaim.id &&
        item.display_claim.includes('significant site changes') &&
        item.text === citationMarkup(migrateClaim.url)
    ) &&
      conciseSourced.claims.some(
        (item) => item.kind === 'sourced_fact' && item.allowed_claim_id === migrateClaim.id && /significant site changes/.test(item.claim)
      ) &&
      conciseProblems.length === 0,
    JSON.stringify({
      rendered: conciseSourced.rendered_facts,
      claims: conciseSourced.claims,
      problems: conciseProblems.map((item) => `${item.id}: ${item.message}`)
    })
  );

  const giantEvidenceAnchor = {
    ...conciseSourced,
    body: `${conciseSourced.body.trim()}\n\n[${String(migrateClaim.safe_wording || migrateClaim.claim).replace(/[.!?]$/, '')}](${migrateClaim.url})\n`
  };
  const giantProblems = validateGeneratedArticle(giantEvidenceAnchor, migrateCtx);
  assert(
    'no giant raw-evidence anchors',
    giantProblems.some((item) => /giant evidence anchor/i.test(item.message)),
    giantProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const adjacentSourceOnly = {
    ...conciseSourced,
    body: [
      '## Site moves',
      '',
      citationMarkup(migrateClaim.url),
      citationMarkup(migrateClaim.url),
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  };
  const adjacentProblems = validateGeneratedArticle(adjacentSourceOnly, migrateCtx);
  assert(
    'no adjacent source-only citation sentences',
    adjacentProblems.some((item) => /adjacent source-only/i.test(item.message)),
    adjacentProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const combinedPack = {
    needed: true,
    sources: [
      ...migratePack.sources.map((item) => ({ ...item, id: item.id === 'S1' ? 'S-MIGRATE' : item.id })),
      ...adsPack().sources.map((item) => ({ ...item, id: 'S-ADS' }))
    ]
  };
  const combinedClaims = buildAllowedClaims(combinedPack);
  const combinedMigrate = combinedClaims.find((item) => /significant change to a site/i.test(item.evidence || item.claim));
  const combinedAds = combinedClaims.find((item) => /ad rank to determine/i.test(item.evidence || item.claim));
  const combinedExpect = combinedClaims.find((item) => /expect temporary fluctuation/i.test(item.evidence || item.claim));
  assert(
    'combined pack exposes distinct migrate and ads claims',
    Boolean(combinedMigrate && combinedAds && combinedExpect && combinedMigrate.id !== combinedAds.id),
    JSON.stringify(combinedClaims.map((item) => item.id))
  );
  const densityBody = {
    ...conciseSourced,
    body: [
      '## Site moves',
      '',
      `${migrateParaphrase} ${citationMarkup(combinedMigrate.url)} ${approvedClaimSentence(combinedAds)} ${citationMarkup(combinedAds.url)} ${approvedClaimSentence(combinedExpect)} ${citationMarkup(combinedExpect.url)}`,
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  };
  const densityAssembled = refreshAssemblyState(densityBody, combinedClaims);
  const densityCtx = ctx(combinedPack, combinedClaims);
  const densityProblems = validateGeneratedArticle(densityAssembled, densityCtx);
  assert(
    'maximum citation density behavior',
    densityProblems.some((item) => /external source citations/i.test(item.message) && /keep one by default/i.test(item.message)),
    densityProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const densityFallback = applySafetyFallback(densityAssembled, densityProblems, {
    allowedClaims: combinedClaims
  });
  const densityRepaired = refreshAssemblyState(densityFallback.article, combinedClaims);
  const densityFinal = validateGeneratedArticle(densityRepaired, densityCtx);
  assert(
    'citation density fallback splits paragraphs without removing claims or citations',
    densityFallback.refused === false &&
      densityFallback.applied.includes('split_external_citations') &&
      (densityFallback.article.body.match(/\[Source\]\(https?:\/\/[^)]+\)/g) || []).length === 3 &&
      [combinedMigrate, combinedAds, combinedExpect].every((item) =>
        densityFallback.article.body.includes(item.url)
      ) &&
      densityFinal.length === 0,
    JSON.stringify({
      applied: densityFallback.applied,
      reason: densityFallback.reason,
      body: densityFallback.article.body,
      problems: densityFinal
    })
  );

  const twoDistinct = assembleArticle(
    {
      ...conciseSourced,
      body: [
        '## Site moves',
        '',
        `${migrateParaphrase} {{${combinedMigrate.id}}} ${approvedClaimSentence(combinedAds)} {{${combinedAds.id}}}`,
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n')
    },
    combinedClaims
  );
  const twoDistinctProblems = validateGeneratedArticle(twoDistinct, densityCtx);
  assert(
    'two distinct facts in one paragraph remain allowed',
    twoDistinctProblems.length === 0,
    twoDistinctProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const restated = {
    ...conciseSourced,
    body: [
      '## Site moves',
      '',
      `${migrateParaphrase} ${citationMarkup(migrateClaim.url)}`,
      '',
      'Google notes that significant site changes can cause temporary ranking fluctuations.',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  };
  const restatedAssembled = refreshAssemblyState(restated, migrateClaims);
  const restatedProblems = validateGeneratedArticle(restatedAssembled, migrateCtx);
  assert(
    'no immediate semantic restatement of a sourced claim',
    restatedProblems.some((item) => /immediately restated/i.test(item.message)),
    restatedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const neighbor = {
    ...conciseSourced,
    body: [
      '## Site moves',
      '',
      `${migrateParaphrase} ${citationMarkup(migrateClaim.url)}`,
      'That is why a rebuild should be planned as a migration, not a surprise.',
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n')
  };
  const neighborAssembled = refreshAssemblyState(neighbor, migrateClaims);
  const neighborProblems = validateGeneratedArticle(neighborAssembled, migrateCtx);
  assert(
    'legitimate neighboring sentence is not treated as a restatement',
    neighborProblems.length === 0 &&
      /rebuild should be planned as a migration/.test(neighborAssembled.body),
    neighborProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const sameSourceUrl = 'https://developers.google.com/search/docs/crawling-indexing/site-move-with-url-changes';
  const sameSourcePack = {
    needed: true,
    sources: [
      {
        id: 'S-MOVE',
        url: sameSourceUrl,
        title: 'Site moves with URL changes',
        excerpt: [
          'Expect temporary fluctuation in site ranking during the move.',
          'Processing a site move can take time as Google discovers and recrawls the new URLs.',
          'Keep redirects in place so users and Googlebot can find the new location.'
        ].join(' ')
      }
    ]
  };
  const sameSourceClaims = buildAllowedClaims(sameSourcePack);
  const fluctuationClaim = sameSourceClaims.find((item) => /temporary fluctuation in site ranking/i.test(item.evidence || ''));
  const processingClaim = sameSourceClaims.find((item) => /discovers and recrawls the new urls/i.test(item.evidence || ''));
  const redirectClaim = sameSourceClaims.find((item) => /keep redirects in place/i.test(item.evidence || ''));
  assert(
    'same-source pack exposes three distinct approved claims',
    Boolean(fluctuationClaim && processingClaim && redirectClaim) &&
      new Set([fluctuationClaim.id, processingClaim.id, redirectClaim.id]).size === 3 &&
      [fluctuationClaim, processingClaim, redirectClaim].every((item) => item.url === sameSourceUrl) &&
      sameSourceClaims.indexOf(fluctuationClaim) < sameSourceClaims.indexOf(processingClaim) &&
      sameSourceClaims.indexOf(processingClaim) < sameSourceClaims.indexOf(redirectClaim),
    JSON.stringify(sameSourceClaims.map((item) => ({ id: item.id, evidence: item.evidence })))
  );
  const fluctuationDisplay =
    'Google notes that a site move can cause temporary ranking fluctuation.';
  const processingDisplay =
    'Google notes that processing a site move can take time as Google discovers and recrawls the new URLs.';
  const redirectDisplay =
    'Google notes that keeping redirects in place helps users and Googlebot find the new location.';
  const sameSourceExpected = [
    { display: redirectDisplay, id: redirectClaim.id },
    { display: fluctuationDisplay, id: fluctuationClaim.id },
    { display: processingDisplay, id: processingClaim.id }
  ];
  assert(
    'same-source body order differs from the allowed-claims array',
    sameSourceExpected.map((item) => item.id).join(',') !==
      [fluctuationClaim.id, processingClaim.id, redirectClaim.id].join(','),
    sameSourceExpected.map((item) => item.id).join(',')
  );
  const sameSourceAssembled = assembleArticle(
    {
      ...baseFields(),
      title: 'What to check before you raise ad spend',
      slug: 'what-to-check-before-you-raise-ad-spend',
      meta_title: 'What to check before you raise ad spend',
      category: 'Marketing',
      excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
      meta_description:
        'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
      body: [
        '## Site moves',
        '',
        `${redirectDisplay} {{${redirectClaim.id}}}`,
        '',
        `${fluctuationDisplay} {{${fluctuationClaim.id}}}`,
        '',
        `${processingDisplay} {{${processingClaim.id}}}`,
        '',
        'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
      ].join('\n'),
      claims: [],
      cta: {
        names_brandible: true,
        fit_case: 'If it is not, Brandible can set it up.',
        walk_away_case: 'If tracking is already in place, you may not need Brandible.'
      }
    },
    sameSourceClaims
  );
  const sameSourceLinks = extractMarkdownLinks(sameSourceAssembled.body).filter((link) =>
    /^https?:\/\//i.test(link.href)
  );
  assert(
    'same-source assembled citations are short Source markers to one URL',
    sameSourceLinks.length === 3 &&
      sameSourceLinks.every(
        (link) => link.label === SOURCE_LINK_LABEL && link.href === sameSourceUrl
      ) &&
      sameSourceExpected.every((item) => sameSourceAssembled.body.includes(item.display)),
    JSON.stringify({ body: sameSourceAssembled.body, links: sameSourceLinks })
  );
  const sameSourceRefreshed = refreshAssemblyState(sameSourceAssembled, sameSourceClaims);
  const refreshedByDisplay = new Map(
    (sameSourceRefreshed.rendered_facts || []).map((item) => [String(item.display_claim || '').trim(), item])
  );
  const mappingOk = sameSourceExpected.every((item) => {
    const rendered = refreshedByDisplay.get(item.display);
    return rendered && rendered.id === item.id && rendered.text === citationMarkup(sameSourceUrl);
  });
  const ledgerOk = sameSourceExpected.every((item) =>
    (sameSourceRefreshed.claims || []).some(
      (row) =>
        row.kind === 'sourced_fact' &&
        row.allowed_claim_id === item.id &&
        String(row.claim || '').trim() === item.display
    )
  );
  assert(
    'same-source refresh maps each Brandible sentence to the correct allowed_claim_id',
    mappingOk && (sameSourceRefreshed.rendered_facts || []).length === 3,
    JSON.stringify({
      expected: sameSourceExpected,
      rendered: sameSourceRefreshed.rendered_facts,
      claims: sameSourceRefreshed.claims
    })
  );
  assert(
    'same-source sourced ledger keeps the correct claim-to-AC mapping',
    ledgerOk &&
      (sameSourceRefreshed.claims || []).filter((row) => row.kind === 'sourced_fact').length === 3,
    JSON.stringify(sameSourceRefreshed.claims)
  );
  const sameSourceProblems = validateGeneratedArticle(sameSourceRefreshed, ctx(sameSourcePack, sameSourceClaims));
  assert(
    'same-source multi-claim article passes final validation',
    sameSourceProblems.length === 0,
    sameSourceProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  assert(
    'approved external links still pass',
    conciseProblems.length === 0 &&
      conciseLinks.length === 1 &&
      conciseLinks[0].href === migrateClaim.url &&
      /^https?:\/\//i.test(conciseLinks[0].href),
    JSON.stringify(conciseLinks)
  );

  const unapprovedExternal = {
    ...conciseSourced,
    body: `${conciseSourced.body.trim()}\n\nSee [a random blog](https://example.com/not-approved).\n`
  };
  const unapprovedLinkProblems = validateGeneratedArticle(unapprovedExternal, migrateCtx);
  assert(
    'unapproved external links still fail',
    unapprovedLinkProblems.some((item) => /External link is not in the source pack/i.test(item.message)),
    unapprovedLinkProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const unapprovedFallback = applySafetyFallback(unapprovedExternal, unapprovedLinkProblems, {
    allowedClaims: migrateClaims
  });
  assert(
    'unapproved external links still unwrap',
    !unapprovedFallback.refused &&
      /See a random blog/.test(unapprovedFallback.article.body) &&
      !unapprovedFallback.article.body.includes('https://example.com/not-approved'),
    unapprovedFallback.article.body
  );

  const budgetExcerpt =
    'You have control over your Google Ads budget. You decide the average amount you want to spend each day. On the days when your ad is more popular, Google Ads will allow up to twice your average daily budget so you will not miss out on those valuable clicks. But do not worry, over the course of a month, you will not be charged more than your average daily budget times the average number of days in a month (30.4).';
  const monthlySentence =
    'But do not worry, over the course of a month, you will not be charged more than your average daily budget times the average number of days in a month (30.4).';
  const budgetParaphrase =
    'Across a full month, your total charge will not exceed your average daily budget multiplied by the average number of days in a month.';
  const budgetPackNov17 = {
    needed: true,
    sources: [
      {
        id: 'S2',
        url: 'https://support.google.com/google-ads/answer/2375454',
        title: 'About average daily budgets',
        excerpt: budgetExcerpt,
        evidence: [{ about: 'monthly charge', quote: monthlySentence }]
      }
    ]
  };
  const budgetClaimsNov17 = buildAllowedClaims(budgetPackNov17);
  const monthlyClaim = budgetClaimsNov17.find((item) => /30\.4/.test(`${item.evidence || ''} ${item.safe_wording || ''}`));
  assert('Nov 17 pack exposes the 30.4 monthly budget claim', Boolean(monthlyClaim), JSON.stringify(budgetClaimsNov17.map((item) => item.id)));
  assert(
    'literal 30.4 wording is supported by the stored excerpt',
    excerptSupportsClaim(monthlySentence, budgetExcerpt).ok === true,
    JSON.stringify(excerptSupportsClaim(monthlySentence, budgetExcerpt))
  );
  assert(
    'faithful monthly-budget paraphrase is supported when bound to that claim',
    boundExcerptSupportsClaim(budgetParaphrase, budgetExcerpt).ok === true &&
      excerptSupportsClaim(budgetParaphrase, budgetExcerpt).ok === false,
    JSON.stringify({
      bound: boundExcerptSupportsClaim(budgetParaphrase, budgetExcerpt),
      strict: excerptSupportsClaim(budgetParaphrase, budgetExcerpt)
    })
  );
  assert(
    'invented 99.9 figure is still rejected',
    excerptSupportsClaim(
      'Across a full month, your total charge will not exceed 99.9 times the average daily budget.',
      budgetExcerpt
    ).ok === false &&
      boundExcerptSupportsClaim(
        'Across a full month, your total charge will not exceed 99.9 times the average daily budget.',
        budgetExcerpt
      ).ok === false,
    JSON.stringify(
      boundExcerptSupportsClaim(
        'Across a full month, your total charge will not exceed 99.9 times the average daily budget.',
        budgetExcerpt
      )
    )
  );
  assert(
    'unrelated learning-period sentence is still rejected',
    boundExcerptSupportsClaim('Budgeting for a learning period matters a great deal here.', budgetExcerpt).ok === false
  );

  function nov17Article(sentence) {
    return assembleArticle(
      {
        ...baseFields(),
        title: 'What Google Ads really cost a small business',
        slug: 'what-google-ads-really-cost-a-small-business',
        meta_title: 'What Google Ads really cost a small business',
        category: 'Marketing',
        excerpt: 'Get the tracking and the landing page honest before you add more budget to the campaign.',
        meta_description:
          'A practical order of operations for local shops that want paid clicks to turn into calls, not just more spend.',
        body: [
          '## Monthly budget',
          '',
          OPERATIONAL_PADDING,
          '',
          OPERATIONAL_PADDING,
          '',
          'Keeping spend honest matters.',
          `${sentence} {{${monthlyClaim.id}}}`,
          'That does not mean raising the bid first.',
          '',
          'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
        ].join('\n'),
        claims: [],
        cta: {
          names_brandible: true,
          fit_case: 'If it is not, Brandible can set it up.',
          walk_away_case: 'If tracking is already in place, you may not need Brandible.'
        }
      },
      budgetClaimsNov17
    );
  }
  const paraphraseArticle = nov17Article(budgetParaphrase);
  const paraphraseProblems = validateGeneratedArticle(paraphraseArticle, ctx(budgetPackNov17, budgetClaimsNov17));
  assert(
    'Nov 17 paraphrase does not fail source entailment',
    paraphraseProblems.length === 0,
    paraphraseProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const literalArticle = nov17Article(monthlySentence.replace(/\.$/, ''));
  const literalProblems = validateGeneratedArticle(literalArticle, ctx(budgetPackNov17, budgetClaimsNov17));
  assert(
    'Nov 17 literal 30.4 sentence does not fail source entailment',
    literalProblems.length === 0,
    literalProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const inventedArticle = nov17Article(
    'Across a full month, your total charge will not exceed 99.9 times the average daily budget'
  );
  const inventedProblems = validateGeneratedArticle(inventedArticle, ctx(budgetPackNov17, budgetClaimsNov17));
  assert(
    'Nov 17 invented 99.9 still fails source entailment',
    hasCode(inventedProblems, 'V3_SOURCE_ENTAILMENT') &&
      inventedProblems.some((item) => /99\.9/.test(item.message)),
    inventedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const nov17Message =
    'sourced_fact is not supported by the stored excerpt (S2): Claim uses “30.4” but that figure is not in the stored source excerpt. Claim: “You have control over your Google Ads budget. You decide the average amount you want to spend each day. On the days when your ad is more popular, Google Ads will allow up to twice your average daily budget so you will not miss out on those valuable clicks. But do not worry, over the course of a month, you will not be charged more than your average daily budget times the average number of days in a month (30.4).”';
  assert(
    'quotedFromMessage returns the Claim text, not the inner 30.4 span',
    quotedFromMessage(nov17Message) ===
      'You have control over your Google Ads budget. You decide the average amount you want to spend each day. On the days when your ad is more popular, Google Ads will allow up to twice your average daily budget so you will not miss out on those valuable clicks. But do not worry, over the course of a month, you will not be charged more than your average daily budget times the average number of days in a month (30.4).',
    quotedFromMessage(nov17Message)
  );
  assert(
    'quotedFromMessage still returns the first quote when no Claim label is present',
    quotedFromMessage('Unsupported quantifier in body: “everyone”.') === 'everyone'
  );

  const dumpSentence = budgetParaphrase;
  const dumpClaims = budgetClaimsNov17.map((item) =>
    item.id === monthlyClaim.id
      ? { ...item, claim: budgetExcerpt, safe_wording: budgetExcerpt, evidence: budgetExcerpt }
      : item
  );
  const dumpProblem = {
    code: 'V3_SOURCE_ENTAILMENT',
    message:
      `User-facing sourced wording is not supported by approved claim ${monthlyClaim.id}: ` +
      `Stored excerpt does not support the exact claim. Claim: “${dumpSentence}”`
  };
  const dumpFallback = applySafetyFallback(paraphraseArticle, [dumpProblem], { allowedClaims: dumpClaims });
  assert(
    'V3 repair deletes an unentailed sentence instead of dumping the 30.4 excerpt',
    dumpFallback.refused === false &&
      dumpFallback.applied.includes('v3_body') &&
      !dumpFallback.applied.includes('v6_replace_token') &&
      !dumpFallback.article.body.includes(dumpSentence) &&
      !dumpFallback.article.body.includes('30.4') &&
      !/You have control over your Google Ads budget/.test(dumpFallback.article.body),
    JSON.stringify({ applied: dumpFallback.applied, body: dumpFallback.article.body, reason: dumpFallback.reason })
  );

  const mixedArticle = {
    ...tokenArticle,
    title: 'What to check before you raise ad spend, tracking'
  };
  mixedArticle.title = 'What to check before you raise ad spend \u2014 tracking';
  const mixedCompiled = compileRepairs(
    mixedArticle,
    [
      { code: 'V10_OTHER', message: 'Contains an em dash.' },
      {
        code: 'V4_MISSING_SOURCE_LINK',
        message:
          'Approved claim AC1 is missing its reader-facing source link: “Ad Rank is recalculated.” Code should insert a markdown link to https://support.google.com/google-ads/answer/1722122.'
      }
    ],
    { allowedClaims: adsAllowed }
  );
  assert(
    'compileRepairs applies the em dash repair and skips the unrepairable V4',
    mixedCompiled.refused === false &&
      mixedCompiled.repairs.some((item) => item.type === 'em_dash') &&
      mixedCompiled.skipped.length === 1 &&
      mixedCompiled.skipped[0].problem.code === 'V4_MISSING_SOURCE_LINK',
    JSON.stringify(mixedCompiled)
  );
  const mixedApplied = applySafetyFallback(mixedArticle, [
    { code: 'V10_OTHER', message: 'Contains an em dash.' },
    {
      code: 'V4_MISSING_SOURCE_LINK',
      message:
        'Approved claim AC1 is missing its reader-facing source link: “Ad Rank is recalculated.” Code should insert a markdown link to https://support.google.com/google-ads/answer/1722122.'
    }
  ]);
  assert(
    'incremental fallback keeps the em dash repair when V4 cannot be repaired',
    mixedApplied.refused === false &&
      mixedApplied.applied.includes('em_dash') &&
      !String(mixedApplied.article.title).includes('\u2014') &&
      String(mixedApplied.article.title).includes(','),
    JSON.stringify({ applied: mixedApplied.applied, title: mixedApplied.article.title, reason: mixedApplied.reason })
  );

  const queueTopics = parseQueueTopics(fs.readFileSync(path.join(EDITORIAL_DIR, 'topic-queue.md'), 'utf8'));
  const topic22 = findTopic(queueTopics, '22');
  const topic23 = findTopic(queueTopics, '23');
  const occupiedIds = occupiedTopicIdsFromCms(queueTopics);
  const cmsEligible = eligibleTopics(queueTopics, { ids: occupiedIds, reasons: new Map() });
  assert('topic 22 is not occupied by the Dec 8 Hunterdon marketing post', !occupiedIds.has('22'));
  assert('published topic 21 remains occupied', occupiedIds.has('21'));
  assert('published topic 23 remains occupied', occupiedIds.has('23'));
  assert(
    'CMS occupancy selects topic 22 as the next eligible high-priority topic',
    cmsEligible[0] && cmsEligible[0].id === '22',
    cmsEligible.slice(0, 3).map((item) => item.id).join(',')
  );
  assert(
    'fuzzy title match still recognizes topic 21 on its own post',
    titlesMatchTopic(
      findTopic(queueTopics, '21'),
      'Online Marketing in Hunterdon County: Where a Small Business Should Start',
      'online-marketing-hunterdon-county'
    )
  );
  assert('topic 22 does not require outside research', topicNeedsResearch(topic22) === false);
  assert('topic 23 requires outside research', topicNeedsResearch(topic23) === true);
  assert('topic 23 product scope is paid_ads', topicProductScope(topic23) === 'paid_ads');
  assert(
    'topic 23 allows Google Ads, Search, and Meta sources',
    JSON.stringify(topicAllowedProducts(topic23)) === JSON.stringify(['google_ads', 'google_search', 'meta'])
  );
  assert(
    'Meta source fits the paid advertising topic',
    sourceFitsTopic(
      { url: 'https://www.facebook.com/business/help/430291176997542', product: 'meta' },
      topic23
    )
  );
  assert(
    'GBP source does not fit the paid advertising topic',
    !sourceFitsTopic(
      { url: 'https://support.google.com/business/answer/7091', product: 'google_business_profile' },
      topic23
    )
  );
  assert('paid_ads is compatible with a Meta source', productsCompatible('paid_ads', 'meta'));
  assert('google_ads is not compatible with a Meta source', !productsCompatible('google_ads', 'meta'));

  const metaUrl = 'https://www.facebook.com/business/help/430291176997542';
  const paidAdsPack = {
    needed: true,
    sources: [
      ...adsPack().sources,
      {
        id: 'S2',
        url: metaUrl,
        title: 'About the delivery system: ad auctions',
        product: 'meta',
        excerpt: 'Meta ads compete in an auction. The auction helps determine which ads people see.'
      }
    ]
  };
  const facebookArticle = {
    ...baseFields(),
    title: topic23.title,
    slug: 'online-advertising-hunterdon-county',
    meta_title: 'When paying for clicks makes sense',
    category: 'Marketing',
    body: [
      '## Paid social',
      '',
      `Facebook ads can put a local offer in front of people who already know the business. [Source](${metaUrl})`,
      '',
      'If tracking is already in place, you may not need Brandible. If it is not, Brandible can set it up.'
    ].join('\n'),
    claims: [],
    cta: {
      names_brandible: true,
      fit_case: 'If it is not, Brandible can set it up.',
      walk_away_case: 'If tracking is already in place, you may not need Brandible.'
    }
  };
  const facebookProblems = validateGeneratedArticle(facebookArticle, {
    ...ctx(paidAdsPack, []),
    topic: topic23
  });
  assert(
    'topic 23 can cite a Meta source for a Facebook ads sentence',
    !facebookProblems.some((item) => /Citation product mismatch/i.test(item.message || item)),
    facebookProblems.map((item) => `${item.id || item.code}: ${item.message || item}`).join(' | ')
  );

  const crossedArticle = {
    ...tokenArticle,
    body: `${tokenArticle.body.trim()}\n\n${OPERATIONAL_PADDING}\n\nGoogle Ads shows ads through an auction. [Source](${metaUrl})\n`
  };
  const crossedProblems = validateGeneratedArticle(crossedArticle, {
    ...ctx(paidAdsPack, adsAllowed),
    topic: topic23
  });
  const mismatchProblems = crossedProblems.filter((item) => /Citation product mismatch/i.test(item.message || ''));
  assert(
    'topic 23 still rejects a Meta citation on a Google Ads sentence',
    mismatchProblems.length >= 1,
    crossedProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const mismatchCompiled = compileRepairs(crossedArticle, mismatchProblems, { allowedClaims: adsAllowed });
  assert(
    'citation product mismatch compiles to a body deletion',
    mismatchCompiled.refused === false && mismatchCompiled.repairs.some((item) => item.type === 'v3_body'),
    JSON.stringify(mismatchCompiled)
  );
  const mismatchApplied = runDeterministicRepairsToFixedPoint({
    article: crossedArticle,
    ctx: {
      ...ctx(paidAdsPack, adsAllowed),
      topic: topic23
    },
    allowedClaims: adsAllowed,
    catalog
  });
  assert(
    'citation product mismatch repair removes the crossed Meta citation',
    mismatchApplied.refused === false &&
      !String(mismatchApplied.article.body).includes(metaUrl) &&
      !/Google Ads shows ads through an auction/.test(mismatchApplied.article.body),
    JSON.stringify({
      applied: mismatchApplied.applied,
      body: mismatchApplied.article.body,
      reason: mismatchApplied.reason,
      problems: mismatchApplied.problems
    })
  );

  const longMetaTitle = 'Online Advertising in Hunterdon County: When Paying for Clicks Makes Sense';
  const longMetaArticle = { ...tokenArticle, meta_title: longMetaTitle };
  const longMetaProblems = validateGeneratedArticle(longMetaArticle, ctx(adsPack(), adsAllowed)).filter((item) =>
    /meta_title should be about 20.+70 characters/i.test(item.message)
  );
  assert(
    'validator still flags a meta_title longer than 70 characters',
    longMetaTitle.length > 70 && longMetaProblems.length === 1,
    JSON.stringify({ length: longMetaTitle.length, problems: longMetaProblems })
  );
  const clippedMeta = applySafetyFallback(longMetaArticle, longMetaProblems);
  assert(
    'meta_title length repair shortens the field into the 20–70 range',
    clippedMeta.refused === false &&
      clippedMeta.applied.includes('clip_meta_title') &&
      String(clippedMeta.article.meta_title).length >= 20 &&
      String(clippedMeta.article.meta_title).length <= 70,
    JSON.stringify({
      applied: clippedMeta.applied,
      meta_title: clippedMeta.article.meta_title,
      length: String(clippedMeta.article.meta_title || '').length,
      reason: clippedMeta.reason
    })
  );
  const clippedMetaProblems = validateGeneratedArticle(clippedMeta.article, ctx(adsPack(), adsAllowed));
  assert(
    'clipped meta_title passes the original length check',
    !clippedMetaProblems.some((item) => /meta_title should be about/i.test(item.message)),
    clippedMetaProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const laterBrandiblePrice = {
    ...unlabeled,
    body: unlabeled.body.replace(
      'Website projects typically start at $2,000 for a custom build.',
      'Website projects typically start at $2,000 for a custom build, separate from Brandible management.'
    )
  };
  const laterBrandibleProblems = validateGeneratedArticle(laterBrandiblePrice, ctx({ needed: false, sources: [] }, []));
  const laterV5 = laterBrandibleProblems.filter((item) => item.code === 'V5_UNLABELED_FIRST_PARTY');
  assert(
    'V5 still flags an approved price when Brandible appears only after the figure',
    laterV5.length >= 1,
    laterBrandibleProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );
  const labeledLater = applySafetyFallback(laterBrandiblePrice, laterV5);
  assert(
    'V5 repair labels the price even when the sentence already mentions Brandible later',
    labeledLater.refused === false &&
      labeledLater.applied.includes('v5_attribute') &&
      /Brandible's \$2,000/.test(labeledLater.article.body),
    JSON.stringify({ applied: labeledLater.applied, body: labeledLater.article.body, reason: labeledLater.reason })
  );
  const labeledLaterProblems = validateGeneratedArticle(labeledLater.article, ctx({ needed: false, sources: [] }, []));
  assert(
    'labeled later-Brandible price passes V5',
    !hasCode(labeledLaterProblems, 'V5_UNLABELED_FIRST_PARTY'),
    labeledLaterProblems.map((item) => `${item.id}: ${item.message}`).join(' | ')
  );

  const sourceOnlyArticle = {
    ...tokenArticle,
    body: `${tokenArticle.body.trim()}\n\n[Source](${adsClaim.url})\n`
  };
  const sourceOnlyProblem = {
    code: 'V7_CLAIM_LEDGER',
    message:
      'Approved claim AC1 is a source-only citation missing Brandible claim wording: “Source” Write a concise Brandible sentence the evidence supports, then the {{AC1}} token.'
  };
  const sourceOnlyCompiled = compileRepairs(sourceOnlyArticle, [sourceOnlyProblem], { allowedClaims: adsAllowed });
  assert(
    'source-only Source citation compiles to a deletion',
    sourceOnlyCompiled.refused === false && sourceOnlyCompiled.repairs.some((item) => item.type === 'v7_body'),
    JSON.stringify(sourceOnlyCompiled)
  );

  const emDashV10 = stampProblems([{ code: 'V10_OTHER', message: 'Contains an em dash.' }]);
  const badEmDashAction = assertRevisionResolutions(emDashV10, {
    resolutions: [{ failure_id: emDashV10[0].id, action: 'normalized_em_dash', resulting_sentence: 'rewritten' }]
  });
  assert(
    'revision audit still rejects a disallowed V10 em dash action',
    badEmDashAction.length >= 1,
    badEmDashAction.join(' | ')
  );

  if (failed) {
    console.error(`\n${failed} fixture(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll contract fixtures passed.');
}

run().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
