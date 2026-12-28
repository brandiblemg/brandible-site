'use strict';

const { toPlainDisplayText, findAllowedClaim } = require('./allowed-claims');
const { segmentMarkdownSentences, isMarkdownHeading } = require('./segments');
const { assembleCta, assembleArticle, refreshAssemblyState } = require('./assemble');
const { validateGeneratedArticle } = require('./validate');
const { stripMarkdownLinks, extractMarkdownLinks } = require('./markdown-links');

const MAX_DELETED_SEGMENTS = 6;
const MAX_DELETED_CHAR_RATIO = 0.2;
const MAX_DETERMINISTIC_ROUNDS = 8;
const MAX_EXCERPT_LENGTH = 240;
const EM_DASH = '\u2014';
const CLAIM_TOKEN_RE = /\{\{\s*AC\d+\s*\}\}/;
const APPLY_ORDER = [
  'v6_replace_token',
  'split_external_citations',
  'v5_attribute',
  'v1_body',
  'v3_body',
  'v7_body',
  'v8_body',
  'v9_body',
  'v9_excerpt',
  'v7_meta_description',
  'clip_excerpt',
  'clip_meta_title',
  'clip_meta_description',
  'deleted_segment',
  'drop_sourced_claim',
  'v2_cta',
  'unwrap_link',
  'duplicate_internal_link',
  'limit_internal_destinations',
  'em_dash'
];

function normalizeSnippet(text) {
  return toPlainDisplayText(stripMarkdownLinks(text))
    .toLowerCase()
    .replace(/['’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
const CLAIM_MATCH_STOP_WORDS = new Set([
  'about', 'after', 'again', 'also', 'and', 'because', 'before', 'being', 'between', 'but', 'could', 'does',
  'from', 'google', 'have', 'into', 'just', 'more', 'other', 'should', 'than', 'that', 'their',
  'there', 'these', 'they', 'this', 'those', 'through', 'using', 'what', 'when', 'where', 'which',
  'while', 'with', 'would', 'you', 'your'
]);

function claimMatchTerms(text) {
  const terms = normalizeSnippet(text)
    .replace(/[^a-z0-9%]+/g, ' ')
    .split(/\s+/)
    .map((word) => word.replace(/(?:ies|es|s)$/i, (suffix) => (suffix.toLowerCase() === 'ies' ? 'y' : '')))
    .filter((word) => word.length >= 3 && !CLAIM_MATCH_STOP_WORDS.has(word));
  return [...new Set(terms)];
}

function numbersInText(text) {
  return normalizeSnippet(text).match(/\b\d+(?:[.,]\d+)?%?\b/g) || [];
}

function uniquelyMatchingAllowedClaim(sentence, allowedClaims) {
  const sentenceTerms = claimMatchTerms(sentence);
  if (sentenceTerms.length < 3) return null;
  const sentenceNumbers = numbersInText(sentence);
  const candidates = [];

  for (const claim of allowedClaims || []) {
    const evidence = `${claim.evidence || ''} ${claim.safe_wording || claim.claim || ''}`;
    const evidenceTerms = claimMatchTerms(evidence);
    if (!evidenceTerms.length) continue;
    const evidenceSet = new Set(evidenceTerms);
    const hits = sentenceTerms.filter((term) => evidenceSet.has(term));
    const coverage = hits.length / Math.min(sentenceTerms.length, evidenceTerms.length);
    const evidenceNumbers = new Set(numbersInText(evidence));
    if (sentenceNumbers.some((number) => !evidenceNumbers.has(number))) continue;
    if (hits.length < 2 || coverage < 0.25) continue;
    candidates.push({ claim, hits: hits.length, coverage });
  }

  candidates.sort((a, b) => b.hits - a.hits || b.coverage - a.coverage);
  const best = candidates[0];
  if (!best) return null;
  const next = candidates[1];
  if (next && best.hits === next.hits && best.coverage - next.coverage < 0.12) return null;
  return best.claim;
}

function quotedFromMessage(message) {
  const text = String(message || '');
  const labeled = text.match(/Claim:\s*(?:“([^”]*)”|"([^"]*)")/);
  if (labeled) {
    const claim = (labeled[1] || labeled[2] || '').trim();
    if (claim) return claim;
  }
  const match = text.match(/“([^”]*)”|"([^"]*)"/);
  if (!match) return null;
  const quote = (match[1] || match[2] || '').trim();
  return quote || null;
}

function extractAcId(message) {
  const explicit = String(message || '').match(/\{\{\s*(AC\d+)\s*\}\}/);
  if (explicit) return explicit[1];
  const bare = String(message || '').match(/\b(AC\d+)\b/);
  return bare ? bare[1] : null;
}

function extractInternalHref(message) {
  const labeled = String(message || '').match(
    /(?:Internal link repeated|Internal link is not in the approved catalog):\s+(\/\S+)/i
  );
  if (!labeled) return null;
  const href = labeled[1];
  if (!href.startsWith('/') || /^https?:/i.test(href)) return null;
  return href;
}

function extractExternalHref(message) {
  const match = String(message || '').match(/(https?:\/\/[^\s)]+)/i);
  return match ? match[1].replace(/[.,;]+$/, '') : null;
}

function extractPriceToken(message) {
  const price = String(message || '').match(/Price\s+(\$\s*[\d,]+(?:\.\d+)?)/i);
  if (price) return price[1];
  const percent = String(message || '').match(/Percentage\s+“([^”]+)”|Percentage\s+"([^"]+)"/i);
  if (percent) return percent[1] || percent[2];
  if (/in a week or two/i.test(message)) return 'in a week or two';
  return quotedFromMessage(message);
}

