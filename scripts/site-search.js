// Client-side search for search.html. The index (window.SEARCH_INDEX) is built by
// scripts/build-search-index.py into scripts/search-index.js.
(function () {
  var INDEX = window.SEARCH_INDEX || [];
  var CLASS_NAMES = window.SEARCH_CLASSES || {};
  var TYPE_LABELS = { note: "Note", vocab: "Vocabulary", transcript: "Transcript", slides: "Slides" };
  var TYPE_WEIGHT = { vocab: 1.15, note: 1, slides: 0.8, transcript: 0.7 };
  var PAGE_SIZE = 40;

  var form = document.getElementById("search-form");
  var input = document.getElementById("search-query");
  var classSelect = document.getElementById("search-class");
  var typeBoxes = Array.prototype.slice.call(document.querySelectorAll("input[name=type]"));
  var status = document.getElementById("search-status");
  var list = document.getElementById("search-results");
  var more = document.getElementById("search-more");
  var moreButton = document.getElementById("search-more-button");

  var results = [];
  var shown = 0;
  var currentTerms = [];

  INDEX.forEach(function (record) {
    record._h = (record.h || "").toLowerCase();
    record._p = (record.p || "").toLowerCase();
    record._x = (record.x || "").toLowerCase();
  });

  // Populate the class filter with the classes present in the index.
  var classesInIndex = {};
  INDEX.forEach(function (record) { classesInIndex[record.c] = true; });
  Object.keys(classesInIndex).sort().forEach(function (slug) {
    if (!slug) { return; }
    var option = document.createElement("option");
    option.value = slug;
    option.textContent = CLASS_NAMES[slug] || slug;
    classSelect.appendChild(option);
  });

  function escapeHtml(text) {
    return text.replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch];
    });
  }

  function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function parseQuery(query) {
    return query.toLowerCase().split(/[^\p{L}\p{N}'.-]+/u)
      .map(function (term) { return term.replace(/^['.-]+|['.-]+$/g, ""); })
      .filter(function (term) { return term.length > 0; });
  }

  function countOf(haystack, needle, cap) {
    var count = 0;
    var at = haystack.indexOf(needle);
    while (at !== -1 && count < cap) {
      count += 1;
      at = haystack.indexOf(needle, at + needle.length);
    }
    return count;
  }

  function startsWord(haystack, needle) {
    var at = haystack.indexOf(needle);
    while (at !== -1) {
      if (at === 0 || !/[\p{L}\p{N}]/u.test(haystack.charAt(at - 1))) { return true; }
      at = haystack.indexOf(needle, at + 1);
    }
    return false;
  }

  function score(record, terms, phrase) {
    var total = 0;
    for (var i = 0; i < terms.length; i += 1) {
      var term = terms[i];
      var inHeading = record._h.indexOf(term) !== -1;
      var inPage = record._p.indexOf(term) !== -1;
      var bodyCount = countOf(record._x, term, 8);
      if (!inHeading && !inPage && !bodyCount) {
        return 0; // every word must match (AND)
      }
      if (inHeading) { total += startsWord(record._h, term) ? 14 : 8; }
      if (inPage) { total += startsWord(record._p, term) ? 6 : 3; }
      if (bodyCount) { total += 1 + bodyCount * 0.6 + (startsWord(record._x, term) ? 1 : 0); }
    }
    if (terms.length > 1) {
      if (record._h.indexOf(phrase) !== -1) { total += 20; }
      if (record._x.indexOf(phrase) !== -1) { total += 6 + countOf(record._x, phrase, 5) * 2; }
    }
    if (record._h === phrase) { total += 40; }
    return total * (TYPE_WEIGHT[record.t] || 1);
  }

  function highlight(text, terms) {
    if (!terms.length) { return escapeHtml(text); }
    var pattern = new RegExp("(" + terms
      .slice().sort(function (a, b) { return b.length - a.length; })
      .map(escapeRegExp).join("|") + ")", "gi");
    // Odd pieces of the split are the captured matches.
    return text.split(pattern).map(function (piece, index) {
      return index % 2 ? "<mark>" + escapeHtml(piece) + "</mark>" : escapeHtml(piece);
    }).join("");
  }

  function snippet(record, terms, phrase) {
    var text = record.x || "";
    var lower = record._x;
    var at = lower.indexOf(phrase);
    if (at === -1) {
      for (var i = 0; i < terms.length && at === -1; i += 1) { at = lower.indexOf(terms[i]); }
    }
    var radius = 110;
    if (at === -1) { at = 0; }
    var start = Math.max(0, at - radius);
    var end = Math.min(text.length, at + radius * 2);
    if (start > 0) {
      var space = text.indexOf(" ", start);
      if (space !== -1 && space < at) { start = space + 1; }
    }
    if (end < text.length) {
      var back = text.lastIndexOf(" ", end);
      if (back > at) { end = back; }
    }
    return (start > 0 ? "… " : "") + highlight(text.slice(start, end), terms) + (end < text.length ? " …" : "");
  }

  function selectedTypes() {
    return typeBoxes.filter(function (box) { return box.checked; }).map(function (box) { return box.value; });
  }

  function syncUrl(query) {
    var params = new URLSearchParams();
    if (query) { params.set("q", query); }
    var types = selectedTypes();
    if (types.length !== typeBoxes.length) { params.set("type", types.join(",")); }
    if (classSelect.value) { params.set("class", classSelect.value); }
    var search = params.toString();
    var url = window.location.pathname + (search ? "?" + search : "");
    try {
      window.history.replaceState(null, "", url);
    } catch (error) {
      // file:// in some browsers rejects replaceState; the search still works.
    }
    document.title = (query ? query + " - " : "") + "Search - 2026 Fall Classes";
  }

  function renderResult(record, terms, phrase) {
    var item = document.createElement("li");
    item.className = "search-result search-result--" + record.t;

    var meta = document.createElement("p");
    meta.className = "search-result__meta";
    meta.innerHTML = "<span class=\"search-badge search-badge--" + record.t + "\">" +
      TYPE_LABELS[record.t] + "</span> " +
      "<span class=\"search-result__class\">" + escapeHtml(CLASS_NAMES[record.c] || record.c || "Site") + "</span>";
    item.appendChild(meta);

    var title = document.createElement("h2");
    title.className = "search-result__title";
    var link = document.createElement("a");
    link.href = record.u;
    if (record.t === "transcript") {
      link.innerHTML = highlight(record.p, terms) +
        " <span class=\"search-result__time\">at " + escapeHtml(record.h) + "</span>";
    } else if (record.h) {
      link.innerHTML = highlight(record.h, terms) +
        " <span class=\"search-result__page\">— " + highlight(record.p, terms) + "</span>";
    } else {
      link.innerHTML = highlight(record.p, terms);
    }
    title.appendChild(link);
    item.appendChild(title);

    var body = document.createElement("p");
    body.className = "search-result__snippet";
    body.innerHTML = snippet(record, terms, phrase);
    item.appendChild(body);

    if (record.t === "transcript" && record.a) {
      var extra = document.createElement("p");
      extra.className = "search-result__links";
      extra.innerHTML = "Timestamp " + escapeHtml(record.h) + " · <a href=\"" + escapeHtml(record.u) +
        "\">lecture notes</a> · <a href=\"" + escapeHtml(record.a) + "\">transcript file</a>";
      item.appendChild(extra);
    }
    return item;
  }

  function showMore() {
    var terms = currentTerms;
    var phrase = terms.join(" ");
    var fragment = document.createDocumentFragment();
    var next = Math.min(results.length, shown + PAGE_SIZE);
    for (var i = shown; i < next; i += 1) {
      fragment.appendChild(renderResult(results[i].record, terms, phrase));
    }
    list.appendChild(fragment);
    shown = next;
    more.hidden = shown >= results.length;
  }

  function run() {
    var query = input.value.trim();
    syncUrl(query);
    list.innerHTML = "";
    results = [];
    shown = 0;
    currentTerms = parseQuery(query);
    if (!INDEX.length) {
      status.textContent = "The search index is missing. Run: python scripts/build-search-index.py";
      more.hidden = true;
      return;
    }
    if (!currentTerms.length) {
      status.textContent = "Type to search " + INDEX.length.toLocaleString() + " indexed sections.";
      more.hidden = true;
      return;
    }
    var phrase = currentTerms.join(" ");
    var types = {};
    selectedTypes().forEach(function (type) { types[type] = true; });
    var classFilter = classSelect.value;
    var counts = {};
    for (var i = 0; i < INDEX.length; i += 1) {
      var record = INDEX[i];
      if (classFilter && record.c !== classFilter) { continue; }
      var value = score(record, currentTerms, phrase);
      if (!value) { continue; }
      counts[record.t] = (counts[record.t] || 0) + 1;
      if (types[record.t]) { results.push({ record: record, score: value, order: i }); }
    }
    results.sort(function (a, b) { return b.score - a.score || a.order - b.order; });
    var breakdown = Object.keys(TYPE_LABELS).filter(function (type) { return counts[type]; })
      .map(function (type) { return TYPE_LABELS[type] + " " + counts[type]; }).join(", ");
    status.textContent = results.length
      ? results.length + " result" + (results.length === 1 ? "" : "s") + (breakdown ? " (" + breakdown + ")" : "")
      : "No results" + (breakdown ? " with these filters (" + breakdown + " in other types)" : "") + ".";
    showMore();
  }

  var timer = null;
  function schedule() {
    window.clearTimeout(timer);
    timer = window.setTimeout(run, 120);
  }

  // Restore state from the URL (?q=...&type=note,vocab&class=principles-of-iq).
  var params = new URLSearchParams(window.location.search);
  input.value = params.get("q") || "";
  if (params.get("type")) {
    var wanted = params.get("type").split(",");
    typeBoxes.forEach(function (box) { box.checked = wanted.indexOf(box.value) !== -1; });
  }
  if (params.get("class")) { classSelect.value = params.get("class"); }

  input.addEventListener("input", schedule);
  classSelect.addEventListener("change", run);
  typeBoxes.forEach(function (box) { box.addEventListener("change", run); });
  form.addEventListener("submit", function (event) { event.preventDefault(); run(); });
  moreButton.addEventListener("click", showMore);

  run();
})();
