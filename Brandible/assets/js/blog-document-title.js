// Shared by the blog build and the browser renderer.
// Shortens the document title to end with " | Brandible" and stay near 60 characters.
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.BrandibleBlogTitle = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  var SUFFIX = ' | Brandible';
  var MAX = 60;
  var WEAK_END = /^(a|an|and|or|the|to|of|for|with|on|in|at|by|from|your|you|if|how|what|when|which|that|this|it|is|are|be|have|has|had)$/i;

  function stripBrandSuffix(value) {
    return String(value || '')
      .replace(/\s*[|–—-]\s*Brandible Marketing Group\s*$/i, '')
      .replace(/\s*[|–—-]\s*Brandible!?\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function cleanEnd(value) {
    return String(value || '')
      .replace(/[:|.,;\s]+$/g, '')
      .replace(/\?+$/g, '?')
      .trim();
  }

  function fit(text) {
    var value = cleanEnd(text);
    if (!value) return '';
    var parts = value.split(/\s+/).filter(Boolean);
    while (parts.length > 2 && (parts.join(' ') + SUFFIX).length > MAX) {
      parts.pop();
    }
    while (parts.length > 2 && WEAK_END.test(parts[parts.length - 1].replace(/[^A-Za-z]/g, ''))) {
      var shorter = parts.slice(0, -1).join(' ');
      if ((shorter + SUFFIX).length < 32) break;
      parts.pop();
    }
    value = cleanEnd(parts.join(' '));
    if (!value) return '';
    var title = value + SUFFIX;
    return title.length <= MAX ? title : '';
  }

  function documentTitle(raw) {
    var headline = stripBrandSuffix(raw);
    if (!headline) return 'Blog' + SUFFIX;
    var full = headline + SUFFIX;
    if (full.length <= MAX) return full;

    var candidates = [];
    function consider(text) {
      var title = fit(text);
      if (title && candidates.indexOf(title) === -1) candidates.push(title);
    }

    consider(headline);

    var separators = ['?', ':'];
    for (var s = 0; s < separators.length; s += 1) {
      var sep = separators[s];
      var idx = headline.lastIndexOf(sep);
      while (idx > 0) {
        var end = sep === '?' ? idx + 1 : idx;
        consider(headline.slice(0, end));
        idx = headline.lastIndexOf(sep, idx - 1);
      }
    }

    if (!candidates.length) {
      var budget = MAX - SUFFIX.length;
      var cut = cleanEnd(headline.slice(0, budget).replace(/\s+\S*$/, '')) || cleanEnd(headline.slice(0, budget));
      return (cut || 'Blog') + SUFFIX;
    }

    candidates.sort(function (a, b) {
      var distance = Math.abs(MAX - a.length) - Math.abs(MAX - b.length);
      if (distance !== 0) return distance;
      return b.length - a.length;
    });
    return candidates[0];
  }

  return {
    documentTitle: documentTitle,
    TITLE_SUFFIX: SUFFIX,
    TITLE_MAX: MAX
  };
});