function findSentenceInBody(body, test) {
  for (const sentence of segmentMarkdownSentences(body)) {
    if (isMarkdownHeading(sentence)) continue;
    if (test(sentence)) return sentence;
  }
  return null;
}

function isHostPeriod(text, index) {
  const prev = text[index - 1] || '';
  const next = text[index + 1] || '';
  return /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next);
}

function isSentenceBoundary(text, index) {
  const ch = text[index];
  if (ch !== '.' && ch !== '!' && ch !== '?') return false;
  if (ch === '.' && isHostPeriod(text, index)) return false;
  return true;
}

function innerQuantifierClause(segment, hit) {
  const text = String(segment || '');
  const token = String(hit || '').trim();
  if (!token) return null;
  const match = text.match(new RegExp(`\\b${escapeRegExp(token)}\\b`, 'i'));
  if (!match) return null;
  const start = match.index;
  let end = start + match[0].length;
  while (end < text.length && text[end] !== '\n' && !isSentenceBoundary(text, end)) end += 1;
  if (end < text.length && isSentenceBoundary(text, end)) end += 1;
  const clause = text.slice(start, end).trim();
  return clause || null;
}

function findShortestSegmentContaining(body, quoted) {
  const target = normalizeSnippet(quoted);
  if (!target) return null;
  let best = null;
  for (const segment of segmentMarkdownSentences(body)) {
    if (isMarkdownHeading(segment)) continue;
    const normalized = normalizeSnippet(segment);
    if (!normalized.includes(target)) continue;
    if (!best || segment.length < best.length) best = segment;
  }
  return best;
}

function findRepairSpan(body, quoted) {
  const raw = String(body || '');
  const quote = String(quoted || '');
  if (!quote) return null;
  if (raw.includes(quote)) return quote;
  return findShortestSegmentContaining(raw, quote);
}

function approvedWording(allowed) {
  return String((allowed && (allowed.safe_wording || allowed.claim)) || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function wordingIsEvidenceDump(wording) {
  const text = String(wording || '').replace(/\s+/g, ' ').trim();
  if (!text) return false;
  const parts = text.split(/(?<=[.!?])\s+/).filter((item) => item.trim().length >= 24);
  return parts.length >= 2 || text.length >= 240;
}

function bodyHasText(article, text) {
  if (!text) return false;
  return String((article && article.body) || '').includes(text);
}

function cleanupEmptyHeadings(body) {
  const chunks = String(body || '').split(/^(?=#{1,6}\s)/m);
  const kept = [];
  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const lines = trimmed.split('\n');
    if (/^#{1,6}\s+/.test(lines[0])) {
      const rest = lines.slice(1).join('\n').trim();
      if (!rest) continue;
    }
    kept.push(trimmed);
  }
  const next = kept.join('\n\n').trim();
  return next ? `${next}\n` : '\n';
}

function deleteSentenceFromBody(body, sentence) {
  const original = String(body || '');
  if (!sentence) return original;
  let next = original;
  if (next.includes(sentence)) {
    next = next.replace(sentence, '');
  } else {
    const target = normalizeSnippet(sentence);
    const found = findSentenceInBody(next, (item) => normalizeSnippet(item) === target || normalizeSnippet(item).includes(target));
    if (!found) return original;
    next = next.replace(found, '');
  }
  next = next.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return cleanupEmptyHeadings(next);
}

function replaceEmDashes(value) {
  return String(value || '')
    .replace(/[ \t]*\u2014[ \t]*/g, ', ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+,/g, ',');
}

function clipFrontmatterText(value, maxLength) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;

  const slice = clean.slice(0, maxLength);
  const sentenceEnd = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('? '),
    slice.lastIndexOf('! ')
  );
  if (sentenceEnd >= 40) return slice.slice(0, sentenceEnd + 1).trim();

  const hardLimit = clean.slice(0, maxLength - 1);
  const wordEnd = hardLimit.lastIndexOf(' ');
  const clipped = (wordEnd >= 40 ? hardLimit.slice(0, wordEnd) : hardLimit)
    .replace(/[,:;\u2013\u2014-]+$/, '')
    .trim();
  return /[.!?]$/.test(clipped) ? clipped : `${clipped}.`;
}

function sentenceCaseTitle(value) {
  const title = String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '');
  if (/^[A-Z][a-z]/.test(title)) return `${title[0].toLowerCase()}${title.slice(1)}`;
  return title;
}

function clipMetaTitle(value) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= 70) return clean;
  const hardLimit = clean.slice(0, 70);
  const wordEnd = hardLimit.lastIndexOf(' ');
  return (wordEnd >= 20 ? hardLimit.slice(0, wordEnd) : hardLimit)
    .replace(/[,:;\u2013\u2014-]+$/, '')
    .trim();
}

