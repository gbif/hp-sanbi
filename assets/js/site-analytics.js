/*
 * Site-wide analytics with GoatCounter (https://www.goatcounter.com): no cookies, no personal data.
 * Loaded on every page by _includes/bodyTop.html; settings are under `goatcounter` in _config.yml.
 *
 * - Every page view is counted (GoatCounter's count.js does this when it loads).
 * - These clicks are counted as events on every page:
 *     outbound-<website>   links to other websites, grouped by website (e.g. outbound-www.gbif.org)
 *     download-<file>      links to PDFs, documents, spreadsheets and archives
 *     email-<address>      mailto: links
 * - Page scripts can count their own events with window.siteTrack(name, title),
 *   e.g. the dataset overview (assets/dataset-overview/app.js).
 * - To count a click on any other element, give it GoatCounter's own attribute:
 *     <button data-goatcounter-click="signup-workshop">…</button>
 *   Links with that attribute are left to GoatCounter and not counted twice here.
 *
 * Only the live website (the `hosts` in _config.yml) sends data. Anywhere else (localhost,
 * GBIF staging/UAT) events are written to the browser console instead, so tracking can be
 * checked without adding test visits to the real statistics.
 * Staff can stop counting their own browser by opening any page with #toggle-goatcounter.
 */
(function () {
  'use strict';

  var config = window.SITE_ANALYTICS || {};
  var isLive = (config.hosts || []).indexOf(location.hostname) !== -1;
  var DOWNLOAD = /\.(pdf|docx?|xlsx?|csv|zip|pptx?|odt|ods)$/i;

  if (isLive && config.endpoint) {
    var script = document.createElement('script');
    script.async = true;
    script.src = 'https://gc.zgo.at/count.js';
    script.setAttribute('data-goatcounter', config.endpoint);
    document.head.appendChild(script);
  }

  function track(name, title) {
    if (!isLive) {
      console.info('[analytics] event:', name);
      return;
    }
    // count.js loads asynchronously and may be blocked by an ad blocker.
    var gc = window.goatcounter;
    if (gc && gc.count) gc.count({ path: name, title: title || name, event: true });
  }
  window.siteTrack = track;

  function decode(s) {
    try { return decodeURIComponent(s); } catch (e) { return s; }
  }

  function siteHost(host) {
    return host.replace(/^www\./, '');
  }

  function onClick(e) {
    if (e.type === 'auxclick' && e.button !== 1) return; // middle click opens a new tab; ignore right click
    var link = e.target.closest && e.target.closest('a[href]');
    if (!link || link.closest('[data-goatcounter-click]')) return;

    var url;
    try { url = new URL(link.href, location.href); } catch (err) { return; }

    if (url.protocol === 'mailto:') {
      var address = decode(url.pathname);
      track('email-' + address, 'Email link: ' + address);
    } else if (url.protocol === 'http:' || url.protocol === 'https:') {
      if (DOWNLOAD.test(url.pathname)) {
        var file = decode(url.pathname.split('/').pop());
        track('download-' + file, 'Download: ' + file);
      } else if (siteHost(url.hostname) !== siteHost(location.hostname)) {
        track('outbound-' + url.hostname, 'Link to ' + url.hostname);
      }
    }
  }

  // Capture phase, so clicks are seen even if a page script stops them from bubbling.
  document.addEventListener('click', onClick, true);
  document.addEventListener('auxclick', onClick, true);
})();
