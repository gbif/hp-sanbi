/*
 * GBIF dataset overview: lists datasets published from a country, and datasets
 * holding occurrence records about that country.
 *
 * Adapted from GBIF Norway's dataset-overview-table
 * (https://github.com/gbif-norway/dataset-overview-table), rewritten without
 * jQuery/TableFilter/PivotTable so it can be embedded in any website.
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Configuration. Override with window.DATASET_OVERVIEW_CONFIG before this
  // script loads, or with URL parameters (?country=ZA&mode=about).
  // ---------------------------------------------------------------------------
  var DEFAULTS = {
    country: 'ZA',
    countryName: 'South Africa',
    // The national node's IPT, used for the "outside node IPT" filter.
    nodeIptInstallationKey: '5a18cf7d-c259-47a4-a3ab-5c3a4024bd2e',
    nodeIptLabel: 'SANBI-GBIF IPT',
    mode: 'published',            // 'published' or 'about'
    api: 'https://api.gbif.org/v1',
    graphql: 'https://graphql.gbif.org/graphql',
    graphqlBatchSize: 100,        // datasets per GraphQL request ("about" tab)
    concurrency: 6,               // parallel API requests
    locale: 'en-GB'
  };

  var params = new URLSearchParams(window.location.search);
  var CONFIG = Object.assign({}, DEFAULTS, window.DATASET_OVERVIEW_CONFIG || {});
  if (params.get('country')) {
    CONFIG.country = params.get('country').toUpperCase();
    if (!params.get('countryName') && CONFIG.country !== DEFAULTS.country) {
      CONFIG.countryName = CONFIG.country;
      CONFIG.nodeIptInstallationKey = null;
    }
  }
  if (params.get('countryName')) CONFIG.countryName = params.get('countryName');
  if (params.get('mode') === 'about' || params.get('mode') === 'published') CONFIG.mode = params.get('mode');

  var PLATFORM_LABELS = {
    IPT_INSTALLATION: 'IPT',
    SYMBIOTA_INSTALLATION: 'Symbiota',
    BIOCASE_INSTALLATION: 'BioCASe',
    EARTHCAPE_INSTALLATION: 'EarthCape',
    HTTP_INSTALLATION: 'HTTP / DwC-A',
    TAPIR_INSTALLATION: 'TAPIR',
    DIGIR_INSTALLATION: 'DiGIR',
    MDT_INSTALLATION: 'MDT'
  };

  var TYPE_LABELS = {
    OCCURRENCE: 'Occurrence',
    SAMPLING_EVENT: 'Sampling event',
    CHECKLIST: 'Checklist',
    METADATA: 'Metadata only'
  };

  // ---------------------------------------------------------------------------
  // Column definitions per mode. `filter: true` adds a dropdown filter.
  // ---------------------------------------------------------------------------
  var COLUMNS = {
    published: [
      { id: 'title', label: 'Title', link: datasetUrl },
      { id: 'publisher', label: 'Organisation', filter: true, link: publisherUrl },
      { id: 'records', label: 'Record count', numeric: true },
      { id: 'type', label: 'Type', filter: true, format: typeLabel },
      { id: 'host', label: 'Hosted by', filter: true },
      { id: 'platform', label: 'Platform', filter: true, tag: true },
      { id: 'keyword', label: 'Keyword', filter: true }
    ],
    about: [
      { id: 'title', label: 'Title', link: datasetUrl },
      { id: 'publisher', label: 'Publisher', filter: true, link: publisherUrl },
      { id: 'publisherCountry', label: 'Publisher country', filter: true },
      { id: 'records', label: 'Records in ' + CONFIG.countryName, numeric: true },
      { id: 'type', label: 'Type', filter: true, format: typeLabel },
      { id: 'platform', label: 'Platform', filter: true, tag: true }
    ]
  };

  var SUMMARY_COLUMNS = [
    { id: 'publisher', label: 'Organisation' },
    { id: 'datasets', label: 'Datasets', numeric: true },
    { id: 'records', label: 'Records', numeric: true },
    { id: 'platforms', label: 'Platforms' }
  ];

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  var root = document.getElementById('dataset-overview');
  var $ = function (name) { return root.querySelector('[data-bind="' + name + '"]'); };

  var state = {
    mode: CONFIG.mode,
    view: 'table',
    data: { published: null, about: null },      // { rows, loadedAt }
    loading: { published: null, about: null },   // promises
    filters: {},
    search: '',
    outsideOnly: false,
    nodeOnly: false,
    recordsTile: false,
    sort: { published: { id: 'records', dir: -1 }, about: { id: 'records', dir: -1 }, summary: { id: 'records', dir: -1 } }
  };

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function datasetUrl(row) { return 'https://www.gbif.org/dataset/' + row.key; }
  function publisherUrl(row) { return row.publisherKey ? 'https://www.gbif.org/publisher/' + row.publisherKey : null; }
  function typeLabel(v) { return TYPE_LABELS[v] || v || ''; }
  function fmt(n) { return n == null || isNaN(n) ? '' : Number(n).toLocaleString(CONFIG.locale); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Fetch JSON, retrying with backoff when GBIF throttles or a request fails.
  function getJSON(url, attempt) {
    attempt = attempt || 0;
    var retry = function (err) {
      if (attempt >= 4) throw err;
      return new Promise(function (res) { setTimeout(res, 1000 * Math.pow(2, attempt)); })
        .then(function () { return getJSON(url, attempt + 1); });
    };
    return fetch(url).then(function (r) {
      if (r.ok) return r.json();
      var err = new Error(r.status + ' ' + url);
      if (r.status === 404) throw err;
      return retry(err);
    }, retry);
  }

  // Memoised lookups so each organisation / installation is fetched once.
  var memo = {};
  function lookup(kind, key) {
    if (!key) return Promise.resolve(null);
    var id = kind + ':' + key;
    if (!memo[id]) {
      memo[id] = getJSON(CONFIG.api + '/' + kind + '/' + key).catch(function () { return null; });
    }
    return memo[id];
  }

  // Run `worker` over `items` with limited parallelism.
  function pool(items, limit, worker) {
    var i = 0;
    function next() {
      if (i >= items.length) return Promise.resolve();
      var item = items[i++];
      return Promise.resolve(worker(item)).catch(function () {}).then(next);
    }
    var runners = [];
    for (var n = 0; n < Math.min(limit, items.length); n++) runners.push(next());
    return Promise.all(runners);
  }

  // Page through dataset/search until all results are collected.
  function searchAllDatasets(query) {
    var out = [];
    function page(offset) {
      return getJSON(CONFIG.api + '/dataset/search?' + query + '&limit=1000&offset=' + offset).then(function (res) {
        out = out.concat(res.results);
        if (!res.endOfRecords && res.results.length) return page(offset + res.results.length);
        return out;
      });
    }
    return page(0);
  }

  function pickKeyword(keywords) {
    var k = (keywords || []).map(function (x) { return String(x).toLowerCase(); });
    if (k.some(function (x) { return x === 'citizen-science' || x === 'citizen science'; })) return 'citizen-science';
    if (k.some(function (x) { return x === 'private-sector' || x === 'private sector'; })) return 'private-sector';
    return '';
  }

  function recordCount(d) {
    if (d.type === 'CHECKLIST') return d.nameUsagesCount || 0;
    if (d.type === 'METADATA') return null;
    return d.recordCount;
  }

  function applyInstallation(row, inst) {
    row.installationKey = inst ? inst.key : row.installationKey;
    row.platform = inst ? (PLATFORM_LABELS[inst.type] || inst.type) : '';
    row.viaNodeIpt = !!(inst && inst.key === CONFIG.nodeIptInstallationKey);
  }

  // ---------------------------------------------------------------------------
  // Loading: "published from country"
  // ---------------------------------------------------------------------------
  function loadPublished() {
    var q = 'publishingCountry=' + encodeURIComponent(CONFIG.country);
    return Promise.all([
      searchAllDatasets(q),
      getJSON(CONFIG.api + '/dataset/search?' + q + '&limit=0&facet=installationKey&installationKey.facetLimit=1000')
    ]).then(function (res) {
      var datasets = res[0];
      var instFacet = (res[1].facets[0] || { counts: [] }).counts.map(function (c) { return c.name; });
      var rows = datasets.map(function (d) {
        return {
          key: d.key,
          title: d.title,
          publisher: d.publishingOrganizationTitle,
          publisherKey: d.publishingOrganizationKey,
          publisherCountry: d.publishingCountry,
          records: recordCount(d),
          type: d.type,
          host: d.hostingOrganizationTitle,
          platform: '',
          viaNodeIpt: false,
          keyword: pickKeyword(d.keywords)
        };
      });
      var byKey = {};
      rows.forEach(function (r) { byKey[r.key] = r; });

      // Dataset search results don't include the installation, so look up which
      // datasets sit on each installation (a handful of requests).
      return pool(instFacet, CONFIG.concurrency, function (instKey) {
        return Promise.all([
          lookup('installation', instKey),
          searchAllDatasets(q + '&installationKey=' + instKey)
        ]).then(function (r) {
          r[1].forEach(function (d) { if (byKey[d.key]) applyInstallation(byKey[d.key], r[0]); });
        });
      }).then(function () {
        // Fill any missing counts the same way GBIF Norway's page does.
        var missing = rows.filter(function (r) { return r.records == null && r.type !== 'METADATA'; });
        return pool(missing, CONFIG.concurrency, function (r) {
          return getJSON(CONFIG.api + '/occurrence/count?datasetKey=' + r.key).then(function (n) { r.records = n; });
        });
      }).then(function () {
        return { rows: rows, loadedAt: new Date().toISOString() };
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Loading: "data about country" (datasets with occurrences in the country)
  //
  // 1. One REST call lists every dataset with records in the country, with counts.
  // 2. Dataset details (title, publisher, platform) come from GBIF's GraphQL API,
  //    100 datasets per request, so ~2,600 datasets need ~27 requests, not thousands.
  // ---------------------------------------------------------------------------
  var GRAPHQL_FIELDS = 'title type publishingOrganizationKey publishingOrganization { title country } installation { key type }';

  function postGraphQL(query, attempt) {
    attempt = attempt || 0;
    return fetch(CONFIG.graphql, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: query })
    }).then(function (r) {
      if (!r.ok) throw new Error('GraphQL ' + r.status);
      return r.json();
    }).catch(function (err) {
      if (attempt >= 3) throw err;
      return new Promise(function (res) { setTimeout(res, 1000 * Math.pow(2, attempt)); })
        .then(function () { return postGraphQL(query, attempt + 1); });
    });
  }

  function loadAbout(onProgress) {
    var url = CONFIG.api + '/occurrence/search?country=' + encodeURIComponent(CONFIG.country) +
      '&limit=0&facet=datasetKey&datasetKey.facetLimit=100000';
    return getJSON(url).then(function (res) {
      var counts = (res.facets[0] || { counts: [] }).counts;
      var rows = counts.map(function (c) {
        return { key: c.name, title: null, records: c.count, publisher: '', publisherCountry: '', type: '', platform: '', viaNodeIpt: false };
      });
      var batches = [];
      for (var i = 0; i < rows.length; i += CONFIG.graphqlBatchSize) batches.push(rows.slice(i, i + CONFIG.graphqlBatchSize));
      var done = 0;
      onProgress(rows, done);

      // Rows are sorted by record count, so the biggest datasets fill in first.
      return pool(batches, CONFIG.concurrency, function (batch) {
        var query = '{' + batch.map(function (r, i) {
          return 'd' + i + ': dataset(key: "' + r.key + '") { ' + GRAPHQL_FIELDS + ' }';
        }).join(' ') + '}';
        return postGraphQL(query).then(function (res) {
          batch.forEach(function (row, i) {
            var d = res.data && res.data['d' + i];
            if (!d) { row.title = row.key; return; }
            row.title = d.title;
            row.type = d.type;
            row.publisherKey = d.publishingOrganizationKey;
            row.publisher = d.publishingOrganization ? d.publishingOrganization.title : '';
            row.publisherCountry = d.publishingOrganization ? d.publishingOrganization.country || '' : '';
            applyInstallation(row, d.installation);
          });
        }, function () {
          batch.forEach(function (row) { row.title = row.key; });  // still list it, linked by key
        }).then(function () {
          done += batch.length;
          onProgress(rows, done);
        });
      }).then(function () {
        return { rows: rows, loadedAt: new Date().toISOString() };
      });
    });
  }

  function ensureLoaded(mode, force) {
    if ((state.data[mode] && state.data[mode].loadedAt || state.loading[mode]) && !force) return;

    var p;
    if (mode === 'published') {
      setStatus('Loading datasets from GBIF…');
      p = loadPublished();
    } else {
      setStatus('Loading datasets with records in ' + CONFIG.countryName + '…');
      var lastPaint = 0;
      p = loadAbout(function (rows, done) {
        var now = Date.now();
        if (now - lastPaint < 300 && done !== rows.length) return;
        lastPaint = now;
        state.data.about = { rows: rows };
        setStatus('Loading dataset details: ' + fmt(done) + ' of ' + fmt(rows.length), rows.length ? done / rows.length : 1);
        if (state.mode === 'about') render();
      });
    }

    state.loading[mode] = p;
    p.then(function (data) {
      state.data[mode] = data;
      state.loading[mode] = null;
      if (state.mode === mode) { clearStatus(); render(); }
    }).catch(function (err) {
      state.loading[mode] = null;
      console.error(err);
      if (state.mode === mode) {
        setStatus('Could not load data from GBIF. Please try again later.');
        render();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Filtering, sorting, summarising
  // ---------------------------------------------------------------------------
  function columns() { return COLUMNS[state.mode]; }

  function filteredRows() {
    var data = state.data[state.mode];
    if (!data) return [];
    var q = state.search.trim().toLowerCase();
    return data.rows.filter(function (r) {
      if (state.outsideOnly && (r.viaNodeIpt || r.title == null)) return false;
      if (state.nodeOnly && (!r.viaNodeIpt || r.title == null)) return false;
      for (var id in state.filters) {
        if (state.filters[id] && String(r[id] || '') !== state.filters[id]) return false;
      }
      if (q) {
        var hay = [r.title, r.publisher, r.host, r.platform, r.key].join(' ').toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function sortRows(rows, sort, cols) {
    var col = cols.filter(function (c) { return c.id === sort.id; })[0];
    var numeric = col && col.numeric;
    return rows.slice().sort(function (a, b) {
      var x = a[sort.id], y = b[sort.id];
      if (numeric) { x = x == null ? -1 : x; y = y == null ? -1 : y; return (x - y) * sort.dir; }
      return String(x || '').localeCompare(String(y || '')) * sort.dir;
    });
  }

  function summarise(rows) {
    var groups = {};
    rows.forEach(function (r) {
      var k = r.publisher || '(loading)';
      var g = groups[k] || (groups[k] = { publisher: k, publisherKey: r.publisherKey, datasets: 0, records: 0, platformSet: {} });
      g.datasets++;
      g.records += r.records || 0;
      if (r.platform) g.platformSet[r.platform] = true;
    });
    return Object.keys(groups).map(function (k) {
      var g = groups[k];
      g.platforms = Object.keys(g.platformSet).sort().join(', ');
      return g;
    });
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  function setStatus(text, progress) {
    var el = $('status');
    el.hidden = false;
    el.innerHTML = esc(text) + (progress != null ? '<progress max="1" value="' + progress + '"></progress>' : '');
  }
  function clearStatus() { $('status').hidden = true; }

  function renderStatic() {
    $('heading').textContent = 'Datasets: ' + CONFIG.countryName;
    root.querySelectorAll('[data-bind="countryName"]').forEach(function (el) { el.textContent = CONFIG.countryName; });
    $('outsideLabel').textContent = CONFIG.nodeIptInstallationKey
      ? 'Only datasets not on the ' + CONFIG.nodeIptLabel
      : 'Only datasets not on the national IPT';
    $('outsideOnly').parentNode.hidden = !CONFIG.nodeIptInstallationKey;
    document.title = 'GBIF Datasets: ' + CONFIG.countryName;
  }

  function renderIntro() {
    $('intro').textContent = state.mode === 'published'
      ? 'Biodiversity datasets published to GBIF by institutions in ' + CONFIG.countryName +
        ', on the ' + CONFIG.nodeIptLabel + ' and on other platforms such as institutional IPTs.'
      : 'Datasets from publishers anywhere in the world that hold occurrence records located in ' +
        CONFIG.countryName + '. Record counts show only the records in ' + CONFIG.countryName + '.';
  }

  function renderTabs() {
    root.querySelectorAll('[data-mode]').forEach(function (b) {
      b.setAttribute('aria-selected', String(b.getAttribute('data-mode') === state.mode));
    });
    root.querySelectorAll('[data-view]').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-view') === state.view);
    });
  }

  function renderFilters() {
    var data = state.data[state.mode];
    var rows = data ? data.rows : [];
    var html = '<label>Search<input type="search" data-filter="__search" placeholder="Title, organisation…" value="' + esc(state.search) + '"></label>';
    columns().forEach(function (c) {
      if (!c.filter) return;
      var values = {};
      rows.forEach(function (r) { if (r[c.id]) values[r[c.id]] = true; });
      var opts = Object.keys(values).sort(function (a, b) {
        return (c.format ? c.format(a) : a).localeCompare(c.format ? c.format(b) : b);
      });
      var cur = state.filters[c.id] || '';
      html += '<label>' + esc(c.label) + '<select data-filter="' + c.id + '"><option value="">All</option>' +
        opts.map(function (v) {
          return '<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' + esc(c.format ? c.format(v) : v) + '</option>';
        }).join('') + '</select></label>';
    });
    var el = $('filters');
    // Keep focus/caret in the search box while typing.
    var active = document.activeElement;
    var focusedSearch = active && active.getAttribute && active.getAttribute('data-filter') === '__search';
    var caret = focusedSearch ? active.selectionStart : null;
    el.innerHTML = html;
    if (focusedSearch) {
      var s = el.querySelector('[data-filter="__search"]');
      s.focus();
      s.setSelectionRange(caret, caret);
    }
  }

  function renderStats(rows) {
    var data = state.data[state.mode];
    if (!data) { $('stats').innerHTML = ''; return; }
    var orgs = {}, records = 0, outside = 0, onNode = 0;
    rows.forEach(function (r) {
      if (r.publisher) orgs[r.publisher] = true;
      records += r.records || 0;
      if (r.title != null) { if (r.viaNodeIpt) onNode++; else outside++; }
    });
    var summary = state.view === 'summary';
    var plain = !state.outsideOnly && !state.nodeOnly;
    var tiles = [
      ['datasets', fmt(rows.length), 'Datasets', 'Show all datasets', !summary && plain && !state.recordsTile],
      ['orgs', fmt(Object.keys(orgs).length), state.mode === 'published' ? 'Organisations' : 'Publishers', 'Show the totals for each organisation', summary],
      ['records', fmt(records), state.mode === 'published' ? 'Records' : 'Records in ' + CONFIG.countryName, 'Show datasets with the most records first', !summary && state.recordsTile]
    ];
    if (CONFIG.nodeIptInstallationKey) {
      tiles.push(['onnode', fmt(onNode), 'On the ' + CONFIG.nodeIptLabel, 'Show only datasets on the ' + CONFIG.nodeIptLabel, state.nodeOnly]);
      tiles.push(['outside', fmt(outside), 'Not on the ' + CONFIG.nodeIptLabel, 'Show only datasets not on the ' + CONFIG.nodeIptLabel, state.outsideOnly]);
    }
    $('stats').innerHTML = tiles.map(function (t) {
      return '<button type="button" class="dov-stat' + (t[4] ? ' is-active' : '') + '" data-tile="' + t[0] + '" aria-pressed="' + !!t[4] +
        '" title="' + esc(t[3]) + '"><b>' + t[1] + '</b><span>' + esc(t[2]) + '</span></button>';
    }).join('');
  }

  function renderHead(cols, sort) {
    return '<tr>' + cols.map(function (c) {
      var s = sort.id === c.id ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none';
      return '<th scope="col" data-sort="' + c.id + '" aria-sort="' + s + '"' + (c.numeric ? ' class="num"' : '') + '>' + esc(c.label) + '</th>';
    }).join('') + '</tr>';
  }

  function cell(c, r) {
    var v = r[c.id];
    if (c.id === 'title' && v == null) return '<td class="dov-loading">Loading…</td>';
    if (c.numeric) return '<td class="num">' + (v == null ? '—' : fmt(v)) + '</td>';
    var text = c.format ? c.format(v) : (v || '');
    if (c.tag && text) {
      var external = !r.viaNodeIpt;
      var title = r.viaNodeIpt ? CONFIG.nodeIptLabel : '';
      return '<td><span class="dov-tag' + (external && CONFIG.nodeIptInstallationKey ? ' is-external' : '') + '" title="' + esc(title) + '">' + esc(text) + '</span></td>';
    }
    var href = c.link && c.link(r);
    if (href && text) return '<td><a href="' + esc(href) + '" target="_blank" rel="noopener">' + esc(text) + '</a></td>';
    return '<td>' + esc(text) + '</td>';
  }

  function renderTable(rows) {
    var table = $('table');
    var cols, sort, body;
    if (state.view === 'summary') {
      cols = SUMMARY_COLUMNS;
      sort = state.sort.summary;
      var groups = sortRows(summarise(rows), sort, cols);
      body = groups.map(function (g) {
        return '<tr>' + cell({ id: 'publisher', link: publisherUrl }, g) + cell(cols[1], g) + cell(cols[2], g) + cell(cols[3], g) + '</tr>';
      }).join('');
    } else {
      cols = columns();
      sort = state.sort[state.mode];
      body = sortRows(rows, sort, cols).map(function (r) {
        return '<tr>' + cols.map(function (c) { return cell(c, r); }).join('') + '</tr>';
      }).join('');
    }
    table.tHead.innerHTML = renderHead(cols, sort);
    var loaded = !!state.data[state.mode];
    table.tBodies[0].innerHTML = body ||
      '<tr><td class="dov-empty" colspan="' + cols.length + '">' + (loaded ? 'No datasets match these filters.' : 'Loading…') + '</td></tr>';
  }

  function renderSource() {
    var data = state.data[state.mode];
    var el = $('source');
    if (!data || !data.loadedAt) { el.textContent = ''; return; }
    var when = new Date(data.loadedAt).toLocaleString(CONFIG.locale, { dateStyle: 'medium', timeStyle: 'short' });
    el.textContent = 'Loaded live on ' + when + '.';
  }

  function render() {
    renderTabs();
    renderIntro();
    renderFilters();
    var rows = filteredRows();
    renderStats(rows);
    renderTable(rows);
    renderSource();
    postHeight();
  }

  // ---------------------------------------------------------------------------
  // CSV export of the current filtered view
  // ---------------------------------------------------------------------------
  function exportCsv() {
    var rows = filteredRows();
    var cols, data;
    if (state.view === 'summary') {
      cols = SUMMARY_COLUMNS;
      data = sortRows(summarise(rows), state.sort.summary, cols);
    } else {
      cols = columns().concat([{ id: 'key', label: 'GBIF dataset key' }]);
      data = sortRows(rows, state.sort[state.mode], cols);
    }
    var q = function (v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    var lines = [cols.map(function (c) { return q(c.label); }).join(',')].concat(data.map(function (r) {
      return cols.map(function (c) { return q(c.format ? c.format(r[c.id]) : r[c.id]); }).join(',');
    }));
    var blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'gbif-datasets-' + state.mode + '-' + CONFIG.country + (state.view === 'summary' ? '-summary' : '') + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  // ---------------------------------------------------------------------------
  // When embedded in an <iframe>, tell the parent page how tall we are.
  // ---------------------------------------------------------------------------
  function postHeight() {
    if (window.parent === window) return;
    window.parent.postMessage({ type: 'gbif-dataset-overview:height', height: document.documentElement.scrollHeight }, '*');
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  // Count use of the page's controls in the host site's analytics, if it has any
  // (window.siteTrack comes from the SANBI site's assets/js/site-analytics.js).
  function track(name) {
    if (window.siteTrack) window.siteTrack('dataset-overview-' + name);
  }
  var searchTracked = false;

  root.addEventListener('click', function (e) {
    var t = e.target.closest('button, a, th');
    if (!t || !root.contains(t)) return;

    if (t.hasAttribute('data-tile')) {
      var tile = t.getAttribute('data-tile');
      var was = t.classList.contains('is-active');
      track('tile-' + tile);
      if (tile === 'datasets') {
        state.filters = {}; state.search = ''; state.outsideOnly = false; state.nodeOnly = false;
        state.recordsTile = false; state.view = 'table';
      } else if (tile === 'orgs') {
        state.view = was ? 'table' : 'summary';
      } else if (tile === 'records') {
        state.view = 'table';
        state.recordsTile = !was;
        if (!was) state.sort[state.mode] = { id: 'records', dir: -1 };
      } else if (tile === 'onnode') {
        state.nodeOnly = !was; state.outsideOnly = false; state.view = 'table';
      } else if (tile === 'outside') {
        state.outsideOnly = !was; state.nodeOnly = false; state.view = 'table';
      }
      $('outsideOnly').checked = state.outsideOnly;
      render();
      var wrap = root.querySelector('.dov-table-wrap');
      if (wrap && wrap.scrollIntoView) wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (t.hasAttribute('data-mode')) {
      state.mode = t.getAttribute('data-mode');
      track('tab-' + state.mode);
      state.filters = {};
      var url = new URL(window.location.href);
      url.searchParams.set('mode', state.mode);
      history.replaceState(null, '', url);
      clearStatus();
      ensureLoaded(state.mode);
      render();
    } else if (t.hasAttribute('data-view')) {
      state.view = t.getAttribute('data-view');
      track('view-' + state.view);
      render();
    } else if (t.hasAttribute('data-sort')) {
      var key = state.view === 'summary' ? 'summary' : state.mode;
      var id = t.getAttribute('data-sort');
      track('sort-' + id);
      var cur = state.sort[key];
      state.sort[key] = { id: id, dir: cur.id === id ? -cur.dir : (t.classList.contains('num') ? -1 : 1) };
      render();
    } else if (t.getAttribute('data-bind') === 'reset') {
      track('clear-filters');
      state.filters = {}; state.search = ''; state.outsideOnly = false; state.nodeOnly = false; state.recordsTile = false;
      $('outsideOnly').checked = false;
      render();
    } else if (t.getAttribute('data-bind') === 'export') {
      track('download-csv-' + state.mode + (state.view === 'summary' ? '-summary' : ''));
      exportCsv();
    }
  });

  root.addEventListener('input', function (e) {
    var f = e.target.getAttribute('data-filter');
    if (f === '__search') {
      // Count that the search box was used once per page view, not every keystroke.
      if (!searchTracked) { searchTracked = true; track('search'); }
      state.search = e.target.value; render();
    }
  });

  root.addEventListener('change', function (e) {
    var f = e.target.getAttribute('data-filter');
    if (f && f !== '__search') {
      if (e.target.value) track('filter-' + f);
      state.filters[f] = e.target.value; render();
    }
    if (e.target === $('outsideOnly')) {
      if (e.target.checked) track('outside-node-ipt-only');
      state.outsideOnly = e.target.checked; if (state.outsideOnly) state.nodeOnly = false; render();
    }
  });

  if (window.ResizeObserver) new ResizeObserver(postHeight).observe(root);

  renderStatic();
  ensureLoaded(state.mode);
  render();
})();