function safeExcerptFromTitle(article) {
  const title = sentenceCaseTitle(article && article.title);
  const text = title
    ? `A practical look at ${title}. See what to review before making a decision.`
    : 'A practical look at the topic, what matters, and what to review before making a decision.';
  return clipFrontmatterText(text, MAX_EXCERPT_LENGTH);
}

function safeMetaDescription() {
  return 'A practical guide to costs, setup, and the questions to answer before making a decision for your business.';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unwrapHref(body, targetHref) {
  if (!targetHref) return String(body || '');
  const re = new RegExp(`\\[([^\\[\\]\\r\\n]+)\\]\\(${escapeRegExp(targetHref)}\\)`, 'g');
  return String(body || '').replace(re, '$1');
}

function dedupeInternalLink(body, targetHref) {
  let seen = 0;
  return String(body || '').replace(/\[([^\[\]\r\n]+)\]\((\/[^()\r\n]+)\)/g, (full, label, href) => {
    if (href.trim() !== targetHref) return full;
    seen += 1;
    if (seen === 1) return full;
    return label;
  });
}

function limitInternalDestinations(body, maxUnique) {
  const seen = [];
  return String(body || '').replace(/\[([^\[\]\r\n]+)\]\((\/[^()\r\n]+)\)/g, (full, label, href) => {
    const trimmed = href.trim();
    if (seen.indexOf(trimmed) === -1) {
      if (seen.length >= maxUnique) return label;
      seen.push(trimmed);
    }
    return full;
  });
}

function splitDenseCitationParagraphs(body) {
  return String(body || '')
    .split(/(\n\s*\n)/)
    .map((part) => {
      const externalCitations = extractMarkdownLinks(part).filter((link) =>
        /^https?:\/\//i.test(link.href)
      );
      if (externalCitations.length <= 2) return part;
      return part.replace(
        /(\[[^\[\]\r\n]+\]\(https?:\/\/[^()\r\n]+\))\s+(?=\S)/g,
        '$1\n\n'
      );
    })
    .join('');
}

function structurallyComplete(article) {
  const title = String((article && article.title) || '').trim();
  const excerpt = String((article && article.excerpt) || '').trim();
  const meta = String((article && article.meta_description) || '').trim();
  const body = String((article && article.body) || '').trim();
  return Boolean(title && excerpt && meta && body && body.replace(/\s+/g, ' ').length >= 40);
}

function auditFor(repair) {
  const actionByType = {
    em_dash: 'normalized_em_dash',
    duplicate_internal_link: 'unwrapped_duplicate_internal_link',
    unwrap_link: 'unwrapped_link',
    limit_internal_destinations: 'unwrapped_extra_internal_destinations',
    split_external_citations: 'split_dense_citation_paragraph',
    v2_cta: 'assembled_cta',
    v5_attribute: 'attributed_first_party',
    v6_replace_token: 'replaced_with_token',
    drop_sourced_claim: 'dropped_sourced_claim',
    v1_body: 'deleted_segment',
    v3_body: 'deleted_segment',
    v7_body: 'deleted_segment',
    v8_body: 'deleted_segment',
    v9_body: 'deleted_segment',
    v9_excerpt: 'rewritten_excerpt',
    v7_meta_description: 'rewritten_meta_description',
    clip_excerpt: 'shortened_excerpt',
    clip_meta_title: 'shortened_meta_title',
    clip_meta_description: 'rewritten_meta_description',
    deleted_segment: 'deleted_segment'
  };
  return {
    code: repair.code,
    action: repair.action || actionByType[repair.type] || repair.type,
    reason: repair.reason
  };
}

function refuse(reason) {
  return { type: 'refuse', reason };
}

function deletionRepair(type, problem, sentence, reason) {
  return {
    type,
    code: problem.code,
    action: 'deleted_segment',
    reason,
    sentence
  };
}

function repairForProblem(article, problem, options) {
  const code = problem && problem.code;
  const message = String((problem && problem.message) || '');
  const body = String((article && article.body) || '');
  const allowedClaims = (options && options.allowedClaims) || [];

  if (code === 'V4_MISSING_SOURCE_LINK') {
    return refuse('V4_MISSING_SOURCE_LINK is code-owned and cannot be papered over');
  }

  if (code === 'V10_OTHER' && /contains an em dash/i.test(message)) {
    return { type: 'em_dash', code, action: 'normalized_em_dash', reason: 'em dash' };
  }
  if (code === 'V10_OTHER' && /excerpt should be about 40.+240 characters/i.test(message)) {
    const excerpt = String((article && article.excerpt) || '').trim();
    if (excerpt.length <= MAX_EXCERPT_LENGTH) {
      return refuse(`Short excerpts cannot be expanded deterministically: ${message}`);
    }
    return {
      type: 'clip_excerpt',
      code,
      action: 'shortened_excerpt',
      reason: `excerpt exceeded ${MAX_EXCERPT_LENGTH} characters`,
      field: 'excerpt'
    };
  }
  if (code === 'V10_OTHER' && /meta_title should be about 20.+70 characters/i.test(message)) {
    const metaTitle = String((article && article.meta_title) || '').trim();
    if (metaTitle.length < 20) {
      return refuse(`Short meta_title cannot be expanded deterministically: ${message}`);
    }
    return {
      type: 'clip_meta_title',
      code,
      action: 'shortened_meta_title',
      reason: 'meta_title exceeded 70 characters',
      field: 'meta_title'
    };
  }
  if (code === 'V10_OTHER' && /meta_description should be about 80.+170 characters/i.test(message)) {
    return {
      type: 'clip_meta_description',
      code,
      action: 'rewritten_meta_description',
      reason: 'meta_description length is outside 80–170 characters',
      field: 'meta_description'
    };
  }
  if (code === 'V10_OTHER' && /Paragraph has \d+ external source citations/i.test(message)) {
    return {
      type: 'split_external_citations',
      code,
      action: 'split_dense_citation_paragraph',
      reason: 'more than 2 approved source citations in one paragraph'
    };
  }
  if (code === 'V10_OTHER' && /Internal link repeated:/i.test(message)) {
    const href = extractInternalHref(message);
    if (!href) return refuse(message);
    return {
      type: 'duplicate_internal_link',
      code,
      action: 'unwrapped_duplicate_internal_link',
      reason: `duplicate internal link ${href}`,
      href
    };
  }
  if (code === 'V10_OTHER' && /Internal link is not in the approved catalog:/i.test(message)) {
    const href = extractInternalHref(message);
    if (!href) return refuse(message);
    return {
      type: 'unwrap_link',
      code,
      action: 'unwrapped_link',
      reason: `internal link not approved ${href}`,
      href
    };
  }
  if (code === 'V10_OTHER' && /Too many internal destinations/i.test(message)) {
    return {
      type: 'limit_internal_destinations',
      code,
      action: 'unwrapped_extra_internal_destinations',
      reason: 'more than 3 internal destinations'
    };
  }
  if (code === 'V10_OTHER' && /External link is not in the source pack:/i.test(message)) {
    const href = extractExternalHref(message);
    if (!href || !/^https?:\/\//i.test(href)) return refuse(message);
    return {
      type: 'unwrap_link',
      code,
      action: 'unwrapped_link',
      reason: `external link not in source pack ${href}`,
      href
    };
  }
  if (code === 'V10_OTHER') {
    return refuse(`Unrecognized V10 failure: ${message}`);
  }

  if (code === 'V9_QUANTIFIER') {
    if (/unsupported quantifier in excerpt/i.test(message)) {
      return {
        type: 'v9_excerpt',
        code,
        action: 'rewritten_excerpt',
        reason: 'unsupported quantifier in excerpt',
        field: 'excerpt'
      };
    }
    if (!/unsupported quantifier in body/i.test(message)) {
      return refuse(`V9 in title/meta/excerpt cannot be repaired: ${message}`);
    }
    const hit = quotedFromMessage(message);
    const sentence = findSentenceInBody(body, (item) => {
      if (hit && new RegExp(`\\b${escapeRegExp(hit)}\\b`, 'i').test(item)) return true;
      return /\b(?:most|the majority of)\s+(?:(?:local|small|service)\s+)*(?:business\s+)?(?:people|businesses|owners|customers|callers|visitors|companies)\b|\bevery(?:one|body)\b/i.test(
        item
      );
    });
    if (!sentence) return refuse(message);
    const clause = innerQuantifierClause(sentence, hit);
    return deletionRepair('v9_body', problem, clause || sentence, 'unsupported quantifier');
  }

  if (code === 'V1_UNAPPROVED_FIRST_PARTY_NUMBER') {
    const token = extractPriceToken(message);
    const sentence = token ? findShortestSegmentContaining(body, token) : null;
    if (!sentence) return refuse(`V1 is not in the body and cannot be repaired: ${message}`);
    return deletionRepair('v1_body', problem, sentence, 'unauthorized first-party figure');
  }

  if (code === 'V2_CTA_SELF_QUALIFY') {
    const cta = article.cta && typeof article.cta === 'object' ? article.cta : {};
    if (!String(cta.fit_case || '').trim() || !String(cta.walk_away_case || '').trim()) {
      return refuse('V2_CTA_SELF_QUALIFY: structured fit_case or walk_away_case is missing');
    }
    return { type: 'v2_cta', code, action: 'assembled_cta', reason: 'deterministic CTA assembly' };
  }

  if (code === 'V5_UNLABELED_FIRST_PARTY') {
    const price = extractPriceToken(message);
    const sentence = price ? findShortestSegmentContaining(body, price) : null;
    if (!sentence || !price) return refuse(`V5 is not in the body and cannot be repaired: ${message}`);
    return {
      type: 'v5_attribute',
      code,
      action: 'attributed_first_party',
      reason: 'label approved first-party figure as Brandible',
      sentence,
      price
    };
  }

  if (code === 'V6_ABSOLUTE_WORDING') {
    const quoted = quotedFromMessage(message);
    const sentence = quoted ? findShortestSegmentContaining(body, quoted) : null;
    const tokenId = extractAcId(message);
    if (tokenId && findAllowedClaim(allowedClaims, tokenId) && sentence) {
      return {
        type: 'v6_replace_token',
        code,
        action: 'replaced_with_token',
        reason: `replace upgraded wording with ${tokenId}`,
        sentence,
        tokenId
      };
    }
    if (sentence) {
      return deletionRepair('deleted_segment', problem, sentence, 'absolute wording without a proven AC mapping');
    }
    return refuse(message);
  }

  if (code === 'V3_SOURCE_ENTAILMENT' && /Citation product mismatch/i.test(message)) {
    const href = extractExternalHref(message);
    const units = segmentMarkdownSentences(body);
    let sentence = href
      ? findSentenceInBody(body, (item) => String(item).includes(href))
      : quotedFromMessage(message)
        ? findRepairSpan(body, quotedFromMessage(message))
        : null;
    if (href && sentence && /^\s*\[[^\]]+\]\(https?:\/\/[^)]+\)\s*$/.test(sentence)) {
      const index = units.findIndex((item) => String(item).includes(href));
      if (index > 0 && !isMarkdownHeading(units[index - 1])) {
        sentence = `${units[index - 1]} ${sentence}`.trim();
        if (!body.includes(sentence)) sentence = units[index - 1];
      }
    }
    if (!sentence) return refuse(message);
    return deletionRepair('v3_body', problem, sentence, 'citation product mismatch');
  }

  if (code === 'V3_SOURCE_ENTAILMENT') {
    const quoted = quotedFromMessage(message);
    const tokenId = extractAcId(message);
    const sentence = quoted ? findRepairSpan(body, quoted) : null;
    const allowed = tokenId ? findAllowedClaim(allowedClaims, tokenId) : null;
    if (allowed && sentence) {
      if (wordingIsEvidenceDump(approvedWording(allowed))) {
        return deletionRepair('v3_body', problem, sentence, 'unsupported source entailment');
      }
      return {
        type: 'v6_replace_token',
        code,
        action: 'replaced_with_token',
        reason: `replace unsupported fact with ${tokenId}`,
        sentence,
        tokenId
      };
    }
    if (sentence) {
      return deletionRepair('v3_body', problem, sentence, /comparative|performance claim/i.test(message)
        ? 'unsupported comparative'
        : 'unsupported source entailment');
    }
    if (/factual categories guidance/i.test(message)) {
      const hit = findSentenceInBody(body, (item) => /primary category|business categor/i.test(item));
      if (hit) return deletionRepair('v3_body', problem, hit, 'unsupported category guidance');
    }
    if (quoted && Array.isArray(article.claims) && article.claims.some((item) => item.kind === 'sourced_fact' && normalizeSnippet(item.claim) === normalizeSnippet(quoted))) {
      return {
        type: 'drop_sourced_claim',
        code,
        action: 'dropped_sourced_claim',
        reason: 'unsupported sourced_fact in claims[]',
        quote: quoted
      };
    }
    return refuse(message);
  }

  if (code === 'V7_CLAIM_LEDGER' && /factual platform assertion is not an approved claim token/i.test(message)) {
    const quoted = quotedFromMessage(message);
    const sentence = quoted ? findShortestSegmentContaining(body, quoted) : null;
    if (!sentence) return refuse(message);
    const matched = uniquelyMatchingAllowedClaim(sentence, allowedClaims);
    if (matched) {
      return {
        type: 'v6_replace_token',
        code,
        action: 'replaced_with_token',
        reason: `replace untagged platform fact with uniquely matching ${matched.id}`,
        sentence,
        tokenId: matched.id
      };
    }
    return deletionRepair('v7_body', problem, sentence, 'raw platform assertion');
  }
  if (code === 'V7_CLAIM_LEDGER' && /Factual claim in meta_description is not allowed outside a body claim token/i.test(message)) {
    return {
      type: 'v7_meta_description',
      code,
      action: 'rewritten_meta_description',
      reason: 'external platform fact is not allowed in meta_description',
      field: 'meta_description'
    };
  }
  if (
    code === 'V7_CLAIM_LEDGER' &&
    /source-only citation|adjacent source-only|immediately restated|giant evidence anchor/i.test(message)
  ) {
    const quoted = quotedFromMessage(message);
    let sentence = quoted ? findShortestSegmentContaining(body, quoted) : null;
    if (quoted && /^source$/i.test(quoted)) {
      sentence =
        findSentenceInBody(body, (item) => /^\s*\[Source\]\(https?:\/\/[^)]+\)\s*$/i.test(item)) || sentence;
    }
    if (!sentence) return refuse(message);
    return deletionRepair('v7_body', problem, sentence, 'citation quality');
  }
  if (code === 'V7_CLAIM_LEDGER') {
    return refuse(`Unrecognized V7 failure: ${message}`);
  }

  if (code === 'V8_OUT_OF_SCOPE') {
    const quoted = quotedFromMessage(message);
    let sentence = quoted ? findShortestSegmentContaining(body, quoted) : null;
    if (!sentence && /Local Services Ads/i.test(message)) {
      sentence = findSentenceInBody(body, (item) => /local services ads|\bLSA\b/i.test(item));
    }
    if (!sentence && /Google Business Profile category/i.test(message)) {
      sentence = findSentenceInBody(body, (item) => /categor/i.test(item));
    }
    if (!sentence) return refuse(message);
    return deletionRepair('v8_body', problem, sentence, 'out-of-scope guidance');
  }

  return refuse(`Unrecognized problem ${code}: ${message}`);
}

