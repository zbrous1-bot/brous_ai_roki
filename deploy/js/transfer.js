    // ===================== DEVICE TRANSFER (no server needed) =====================
    // pako (zlib deflate) compression — synchronous, cross-browser, ~537 chars for 30 movies

    function loadScriptOnce(src) {
      return new Promise((resolve, reject) => {
        const existing = document.querySelector(`script[data-src="${src}"]`);
        if (existing) {
          if (existing.dataset.ready === '1') resolve();
          else existing.addEventListener('load', () => resolve(), { once: true });
          return;
        }
        const s = document.createElement('script');
        s.src = src;
        s.dataset.src = src;
        s.onload = () => { s.dataset.ready = '1'; resolve(); };
        s.onerror = () => reject(new Error('Could not load ' + src));
        document.head.appendChild(s);
      });
    }

    async function ensureTransferLibs() {
      const jobs = [];
      // Both libraries are served from this site (js/vendor, see its README) instead of a
      // CDN. This page keeps the shared password in localStorage, so every script that runs
      // on it has to be one we ship; an unpinned third-party script could read it.
      if (typeof pako === 'undefined') {
        jobs.push(loadScriptOnce('js/vendor/pako.min.js'));
      }
      if (typeof QRCode === 'undefined') {
        jobs.push(loadScriptOnce('js/vendor/qrcode.min.js'));
      }
      if (jobs.length) await Promise.all(jobs);
    }

    function _lzCompress(str) {
      try {
        const bytes = new TextEncoder().encode(str);
        const compressed = pako.deflateRaw(bytes);
        let bin = '';
        compressed.forEach(b => bin += String.fromCharCode(b));
        const b64 = btoa(bin).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
        return 'z' + b64;
      } catch(e) {
        console.error('compress error', e);
        return null;
      }
    }

    function _lzDecompress(s) {
      try {
        if (!s || s.length < 2) return null;
        const mode = s[0];
        if (mode !== 'z') {
          // Legacy plain base64 fallback (v1/v2)
          try { return decodeURIComponent(escape(atob(s.slice(1).replace(/-/g,'+').replace(/_/g,'/')))) } catch(e) { return null; }
        }
        const b64 = s.slice(1).replace(/-/g,'+').replace(/_/g,'/');
        // Pad base64 to multiple of 4
        const padded = b64 + '=='.slice((b64.length % 4) ? b64.length % 4 - 2 : 2);
        const bin = atob(padded);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder().decode(pako.inflateRaw(bytes));
      } catch(e) {
        console.error('decompress error', e);
        return null;
      }
    }

    function minifyPayload() {
      // v3 format: compact keys. Every list carries enough to display a row and to keep
      // the title's own media type, because a TV id and a movie id can collide.
      //   w: watched   {i:id, m:mediaType, t:title, p:poster, v:vote, d:date, g:genres, r:rating, s:watched-at}
      //   q: to watch  full objects, trimmed to the fields below
      //   d: disliked  {i, m, t, p, v, d, g}   (older links carry bare ids, still accepted)
      //   n: passed    {i, m, t, p, v, d, g}
      // The rating is the app's `rating` field. Earlier versions wrote x._rating, which the
      // app never sets, so every transferred title arrived unrated.
      const qf = ['id','title','poster_path','vote_average','release_date','genre_ids','_mediaType'];
      const slim = x => ({ i: x.id, m: x._mediaType || 'movie', t: x.title || x.name, p: x.poster_path, v: x.vote_average, d: x.release_date, g: x.genre_ids });
      return {
        w: watchedList.map(x => ({ ...slim(x), r: x.rating || 0, s: x._ts })),
        q: toWatchList.map(x => { const o={}; qf.forEach(f=>{if(x[f]!==undefined)o[f]=x[f];}); return o; }),
        d: dislikedList.map(slim),
        n: notInterestedList.map(slim),
        v: '3'
      };
    }

    function expandPayload(raw) {
      const d = expandPayloadRaw(raw);
      return {
        ...d,
        watched: sanitizeLibraryList(d.watched),
        to_watch: sanitizeLibraryList(d.to_watch),
        disliked: sanitizeLibraryList(d.disliked),
        not_interested: sanitizeLibraryList(d.not_interested)
      };
    }
    function expandPayloadRaw(raw) {
      if (raw.v === '3') {
        const row = x => ({ id: x.i, _mediaType: x.m === 'tv' ? 'tv' : 'movie', title: x.t, poster_path: x.p, vote_average: x.v, release_date: x.d, genre_ids: Array.isArray(x.g) ? x.g : [] });
        const rows = list => (Array.isArray(list) ? list : [])
          .filter(x => x != null)
          .map(x => (typeof x === 'object' ? row(x) : { id: x, _mediaType: 'movie' })); // bare ids from older links
        return {
          watched: (Array.isArray(raw.w) ? raw.w : []).filter(x => x && typeof x === 'object').map(x => {
            const o = row(x);
            const r = Math.round(Number(x.r));
            o.rating = r >= 1 && r <= 5 ? r : null; // old links wrote 0 for everything
            if (Number.isFinite(Number(x.s)) && Number(x.s) > 0) o._ts = Number(x.s);
            return o;
          }),
          to_watch: raw.q || [],
          disliked: rows(raw.d),
          not_interested: rows(raw.n)
        };
      }
      // v1/v2 legacy
      return {
        watched:  raw.watched  || raw.w || [],
        to_watch: raw.to_watch || raw.q || [],
        disliked: (raw.disliked || raw.d || []).map(x => typeof x === 'number' ? {id:x,_mediaType:'movie'} : x)
      };
    }

    // A transfer REPLACES this device's lists with the link's contents, so say so first and
    // let the person back out. Returns true to go ahead.
    function confirmTransferReplace(data) {
      const n = l => (l ? l.length : 0);
      const parts = [
        [n(data.watched), 'watched'], [n(data.to_watch), 'to watch'],
        [n(data.disliked), 'disliked'], [n(data.not_interested), 'passed'],
      ].filter(([c]) => c > 0).map(([c, label]) => `${c} ${label}`);
      if (!parts.length) { alert('That link has no titles in it.'); return false; }
      return confirm(
        `Replace this device's library with the link's contents (${parts.join(', ')})?\n\n` +
        'Titles on this device that are not in the link will be removed.'
      );
    }

    // Swap in the transferred lists (only the ones the link actually carries), redraw, and
    // save to the cloud. The save is a normal one, not forced: if another device wrote in
    // the meantime, pushToServer pulls and merges that instead of overwriting it. Both the
    // pasted-link import and the banner's Load button come through here.
    async function applyTransferData(data) {
      let count = 0;
      if (data.watched && data.watched.length) {
        watchedList = data.watched;
        Store.setItem('horror_roki_watched', JSON.stringify(watchedList));
        count += data.watched.length;
      }
      if (data.to_watch && data.to_watch.length) {
        toWatchList = data.to_watch;
        Store.setItem('horror_roki_towatch', JSON.stringify(toWatchList));
        count += data.to_watch.length;
      }
      if (data.disliked && data.disliked.length) {
        dislikedList = data.disliked;
        Store.setItem('horror_roki_disliked', JSON.stringify(dislikedList));
      }
      if (data.not_interested && data.not_interested.length) {
        notInterestedList = data.not_interested;
        Store.setItem('horror_roki_not_interested', JSON.stringify(notInterestedList));
      }
      watchedIds = new Set([...toWatchList,...watchedList,...dislikedList,...notInterestedList].map(w=>`${w.id}:${w._mediaType||'movie'}`));
      if (typeof invalidateTasteCache === 'function') invalidateTasteCache();

      // Each render is wrapped so one failure doesn't block the rest.
      try { updateAllLibraryRenders(); } catch(e) { console.warn('[Transfer] render error:', e); }
      try { renderPersonalStats(); } catch(e) { console.warn('[Transfer] stats error:', e); }
      try { if (typeof updateHomeSnapshot === 'function') updateHomeSnapshot(); } catch(e) { console.warn('[Transfer] home snapshot error:', e); }
      try { await pushToServer(true); } catch(e) { console.warn('[Transfer] cloud save error:', e); }
      return count;
    }

    function showTransferModal() {
      const modal = document.getElementById('transfer-modal');
      if (!modal) return;
      modal.classList.remove('hidden');
      const stats = document.getElementById('transfer-stats');
      if (stats) {
        const t = watchedList.length + toWatchList.length + dislikedList.length;
        stats.innerHTML = `<span style="color:#a5b4fc">${watchedList.length} watched</span> · <span style="color:#86efac">${toWatchList.length} queued</span> · <span style="color:#f87171">${dislikedList.length} disliked</span> · <strong style="color:#e4e4e7">${t} total</strong>`;
      }
      const linkArea = document.getElementById('transfer-link-area');
      if (linkArea) linkArea.classList.add('hidden');
      const genBtn = document.getElementById('transfer-gen-btn');
      if (genBtn) { genBtn.textContent = 'Generate Transfer Link'; genBtn.disabled = false; }
    }

    function closeTransferModal() {
      document.getElementById('transfer-modal')?.classList.add('hidden');
    }

    async function generateTransferLink() {
      const btn = document.getElementById('transfer-gen-btn');
      if (btn) { btn.textContent = 'Generating...'; btn.disabled = true; }
      try {
        await ensureTransferLibs();
        if (typeof pako === 'undefined') {
          alert('Compression library did not load. Check your connection and try again.');
          if (btn) { btn.textContent = 'Generate Transfer Link'; btn.disabled = false; }
          return;
        }
        const payload = minifyPayload();
        const json = JSON.stringify(payload);
        const encoded = _lzCompress(json);
        if (!encoded) { throw new Error('Compression returned empty result'); }

        // Build clean base URL (strip any existing ?t= so we don't double-encode)
        const url = new URL(window.location.href);
        url.hash = '';
        url.search = '';
        url.searchParams.set('t', encoded);
        const final = url.toString();

        const linkText = document.getElementById('transfer-link-text');
        if (linkText) linkText.value = final;
        const sizeEl = document.getElementById('transfer-link-size');
        const total = watchedList.length + toWatchList.length + dislikedList.length;
        if (sizeEl) sizeEl.textContent = `${final.length.toLocaleString()} chars · ${total} titles`;

        const linkArea = document.getElementById('transfer-link-area');
        if (linkArea) linkArea.classList.remove('hidden');

        showTransferQR(final);
      } catch(e) {
        alert('Failed to generate: ' + e.message);
      }
      if (btn) { btn.textContent = 'Regenerate'; btn.disabled = false; }
    }

    function copyTransferLink() {
      const txt = document.getElementById('transfer-link-text');
      if (!txt) return;
      navigator.clipboard.writeText(txt.value).then(() => {
        const btn = document.getElementById('transfer-copy-btn');
        if (btn) { const o = btn.textContent; btn.textContent = '✓ Copied!'; btn.style.background='#15803d'; setTimeout(() => { btn.textContent = o; btn.style.background=''; }, 2000); }
      }).catch(() => { txt.select(); document.execCommand('copy'); });
    }

    function showTransferQR(url) {
      const qrArea = document.getElementById('transfer-qr-area');
      if (!qrArea || !url) return;

      qrArea.innerHTML = `<div style="width:220px;height:220px;background:#18181b;border-radius:12px;display:flex;align-items:center;justify-content:center;margin:0 auto;">
        <div style="font-size:11px;color:#71717a;">Generating QR...</div>
      </div>`;

      // Use local QRCode library — no network request, works offline, always reliable
      if (typeof QRCode !== 'undefined') {
        const canvas = document.createElement('canvas');
        QRCode.toCanvas(canvas, url, {
          width: 220,
          margin: 2,
          color: { dark: '#000000', light: '#ffffff' },
          errorCorrectionLevel: 'M'
        }, (err) => {
          if (err) {
            console.error('QR generation error:', err);
            qrArea.innerHTML = `<div style="padding:16px;background:#1c1917;border:1px solid #3f3f46;border-radius:12px;text-align:center;max-width:220px;margin:0 auto;">
              <div style="font-size:20px;margin-bottom:6px;">📋</div>
              <div style="font-size:12px;color:#d4d4d8;font-weight:600;margin-bottom:4px;">QR unavailable — data too large</div>
              <div style="font-size:11px;color:#a1a1aa;">Use Copy Link instead and send via iMessage or Notes.</div>
            </div>`;
            return;
          }
          canvas.style.cssText = 'border-radius:12px;display:block;margin:0 auto;max-width:100%;';
          qrArea.innerHTML = '';
          qrArea.appendChild(canvas);
          const cap = document.createElement('div');
          cap.style.cssText = 'font-size:11px;color:#71717a;margin-top:8px;text-align:center;';
          cap.textContent = 'Scan with your phone camera';
          qrArea.appendChild(cap);
        });
      } else {
        // There used to be a fallback here that sent the whole link, which holds your entire
        // library, to a third-party QR website. The QR library now ships with the app, so
        // there is nothing to fall back to: just say so and point at Copy Link.
        qrArea.innerHTML = `<div style="padding:16px;background:#1c1917;border:1px solid #3f3f46;border-radius:12px;text-align:center;max-width:220px;margin:0 auto;">
          <div style="font-size:20px;margin-bottom:6px;">📋</div>
          <div style="font-size:12px;color:#d4d4d8;font-weight:600;margin-bottom:4px;">QR unavailable</div>
          <div style="font-size:11px;color:#a1a1aa;">Tap Copy Link and send via iMessage.</div>
        </div>`;
      }
    }

    async function importFromTransferLink(urlStr) {
      const statusEl = document.getElementById('transfer-import-status');
      const setStatus = (msg, color) => {
        console.log('[Transfer]', msg);
        if (statusEl) { statusEl.textContent = msg; statusEl.style.color = color||'#71717a'; }
      };

      try { await ensureTransferLibs(); } catch (_) {}
      if (typeof pako === 'undefined') {
        setStatus('Compression library did not load. Check your connection and try again.', '#f87171');
        return;
      }

      try {
        // Resolve the encoded payload — prefer window._pendingTransferData (set at page load
        // from URL params, immune to iOS URL mangling), then fallback to textarea/urlStr
        let encoded = window._pendingTransferData || null;

        if (!encoded) {
          // Sanitize — strip whitespace, smart quotes, invisible chars
          let rawSrc = urlStr || document.getElementById('transfer-import-text')?.value || '';
          rawSrc = rawSrc
            .replace(/[\u2018\u2019\u201C\u201D\u2026\uFEFF]/g, '')
            .replace(/\s+/g, '')
            .trim();
          if (!rawSrc) { setStatus('Paste a transfer link first.', '#f87171'); return; }

          // Try as full URL
          try { const u = new URL(rawSrc); encoded = u.searchParams.get('t') || u.searchParams.get('transfer'); } catch(_) {}
          // Try as raw encoded string
          if (!encoded && rawSrc.startsWith('z') && rawSrc.length > 10) encoded = rawSrc;
          if (!encoded) { setStatus('No transfer data found. Make sure you copied the full link.', '#f87171'); return; }
        }

        setStatus('Loading...', '#fbbf24');
        const json = _lzDecompress(encoded);
        if (!json) { setStatus('Could not decode — link may be corrupted. Try again.', '#f87171'); return; }

        const raw = JSON.parse(json);
        const data = expandPayload(raw);
        if (!confirmTransferReplace(data)) {
          setStatus('Cancelled. Nothing was changed.', '#a1a1aa');
          return;
        }
        const count = await applyTransferData(data);

        setStatus(`✓ Loaded ${count} titles!`, '#4ade80');

        // Clean URL
        try {
          const clean = new URL(window.location.href);
          clean.searchParams.delete('t'); clean.searchParams.delete('transfer');
          window.history.replaceState({}, '', clean.toString());
        } catch(e) {}

        window._pendingTransferData = null;
        document.getElementById('transfer-banner')?.remove();

        // Native alert so mobile users definitely see success
        alert(`✓ Transfer complete! ${count} titles loaded to this device.`);
        setTimeout(closeTransferModal, 500);

      } catch(e) {
        console.error('[Transfer] import error:', e);
        setStatus('Error: ' + e.message, '#f87171');
        alert('Transfer failed: ' + e.message + '\n\nCheck browser console for details.');
      }
    }

    function checkIncomingTransfer() {
      const params = new URLSearchParams(window.location.search);
      const encoded = params.get('t') || params.get('transfer');
      if (!encoded) return;

      // Store the encoded data immediately so it survives any DOM delays
      window._pendingTransferData = encoded;

      // Helper that does the actual import with pako-readiness wait
      async function doImport(btn) {
        if (btn) { btn.textContent = 'Loading...'; btn.disabled = true; }
        try { await ensureTransferLibs(); } catch (_) {}
        if (typeof pako === 'undefined') {
          if (btn) { btn.textContent = 'Load'; btn.disabled = false; }
          alert('Could not load compression library. Please refresh and try again.');
          return;
        }
        // Decode directly from stored data (don't re-parse window.location which iOS may mangle)
        const statusEl = document.getElementById('transfer-import-status');
        const setStatus = (msg, color) => { if (statusEl) { statusEl.textContent = msg; statusEl.style.color = color||'#71717a'; } };
        try {
          setStatus('Loading...', '#fbbf24');
          const json = _lzDecompress(window._pendingTransferData);
          if (!json) { setStatus('Could not decode — try pasting the link manually.', '#f87171'); if (btn) { btn.textContent='Load'; btn.disabled=false; } return; }
          const raw = JSON.parse(json);
          const data = expandPayload(raw);
          if (!confirmTransferReplace(data)) {
            setStatus('Cancelled. Nothing was changed.', '#a1a1aa');
            if (btn) { btn.textContent = 'Load'; btn.disabled = false; }
            return;
          }
          const count = await applyTransferData(data);
          setStatus(`✓ Loaded ${count} titles!`, '#4ade80');
          // Clean URL
          const clean = new URL(window.location.href);
          clean.searchParams.delete('t'); clean.searchParams.delete('transfer');
          window.history.replaceState({}, '', clean.toString());
          window._pendingTransferData = null;
          document.getElementById('transfer-banner')?.remove();
          setTimeout(closeTransferModal, 1200);
          // Show success alert on mobile where status text may be hidden
          setTimeout(() => alert(`✓ Transfer complete! ${count} titles loaded.`), 400);
        } catch(e) {
          setStatus('Error: ' + e.message, '#f87171');
          if (btn) { btn.textContent = 'Load'; btn.disabled = false; }
        }
      }

      // Show the Transfer modal open at Step 2 (most visible on mobile)
      // AND show the floating banner — belt-and-suspenders
      setTimeout(() => {
        // Open modal pre-filled
        if (typeof showTransferModal === 'function') {
          showTransferModal();
          // Pre-fill the import textarea
          const importTxt = document.getElementById('transfer-import-text');
          if (importTxt) importTxt.value = window.location.href;
          // Update status
          const statusEl = document.getElementById('transfer-import-status');
          if (statusEl) { statusEl.textContent = 'Transfer link detected — tap Load Data below'; statusEl.style.color = '#a5b4fc'; }
        }
      }, 800);

      // Also show floating banner
      const banner = document.createElement('div');
      banner.id = 'transfer-banner';
      banner.style.cssText = 'position:fixed;top:60px;left:0;right:0;z-index:9999;display:flex;justify-content:center;padding:0 16px;pointer-events:none;';
      banner.innerHTML = `
        <div style="background:linear-gradient(135deg,#1e1b4b,#312e81);border:1px solid rgba(99,102,241,0.5);border-radius:16px;padding:14px 20px;display:flex;align-items:center;gap:12px;max-width:480px;width:100%;box-shadow:0 4px 24px rgba(99,102,241,0.25);pointer-events:all;">
          <span style="font-size:22px;flex-shrink:0;">📲</span>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:600;color:#e0e7ff;font-size:14px;">Library transfer detected</div>
            <div style="font-size:12px;color:#a5b4fc;margin-top:2px;">Tap Load — or use the modal that just opened</div>
          </div>
          <button id="transfer-load-btn" style="padding:8px 16px;border-radius:12px;background:#4f46e5;color:white;font-size:13px;font-weight:600;border:none;cursor:pointer;flex-shrink:0;">Load</button>
          <button onclick="document.getElementById('transfer-banner').remove();" style="padding:8px 10px;border-radius:12px;background:rgba(255,255,255,0.08);color:#a5b4fc;font-size:13px;border:none;cursor:pointer;flex-shrink:0;">✕</button>
        </div>`;
      document.body.appendChild(banner);
      document.getElementById('transfer-load-btn').onclick = () => doImport(document.getElementById('transfer-load-btn'));
    }

        // Boot (extended for new library + recs + curator)
    function boot() {
      try {
        // Keep body class in sync with the feature flag (HTML starts with curator-hidden
        // so there's no flash; restore chrome only when CURATOR_ENABLED is true).
        if (typeof CURATOR_ENABLED !== 'undefined' && CURATOR_ENABLED) {
          document.body.classList.remove('curator-hidden');
        } else {
          document.body.classList.add('curator-hidden');
        }

        // Wire quick-reply chips for the Curator (cool, fast UX) — skip when hidden
        if (typeof CURATOR_ENABLED === 'undefined' || CURATOR_ENABLED) {
          const quickReplies = document.getElementById('curator-quick-replies');
          if (quickReplies) {
            quickReplies.addEventListener('click', (e) => {
              const btn = e.target.closest('button[data-q]');
              if (!btn) return;
              const q = btn.dataset.q;
              const inp = document.getElementById('curator-input');
              if (inp) {
                inp.value = q;
                sendToCurator();
              }
            });
          }
        }

        // Click outside the modal content (on the dark backdrop) closes it
        const modalEl = document.getElementById('detail-modal');
        if (modalEl) {
          modalEl.addEventListener('click', (e) => {
            if (e.target === modalEl) {
              closeModal();
            }
          });
        }

        // Global keyboard shortcuts
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            const m = document.getElementById('detail-modal');
            if (m && !m.classList.contains('hidden')) closeModal();
          }
          // Enter on Browse panel: run search if input has text, otherwise discover
          if (e.key === 'Enter') {
            const browsePanel = document.getElementById('panel-browse');
            if (!browsePanel || !browsePanel.classList.contains('active')) return;
            const searchInput = document.getElementById('search-input');
            const hasQuery = searchInput && searchInput.value.trim().length > 0;
            // If search input has text, let its own onkeypress handle it
            if (hasQuery && document.activeElement === searchInput) return;
            e.preventDefault();
            performDiscover();
          }
        });

        // Initialize Discover UI
        if (typeof renderGenreChips === 'function') renderGenreChips();
        if (typeof renderRatingChips === 'function') renderRatingChips();
        if (typeof renderDecadeChips === 'function') renderDecadeChips();
        if (typeof renderStyleChips === 'function') renderStyleChips();
        if (typeof renderProfileSwitcher === 'function') renderProfileSwitcher();
        if (typeof setDiscoverType === 'function') setDiscoverType('movie'); // default to Movies

        // Initialize Search type
        if (typeof setSearchType === 'function') setSearchType('all');

        // Watchlist (legacy)
        if (typeof renderWatchlist === 'function') renderWatchlist();

        // New Horror Roki inits
        // One-time seed: if new lists empty but legacy watchlist has data, treat legacy as To Watch
        // One-time migration of the pre-To-Watch "My List". After it has run, `watchlist` only
        // mirrors To Watch (see mirrorLegacyWatchlist), so an emptied queue stays empty.
        const legacyMigratedKey = `brous_legacy_list_migrated_${Store.getProfile()}`;
        if (!Store.getItem(legacyMigratedKey)) {
          if ((!toWatchList || toWatchList.length === 0) && watchlist && watchlist.length > 0) {
            toWatchList = watchlist.map(x => ({...x}));
            Store.setItem('horror_roki_towatch', JSON.stringify(toWatchList));
          }
          Store.setItem(legacyMigratedKey, '1');
        }
        mirrorLegacyWatchlist();
        // Re-sync legacy exclusion set from all lists (watched disappear fix)
        watchedIds = new Set([...toWatchList, ...watchedList, ...dislikedList, ...notInterestedList, ...watchlist].map(w => `${w.id}:${w._mediaType || 'movie'}`));
        if (typeof updateAllLibraryRenders === 'function') updateAllLibraryRenders();
        if (typeof CURATOR_ENABLED === 'undefined' || CURATOR_ENABLED) {
          if (typeof renderCuratorMessages === 'function') renderCuratorMessages();
          if (typeof refreshCuratorQuickReplies === 'function') refreshCuratorQuickReplies();
          if (typeof setCuratorMood === 'function') setCuratorMood();
        }
        if (typeof syncRecServicesToggleUI === 'function') syncRecServicesToggleUI();
        if (typeof syncBrowseServicesToggleUI === 'function') syncBrowseServicesToggleUI();
        if (typeof updateColdStartUI === 'function') updateColdStartUI();
        if (typeof setupPullToRefresh === 'function') setupPullToRefresh();
        if (typeof renderPersonalStats === 'function') renderPersonalStats();
        if (typeof updateHomeSnapshot === 'function') updateHomeSnapshot();

        // init top personal tabs (default to To Watch)
        if (typeof switchPersonalTab === 'function') switchPersonalTab('towatch');
        if (typeof applyListsCollapse === 'function') applyListsCollapse();

        // Pull latest from server KV (if configured). This is what makes phone + desktop share the same watched/disliked lists.
        // Non-blocking. Falls back silently to whatever is in localStorage on this device.
        setTimeout(() => {
          if (typeof syncFromServer === 'function') syncFromServer().catch(() => {});
        }, 650);

        // Check if page was opened from a Transfer link
        if (typeof checkIncomingTransfer === 'function') checkIncomingTransfer();

        // Hide the beginner help note once password is set
        const helpNote = document.getElementById('first-time-help');
        if (helpNote && Store.getItem('brous_password')) {
          helpNote.style.display = 'none';
        }

        // Show current apiBase in the help note for debugging
        const baseNote = document.getElementById('current-base-note');
        if (baseNote) {
          const currentBase = apiBase || '(using relative /api - good for live pages.dev)';
          baseNote.textContent = 'Current API base: ' + currentBase + '  |  After fixing secrets in Cloudflare, you MUST redeploy the Worker code (Save and Deploy) for the secret to become visible to the running code.';
        }
        // Always build For You on page load — don't wait for the user to hit Refresh.
        // Pool is in-memory only, so every full reload starts empty; this fills it once
        // boot has restored the library (and password). Guarded by _recPoolLoading inside
        // refreshRecPool so a concurrent empty-state trigger won't double-fire.
        setTimeout(() => {
          if (typeof paintCachedRecommendations === 'function') {
            try { paintCachedRecommendations(); } catch (_) {}
          }
          if (typeof refreshRecPool !== 'function') return;
          if (typeof _recPoolLoading !== 'undefined' && _recPoolLoading) return;
          // Keyword modes own the pool; leave them alone if somehow active at boot.
          if (typeof keywordPoolActive !== 'undefined' && keywordPoolActive) return;
          refreshRecPool().catch(e => console.warn('[Recs] auto-refresh on load failed:', e));
        }, 700);
        renderTasteStats();

        // Helpful console note for first-time setup (password is required for the Worker)
        if (!Store.getItem('brous_password')) {
          console.log('%c[Horror Roki] No API password set yet. Open Settings → Advanced. (On the live site, leave API Endpoint Base empty.)', 'color:#f59e0b');
        }

        // Visible confirmation that JS booted successfully
        window.__appInitialized = true;
        console.log(`%c[Brous Movie Engine] Boot completed successfully (${APP_VERSION}). UI should be interactive.`, 'color:#4ade80');
        const footerVersionEl = document.getElementById('app-version-footer');
        if (footerVersionEl) footerVersionEl.textContent = APP_VERSION;
      } catch(e) {
        console.error('Error in boot():', e);
        var banner = document.createElement('div');
        banner.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#b91c1c;color:#fff;padding:12px;z-index:999999;font-size:13px;';
        banner.textContent = 'Error during app initialization: ' + e.message + ' Check Console (F12) for full stack. Try hard refresh (Ctrl/Cmd+Shift+R) or clear site data.';
        if (document.body) document.body.insertBefore(banner, document.body.firstChild);
      }
    }

    // Re-render watchlist when adding from anywhere
    const originalAddToWatchlist = addToWatchlist;
    window.addToWatchlist = function(item) {
      originalAddToWatchlist(item);
      renderWatchlist();
    };

    async function managePassword() {
      const current = Store.getItem('brous_password');
      // The saved password is only replaced after the new one is verified below, so cancelling
      // or mistyping never leaves this browser without the one that was working.
      const entered = prompt(current
        ? 'Enter the new shared password. Leave it blank to remove the saved one.'
        : 'Enter the shared password (matches your Worker PASSWORD secret):');
      if (entered === null) return; // cancelled — leave state untouched
      if (!entered) {
        if (current && confirm('Remove the saved password from this browser?')) {
          Store.removeItem('brous_password');
          apiPassword = '';
          if (typeof updateSettingsPassStatus === 'function') updateSettingsPassStatus();
        }
        return;
      }

      // Verify against the live backend before claiming success, so a typo is never silently treated as correct.
      const base = apiBase.replace(/\/+$/, '');
      let verifyRes;
      try {
        verifyRes = await fetch(base + '/api/data/check', {
          headers: { 'Authorization': basicAuthHeader(entered) },
        });
      } catch (err) {
        alert('Could not reach the Worker to verify the password (network error). Not saved — try again.');
        return;
      }

      if (verifyRes.status === 401) {
        alert('Wrong password — the Worker rejected it. Not saved. Set it again in Settings → Advanced.');
        return;
      }
      if (!verifyRes.ok) {
        alert('Worker returned an unexpected error (status ' + verifyRes.status + ') while verifying. Password not saved.');
        return;
      }

      apiPassword = entered;
      Store.setItem('brous_password', apiPassword);
      clearPasswordRejected(); // the server just accepted this one, so lift any earlier block
      if (typeof updateSettingsPassStatus === 'function') updateSettingsPassStatus();
      const btn = document.getElementById('pass-btn');
      if (btn) {
        btn.textContent = '🔐 OK';
        btn.title = 'Password saved for this browser. Click to change or clear.';
      }
      alert('Password verified and saved for this browser. Reloading data now...');
      const helpNote = document.getElementById('first-time-help');
      if (helpNote) helpNote.style.display = 'none';
      // Refresh anything that depends on auth (library sync, etc.) now that we have a valid password.
      if (typeof syncFromServer === 'function') {
        syncFromServer().catch(() => {});
      } else {
        location.reload();
      }
    }

    // PWA Install support (especially useful on Android)
    let deferredPrompt;
    const installBtn = document.getElementById('install-btn');

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      if (installBtn) installBtn.classList.remove('hidden');
    });

    function installPWA() {
      if (installBtn) installBtn.classList.add('hidden');
      if (deferredPrompt) {
        deferredPrompt.prompt();
        deferredPrompt.userChoice.then(() => {
          deferredPrompt = null;
        });
      }
    }

    // Also show install button on Android Chrome if available
    if (installBtn && /android/i.test(navigator.userAgent)) {
      setTimeout(() => {
        if (deferredPrompt) installBtn.classList.remove('hidden');
      }, 3000);
    }

    // Password button hint
    const passBtn = document.getElementById('pass-btn');
    if (passBtn && Store.getItem('brous_password')) {
      passBtn.textContent = '🔐 OK';
      passBtn.title = 'Password saved for this browser. Click to change or clear.';
    }

    // Defensive wiring for header buttons in case inline onclick has issues
    const settingsBtn = document.getElementById('settings-btn');
    if (settingsBtn) settingsBtn.onclick = showSettings;

    if (passBtn) passBtn.onclick = managePassword;

    // Wire the Load Data button via JS (not inline onclick) to guarantee correct scope
    document.addEventListener('DOMContentLoaded', function() {
      const loadBtn = document.getElementById('transfer-load-data-btn');
      if (loadBtn) {
        loadBtn.addEventListener('click', function() {
          try {
            importFromTransferLink();
          } catch(e) {
            alert('Transfer button error: ' + e.message);
            console.error('Transfer load btn error:', e);
          }
        });
      }
    });

    window.onload = function() {
      try {
        boot();
      } catch(e) {
        console.error('Boot error:', e);
        const err = document.createElement('div');
        err.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#b91c1c;color:white;padding:10px;z-index:99999;font-size:12px;';
        err.textContent = 'JS Error during boot: ' + e.message + ' Buttons may not work. Check browser console (long press page > Inspect). Data may need re-import via Settings once working. Try hard refresh or re-add PWA icon.';
        document.body.appendChild(err);
      }
    };