function compileRepairs(article, problems, options) {
  const repairs = [];
  const skipped = [];
  const seen = new Set();
  function remember(key) {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }
  for (const problem of problems || []) {
    const repair = repairForProblem(article, problem, options);
    if (!repair || repair.type === 'refuse') {
      skipped.push({
        problem,
        reason: (repair && repair.reason) || String((problem && problem.message) || 'unrepairable')
      });
      continue;
    }
    const key = `${repair.type}:${repair.field || repair.href || repair.tokenId || repair.sentence || repair.quote || repair.reason}`;
    if (!remember(key)) continue;
    repairs.push(repair);
  }
  if (!repairs.length && skipped.length) {
    return { repairs, skipped, refused: true, reason: skipped[0].reason };
  }
  return {
    repairs,
    skipped,
    refused: false,
    reason: skipped.length ? skipped[0].reason : null
  };
}

function collectSafetyRepairs(article, problems, options) {
  const compiled = compileRepairs(article, problems, options);
  if (compiled.refused) return [];
  return compiled.repairs;
}

function applyEmDashRepair(article) {
  const cta = article.cta && typeof article.cta === 'object' ? { ...article.cta } : article.cta;
  if (cta) {
    if (cta.fit_case) cta.fit_case = replaceEmDashes(cta.fit_case);
    if (cta.walk_away_case) cta.walk_away_case = replaceEmDashes(cta.walk_away_case);
  }
  return {
    ...article,
    title: replaceEmDashes(article.title),
    meta_title: replaceEmDashes(article.meta_title),
    meta_description: replaceEmDashes(article.meta_description),
    excerpt: replaceEmDashes(article.excerpt),
    body: replaceEmDashes(article.body),
    cta
  };
}

function sortRepairs(repairs) {
  return [...repairs].sort((a, b) => APPLY_ORDER.indexOf(a.type) - APPLY_ORDER.indexOf(b.type));
}

function applySafetyFallback(article, problems, options) {
  const allowedClaims = (options && options.allowedClaims) || [];
  const compiled = compileRepairs(article, problems, options);
  if (compiled.refused) {
    return {
      article,
      applied: [],
      repairs: [],
      refused: true,
      reason: compiled.reason,
      needsAssemble: false,
      deletedSegments: (options && options.priorDeletedSegments) || 0,
      deletedChars: (options && options.priorDeletedChars) || 0
    };
  }
  if (!compiled.repairs.length) {
    return {
      article,
      applied: [],
      repairs: [],
      refused: false,
      needsAssemble: false,
      deletedSegments: (options && options.priorDeletedSegments) || 0,
      deletedChars: (options && options.priorDeletedChars) || 0
    };
  }

  const originalBodyChars =
    options && Number.isFinite(options.originalBodyChars)
      ? options.originalBodyChars
      : String((article && article.body) || '').length;
  const priorDeletedSegments = (options && options.priorDeletedSegments) || 0;
  const priorDeletedChars = (options && options.priorDeletedChars) || 0;
  let next = { ...article };
  const applied = [];
  const audit = [];
  let deletedSegments = 0;
  let deletedChars = 0;
  let needsAssemble = CLAIM_TOKEN_RE.test(String(next.body || ''));

  for (const repair of sortRepairs(compiled.repairs)) {
    if (repair.type === 'split_external_citations') {
      next = { ...next, body: splitDenseCitationParagraphs(next.body) };
      applied.push('split_external_citations');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'v9_excerpt') {
      next = { ...next, excerpt: safeExcerptFromTitle(next) };
      applied.push('v9_excerpt');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'v7_meta_description') {
      next = { ...next, meta_description: safeMetaDescription() };
      applied.push('v7_meta_description');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'clip_excerpt') {
      let excerpt = clipFrontmatterText(next.excerpt, MAX_EXCERPT_LENGTH);
      if (excerpt === String(next.meta_description || '').trim()) {
        excerpt = safeExcerptFromTitle(next);
      }
      next = { ...next, excerpt };
      applied.push('clip_excerpt');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'clip_meta_title') {
      const clipped = clipMetaTitle(next.meta_title);
      next = { ...next, meta_title: clipped };
      applied.push('clip_meta_title');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'clip_meta_description') {
      let meta = String(next.meta_description || '').trim();
      if (meta.length > 170) meta = clipFrontmatterText(meta, 170);
      if (meta.length < 80 || meta === String(next.excerpt || '').trim()) {
        meta = safeMetaDescription();
      }
      next = { ...next, meta_description: meta };
      applied.push('clip_meta_description');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'em_dash') {
      next = applyEmDashRepair(next);
      applied.push('em_dash');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'duplicate_internal_link') {
      next = { ...next, body: dedupeInternalLink(next.body, repair.href) };
      applied.push('duplicate_internal_link');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'unwrap_link') {
      next = { ...next, body: unwrapHref(next.body, repair.href) };
      applied.push('unwrap_link');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'limit_internal_destinations') {
      next = { ...next, body: limitInternalDestinations(next.body, 3) };
      applied.push('limit_internal_destinations');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'v2_cta') {
      next = assembleCta(next);
      applied.push('v2_cta');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'v5_attribute') {
      if (bodyHasText(next, repair.sentence) && repair.price) {
        const priceIndex = repair.sentence.indexOf(repair.price);
        const before = priceIndex >= 0 ? repair.sentence.slice(Math.max(0, priceIndex - 40), priceIndex) : '';
        if (!/Brandible|PEAC/i.test(before)) {
          const labeled = repair.sentence.replace(repair.price, `Brandible's ${repair.price}`);
          next = { ...next, body: String(next.body).replace(repair.sentence, labeled) };
        }
      }
      applied.push('v5_attribute');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'v6_replace_token') {
      if (bodyHasText(next, repair.sentence) && repair.tokenId) {
        const allowed = findAllowedClaim(allowedClaims, repair.tokenId);
        const wording = approvedWording(allowed);
        if (wordingIsEvidenceDump(wording)) {
          const before = String(next.body || '');
          const after = deleteSentenceFromBody(before, repair.sentence);
          if (after !== before) {
            deletedSegments += 1;
            deletedChars += String(repair.sentence || '').length;
            next = { ...next, body: after };
          }
          applied.push('v3_body');
          audit.push({ ...auditFor(repair), action: 'deleted_segment', reason: 'refused to dump evidence quote' });
          continue;
        }
        const replacement = wording ? `${wording} {{${repair.tokenId}}}` : `{{${repair.tokenId}}}`;
        next = { ...next, body: String(next.body).replace(repair.sentence, replacement) };
        needsAssemble = true;
      }
      applied.push('v6_replace_token');
      audit.push(auditFor(repair));
      continue;
    }
    if (repair.type === 'drop_sourced_claim') {
      next = {
        ...next,
        claims: (next.claims || []).filter((item) => {
          if (item.kind !== 'sourced_fact') return true;
          if (!repair.quote) return false;
          return normalizeSnippet(item.claim) !== normalizeSnippet(repair.quote);
        })
      };
      applied.push('drop_sourced_claim');
      audit.push(auditFor(repair));
      continue;
    }
    if (
      repair.type === 'v9_body' ||
      repair.type === 'v7_body' ||
      repair.type === 'v1_body' ||
      repair.type === 'v3_body' ||
      repair.type === 'v8_body' ||
      repair.type === 'deleted_segment'
    ) {
      const before = String(next.body || '');
      const after = deleteSentenceFromBody(before, repair.sentence);
      if (after !== before) {
        deletedSegments += 1;
        deletedChars += String(repair.sentence || '').length;
        next = { ...next, body: after };
      }
      applied.push(repair.type);
      audit.push(auditFor(repair));
    }
  }

  const totalDeletedSegments = priorDeletedSegments + deletedSegments;
  const totalDeletedChars = priorDeletedChars + deletedChars;
  if (totalDeletedSegments > MAX_DELETED_SEGMENTS) {
    return {
      article,
      applied: [],
      repairs: [],
      refused: true,
      reason: `Deleted ${totalDeletedSegments} Markdown segments; max ${MAX_DELETED_SEGMENTS}`,
      needsAssemble: false,
      deletedSegments: totalDeletedSegments,
      deletedChars: totalDeletedChars
    };
  }
  const budget = Math.floor(originalBodyChars * MAX_DELETED_CHAR_RATIO);
  if (originalBodyChars && totalDeletedChars > budget) {
    return {
      article,
      applied: [],
      repairs: [],
      refused: true,
      reason: `Deleted ${totalDeletedChars} body characters (${Math.round((totalDeletedChars / originalBodyChars) * 100)}%); max 20%`,
      needsAssemble: false,
      deletedSegments: totalDeletedSegments,
      deletedChars: totalDeletedChars
    };
  }
  if (!structurallyComplete(next)) {
    return {
      article,
      applied: [],
      repairs: [],
      refused: true,
      reason: 'Repair left the article without required structure',
      needsAssemble: false,
      deletedSegments: totalDeletedSegments,
      deletedChars: totalDeletedChars
    };
  }

  return {
    article: next,
    applied,
    repairs: audit,
    refused: false,
    needsAssemble: needsAssemble || CLAIM_TOKEN_RE.test(String(next.body || '')),
    deletedSegments: totalDeletedSegments,
    deletedChars: totalDeletedChars
  };
}

function fingerprintProblems(problems) {
  return (problems || [])
    .map((item) => `${item && item.code ? item.code : ''}\t${item && item.message ? item.message : ''}`)
    .sort()
    .join('\n');
}

function snapshotArticle(article) {
  return JSON.stringify({
    title: article && article.title,
    meta_title: article && article.meta_title,
    meta_description: article && article.meta_description,
    excerpt: article && article.excerpt,
    body: article && article.body,
    cta: article && article.cta,
    claims: article && article.claims
  });
}

function refuseFixedPoint(inputArticle, audit, reason, extras) {
  return {
    article: inputArticle,
    applied: [],
    repairs: audit,
    refused: true,
    reason,
    needsAssemble: false,
    rounds: extras && extras.rounds ? extras.rounds : 0,
    deletedSegments: extras && extras.deletedSegments ? extras.deletedSegments : 0,
    deletedChars: extras && extras.deletedChars ? extras.deletedChars : 0,
    originalBodyChars: extras && extras.originalBodyChars ? extras.originalBodyChars : 0,
    problems: extras && extras.problems ? extras.problems : []
  };
}

function runDeterministicRepairsToFixedPoint(input) {
  const article0 = input && input.article;
  const ctx = (input && input.ctx) || {};
  const allowedClaims = (input && input.allowedClaims) || [];
  const catalog = input && input.catalog;
  const validate = input && input.validate ? input.validate : validateGeneratedArticle;
  const originalBodyChars = String((article0 && article0.body) || '').length;
  let article = article0;
  let totalDeletedSegments = 0;
  let totalDeletedChars = 0;
  const audit = [];
  const seenFingerprints = new Set();
  let problems = validate(article, ctx);

  if (!problems.length) {
    return {
      article,
      applied: [],
      repairs: [],
      refused: false,
      reason: null,
      needsAssemble: false,
      rounds: 0,
      deletedSegments: 0,
      deletedChars: 0,
      originalBodyChars,
      problems
    };
  }

  for (let round = 1; round <= MAX_DETERMINISTIC_ROUNDS; round += 1) {
    const fingerprint = fingerprintProblems(problems);
    if (seenFingerprints.has(fingerprint)) {
      return refuseFixedPoint(article, audit, 'Repeated identical validation state after a repair', {
        rounds: round,
        deletedSegments: totalDeletedSegments,
        deletedChars: totalDeletedChars,
        originalBodyChars,
        problems
      });
    }
    seenFingerprints.add(fingerprint);

    const before = snapshotArticle(article);
    const fallback = applySafetyFallback(article, problems, {
      allowedClaims,
      catalog,
      originalBodyChars,
      priorDeletedSegments: totalDeletedSegments,
      priorDeletedChars: totalDeletedChars
    });
    if (fallback.refused) {
      return refuseFixedPoint(article, audit, fallback.reason, {
        rounds: round,
        deletedSegments: fallback.deletedSegments,
        deletedChars: fallback.deletedChars,
        originalBodyChars,
        problems
      });
    }
    if (!fallback.applied.length && !fallback.repairs.length) {
      return refuseFixedPoint(article, audit, 'No deterministic repair produced for current problems', {
        rounds: round,
        deletedSegments: totalDeletedSegments,
        deletedChars: totalDeletedChars,
        originalBodyChars,
        problems
      });
    }
    if (snapshotArticle(fallback.article) === before) {
      return refuseFixedPoint(article, audit, 'Repair round made no article change', {
        rounds: round,
        deletedSegments: totalDeletedSegments,
        deletedChars: totalDeletedChars,
        originalBodyChars,
        problems
      });
    }

    article = fallback.article;
    totalDeletedSegments = fallback.deletedSegments;
    totalDeletedChars = fallback.deletedChars;
    for (const item of fallback.repairs || []) {
      audit.push({ round, code: item.code, action: item.action, reason: item.reason });
    }
    if (fallback.needsAssemble) {
      article = assembleArticle(article, allowedClaims);
    }
    article = refreshAssemblyState(article, allowedClaims);
    problems = validate(article, ctx);
    if (!problems.length) {
      return {
        article,
        applied: fallback.applied,
        repairs: audit,
        refused: false,
        reason: null,
        needsAssemble: false,
        rounds: round,
        deletedSegments: totalDeletedSegments,
        deletedChars: totalDeletedChars,
        originalBodyChars,
        problems
      };
    }
  }

  return refuseFixedPoint(
    article,
    audit,
    `Exceeded ${MAX_DETERMINISTIC_ROUNDS} deterministic repair rounds`,
    {
      rounds: MAX_DETERMINISTIC_ROUNDS,
      deletedSegments: totalDeletedSegments,
      deletedChars: totalDeletedChars,
      originalBodyChars,
      problems
    }
  );
}

module.exports = {
  MAX_DELETED_SEGMENTS,
  MAX_DELETED_CHAR_RATIO,
  MAX_DETERMINISTIC_ROUNDS,
  collectSafetyRepairs,
  applySafetyFallback,
  runDeterministicRepairsToFixedPoint,
  fingerprintProblems,
  dedupeInternalLink,
  compileRepairs,
  quotedFromMessage
};
