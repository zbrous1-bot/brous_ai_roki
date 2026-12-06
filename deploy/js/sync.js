    // ===================== SERVER SYNC (for cross-device / phone persistence) =====================
    // Uses the same Worker + PASSWORD. Requires you to:
    // 1. Create a KV namespace in Cloudflare (Workers & Pages → KV)
    // 2. Bind it to your Worker as DATA_KV (Worker → Settings → Variables → KV Namespace Bindings)
    // 3. Redeploy the Worker.
    // The frontend falls back gracefully to localStorage if the binding isn't set up yet.
    // Data shape is the same as the existing backup JSON.

    let _syncTimeout = null;
    let _lastServerSyncedAt = null; // server's synced_at as of our last successful pull — used to detect stale writes

    // Relative — /api/* is now served on this same domain via Pages Functions
    // (deploy/functions/api/[[path]].js), so no separate Worker origin is needed.
    const SYNC_URL = '';

    // Every /api/data call is scoped to one person's library. The server keys KV by this
    // value (see worker.js), so a profile's data can never be pulled into — or pushed
    // over — another's. `options.profile` overrides the active profile; that's used only
    // by syncMirrorProfile below, which reads the other person's copy read-only.
    function _withProfile(path, profileId) {
      const id = profileId || Store.getProfile();
      return path + (path.includes('?') ? '&' : '?') + 'profile=' + encodeURIComponent(id);
    }

    async function _dataFetch(path, options = {}) {
      // No password, or one the server already rejected: the call can only fail, and each
      // failure counts toward the per-IP lockout (see passwordBlocked in ui-helpers.js).
      if (passwordBlocked()) {
        const err = new Error('Sync error 401');
        err.status = 401;
        throw err;
      }
      const fetchOptions = { method: options.method || 'GET', headers: { 'Content-Type': 'application/json', ...getAuthHeaders() } };
      if (options.body) fetchOptions.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      const res = await fetch(SYNC_URL + _withProfile(path, options.profile), fetchOptions);
      if (res.status === 401) markPasswordRejected();
      if (!res.ok && res.status !== 404) {
        const err = new Error('Sync error ' + res.status);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }

    // Pull ANOTHER profile's library into its own local namespace, read-only.
    //
    // Together mode has to score candidates against both taste profiles at once, but with
    // a phone each, the other person's library only exists on their device and in KV. This
    // fetches their server copy and parks it under their namespaced keys (Store.setItemFor)
    // so buildTasteProfile can be run over it locally. It deliberately never touches the
    // in-memory globals and never pushes — the mirror is a cache of someone else's data,
    // and this device has no business writing to their profile.
    async function syncMirrorProfile(profileId) {
      if (!profileId || profileId === Store.getProfile()) return null;
      const serverData = await _dataFetch('/api/data', { profile: profileId });
      if (!serverData || typeof serverData !== 'object') return null;
      const put = (storeKey, value) => {
        if (Array.isArray(value)) Store.setItemFor(storeKey, profileId, JSON.stringify(value));
      };
      put('horror_roki_watched', serverData.watched);
      put('horror_roki_towatch', serverData.to_watch);
      put('horror_roki_disliked', serverData.disliked);
      put('horror_roki_not_interested', serverData.not_interested);
      return serverData;
    }

    // Snapshot of list contents from the last point where local state was known to
    // match the server exactly (right after a clean push or pull). Used by
    // _mergeItemLists to tell "this item is genuinely new from another device" apart
    // from "I deliberately removed/moved this item locally and the server just
    // hasn't heard about it yet" — without it, a plain union merge resurrects any
    // local removal that loses a write race (e.g. a 409 conflict mid-delete).
    // { watched, to_watch, disliked, not_interested } — each a Map of "id:mediaType" -> a
    // fingerprint of the item as it was at that sync. Keys say what existed; fingerprints say
    // whether this device has edited an item since.
    let _syncBaseline = null;
    function _itemKey(w) { return `${w.id}:${w._mediaType || 'movie'}`; }
    function _itemSig(w) { try { return JSON.stringify(w); } catch (_) { return ''; } }
    function _captureSyncBaseline() {
      const snap = list => new Map((list || []).map(w => [_itemKey(w), _itemSig(w)]));
      _syncBaseline = {
        watched: snap(watchedList),
        to_watch: snap(toWatchList),
        disliked: snap(dislikedList),
        not_interested: snap(notInterestedList)
      };
    }

    // Three-way merge of one list by id+mediaType: what this device has now (local), what
    // the server has now (server), and what both agreed on at the last sync (baseline).
    // Without the baseline a merge cannot tell "added here" from "deleted elsewhere", which
    // is how a plain union brought back titles removed on another device.
    //   both sides have it   -> an item this device left alone takes the server's copy (so a
    //                           rating changed elsewhere isn't undone); an item this device
    //                           edited keeps the local copy
    //   only local has it    -> synced before and untouched: deleted elsewhere, drop it;
    //                           otherwise it is new or edited here, keep it
    //   only server has it   -> in the baseline: deleted here, don't resurrect it;
    //                           otherwise it is new from another device, keep it
    // With no baseline (nothing synced yet this session) it degrades to a union.
    function _mergeItemLists(localList, serverList, baseline) {
      const local = new Map((localList || []).map(w => [_itemKey(w), w]));
      const server = new Map((serverList || []).map(w => [_itemKey(w), w]));
      const merged = new Map();
      for (const [k, l] of local) {
        const s = server.get(k);
        const baseSig = baseline ? baseline.get(k) : undefined;
        const untouchedHere = baseSig !== undefined && _itemSig(l) === baseSig;
        if (s) merged.set(k, untouchedHere ? s : l);
        else if (!untouchedHere) merged.set(k, l);
      }
      for (const [k, s] of server) {
        if (local.has(k)) continue;
        if (baseline && baseline.has(k)) continue;
        merged.set(k, s);
      }
      return Array.from(merged.values());
    }

    let _pushInFlight = null; // promise for the currently-running doPush, or null when idle
    let _pushQueued = null;   // { force } for one pending re-run requested while a push was in flight

    async function pushToServer(immediate = false, force = false) {
      const doPush = async (retried = false, forceThisAttempt = force) => {
        // Build the payload fresh on each attempt so a retry after a merge reflects
        // base_synced_at and list contents as of right now, not whatever was queued first.
        const payload = {
          watched: watchedList,
          to_watch: toWatchList,
          disliked: dislikedList,
          not_interested: notInterestedList,
          chat_history: chatHistory.slice(-30),
          llm_config: llmConfig,
          synced_at: new Date().toISOString(),
          base_synced_at: _lastServerSyncedAt // server version we last pulled — lets the Worker detect conflicts
        };
        try {
          const path = forceThisAttempt ? '/api/data?force=1' : '/api/data';
          const r = await _dataFetch(path, { method: 'POST', body: payload });
          _lastServerSyncedAt = r.saved_at || payload.synced_at;
          console.log('[Brous] Cloud save OK:', r);
          setSyncLabel('✓ Saved', '#4ade80');
          _captureSyncBaseline(); // local now matches server exactly
        } catch (e) {
          if (e.status === 409 && !retried) {
            // Someone else saved since we last pulled (e.g. another device, or another
            // tab of this same app). Pull their version and merge it with our current
            // in-memory lists so neither side's additions are lost — but anything
            // present in _syncBaseline that's now missing locally was a deliberate
            // local removal/move, not data to resurrect, so the merge excludes it.
            console.warn('[Brous] Stale write detected, merging with server before retry...');
            try {
              const serverData = await _dataFetch('/api/data');
              if (serverData && typeof serverData === 'object') {
                watchedList = _mergeItemLists(watchedList, sanitizeLibraryList(serverData.watched), _syncBaseline?.watched);
                toWatchList = _mergeItemLists(toWatchList, sanitizeLibraryList(serverData.to_watch), _syncBaseline?.to_watch);
                dislikedList = _mergeItemLists(dislikedList, sanitizeLibraryList(serverData.disliked), _syncBaseline?.disliked);
                notInterestedList = _mergeItemLists(notInterestedList, sanitizeLibraryList(serverData.not_interested), _syncBaseline?.not_interested);
                Store.setItem('horror_roki_watched', JSON.stringify(watchedList));
                Store.setItem('horror_roki_towatch', JSON.stringify(toWatchList));
                Store.setItem('horror_roki_disliked', JSON.stringify(dislikedList));
                Store.setItem('horror_roki_not_interested', JSON.stringify(notInterestedList));
                watchedIds = new Set([...toWatchList,...watchedList,...dislikedList,...notInterestedList].map(w=>`${w.id}:${w._mediaType||'movie'}`));
                mirrorLegacyWatchlist();
                if (serverData.synced_at) _lastServerSyncedAt = serverData.synced_at;
                updateAllLibraryRenders(); renderPersonalStats();
              }
            } catch (mergeErr) {
              console.warn('[Brous] Merge pull failed:', mergeErr.message);
            }
            // Retry as a FORCE write. We've just pulled + union-merged the server's copy
            // into our lists, so nothing is lost. Forcing keeps a second race (or a briefly
            // stale KV read) from leaving unsaved local edits stuck behind a "Conflict" label.
            // The GET above now returns the server's own saved_at as synced_at, so the normal
            // push after any pull no longer 409s; this path is only for a real concurrent write.
            await doPush(true, true);
            return;
          }
          console.warn('[Brous] Cloud save failed:', e.message);
          setSyncLabel(e.status === 409 ? 'Conflict — reload' : 'Save failed', '#f87171');
        }
      };

      // Run doPush() serially: if a push is already in flight (its GET-merge-retry
      // sequence on a 409 can take a few round trips), don't start a second one
      // concurrently — both would build payloads off the same in-memory lists,
      // race their own merge-and-retry, and could clobber each other's writes.
      // Instead, queue at most one follow-up run that fires once the current
      // push settles (later queue requests just upgrade `force`, no need to stack more).
      const runSerially = async () => {
        if (_pushInFlight) {
          _pushQueued = { force: !!(_pushQueued && _pushQueued.force) || force };
          return _pushInFlight;
        }
        _pushInFlight = (async () => {
          await doPush();
          while (_pushQueued) {
            const next = _pushQueued;
            _pushQueued = null;
            await doPush(false, next.force);
          }
        })().finally(() => { _pushInFlight = null; });
        return _pushInFlight;
      };

      if (immediate) { await runSerially(); }
      else { clearTimeout(_syncTimeout); _syncTimeout = setTimeout(runSerially, 1200); }
    }

    async function syncFromServer() {
      // If a local edit is mid-flight to the server (debounced or already sending),
      // flush it first. Otherwise this pull's GET can land on the server's pre-edit
      // copy and blind-overwrite the in-memory lists with it — e.g. remove a title
      // from To Watch, then the periodic auto-sync (650ms after page load) pulls the
      // not-yet-saved server copy back over it and the removal silently reappears
      // (and then gets re-pushed, undoing the removal on the server too).
      if (_syncTimeout || _pushInFlight) {
        clearTimeout(_syncTimeout);
        _syncTimeout = null;
        try { await pushToServer(true); } catch (e) {}
      }
      try {
        const serverData = await _dataFetch('/api/data');
        if (!serverData || typeof serverData !== 'object') return null;
        if (serverData.synced_at) _lastServerSyncedAt = serverData.synced_at;
        let changed = false;
        if (Array.isArray(serverData.watched)) { watchedList = sanitizeLibraryList(serverData.watched); Store.setItem('horror_roki_watched', JSON.stringify(watchedList)); changed = true; }
        if (Array.isArray(serverData.to_watch)) { toWatchList = sanitizeLibraryList(serverData.to_watch); Store.setItem('horror_roki_towatch', JSON.stringify(toWatchList)); changed = true; }
        if (Array.isArray(serverData.disliked)) { dislikedList = sanitizeLibraryList(serverData.disliked); Store.setItem('horror_roki_disliked', JSON.stringify(dislikedList)); changed = true; }
        if (Array.isArray(serverData.not_interested)) { notInterestedList = sanitizeLibraryList(serverData.not_interested); Store.setItem('horror_roki_not_interested', JSON.stringify(notInterestedList)); changed = true; }
        if (Array.isArray(serverData.chat_history) && serverData.chat_history.length > 0) { chatHistory = sanitizeChatHistory(serverData.chat_history); Store.setItem('horror_roki_chat', JSON.stringify(chatHistory)); changed = true; }
        if (changed) {
          watchedIds = new Set([...toWatchList,...watchedList,...dislikedList,...notInterestedList].map(w=>`${w.id}:${w._mediaType||'movie'}`));
          mirrorLegacyWatchlist();
          updateAllLibraryRenders(); renderPersonalStats();
          if (typeof updateHomeSnapshot === 'function') updateHomeSnapshot();
          try { renderCuratorMessages(); } catch(e){}
          // Library from the cloud may change exclusions/taste — re-rank if a pool exists,
          // otherwise kick a pool build (boot may have already started one).
          if (typeof currentRecPool !== 'undefined' && currentRecPool.length) {
            if (typeof recomputeRecommendationsDebounced === 'function') recomputeRecommendationsDebounced(200);
            else if (typeof recomputeRecommendations === 'function') recomputeRecommendations();
          } else if (typeof refreshRecPool === 'function' && !(typeof _recPoolLoading !== 'undefined' && _recPoolLoading)) {
            refreshRecPool().catch(() => {});
          }
          setSyncLabel('✓ Synced', '#4ade80');
          console.log('[Brous] Cloud load OK ✓');
        }
        _captureSyncBaseline(); // local now matches server exactly
        return serverData;
      } catch (e) {
        console.warn('[Brous] Cloud sync failed:', e.message);
        setSyncLabel('Sync failed', '#f87171');
        setTimeout(() => setSyncLabel('Sync', '#a1a1aa'), 3000);
        return null;
      }
    }

    function setSyncLabel(text, color) {
      const lbl = document.getElementById('nav-sync-label');
      const icon = document.getElementById('nav-sync-icon');
      if (lbl) { lbl.textContent = text; lbl.style.color = color; }
      if (icon) { icon.style.color = color; }
      if (text !== 'Sync') setTimeout(() => setSyncLabel('Sync', '#a1a1aa'), 2500);
    }

    async function navSync() {
      const icon = document.getElementById('nav-sync-icon');
      if (icon) { icon.style.animation = 'spin 1s linear infinite'; }
      setSyncLabel('Syncing...', '#fbbf24');
      try {
        // Pull remote changes first and merge them into our local lists, then push.
        // This way a manual sync picks up edits made on other devices instead of
        // always overwriting them — pushToServer's own 409 handling is a backstop
        // for the rare race where another device saves in between these two calls.
        const before = { watchedList: [...watchedList], toWatchList: [...toWatchList], dislikedList: [...dislikedList], notInterestedList: [...notInterestedList] };
        // The state both sides agreed on at the last sync. syncFromServer overwrites
        // _syncBaseline with the freshly pulled copy, so take it before pulling.
        const baseline = _syncBaseline;
        const result = await syncFromServer();
        if (!result) {
          // syncFromServer returned null — KV not bound or Worker not configured
          setSyncLabel('No KV — use Transfer ↑', '#f87171');
          setTimeout(() => setSyncLabel('Sync', '#a1a1aa'), 4000);
        } else {
          // The pull replaced the lists with the server's copy. Three-way merge this
          // device's pre-pull lists back in: its own additions and edits survive, titles
          // deleted on another device stay deleted, and titles deleted here aren't resurrected.
          watchedList = _mergeItemLists(before.watchedList, watchedList, baseline?.watched);
          toWatchList = _mergeItemLists(before.toWatchList, toWatchList, baseline?.to_watch);
          dislikedList = _mergeItemLists(before.dislikedList, dislikedList, baseline?.disliked);
          notInterestedList = _mergeItemLists(before.notInterestedList, notInterestedList, baseline?.not_interested);
          Store.setItem('horror_roki_watched', JSON.stringify(watchedList));
          Store.setItem('horror_roki_towatch', JSON.stringify(toWatchList));
          Store.setItem('horror_roki_disliked', JSON.stringify(dislikedList));
          Store.setItem('horror_roki_not_interested', JSON.stringify(notInterestedList));
          watchedIds = new Set([...toWatchList,...watchedList,...dislikedList,...notInterestedList].map(w=>`${w.id}:${w._mediaType||'movie'}`));
          mirrorLegacyWatchlist();
          updateAllLibraryRenders(); renderPersonalStats();
          await pushToServer(true);
        }
      } catch(e) {
        setSyncLabel('Failed — use Transfer ↑', '#f87171');
        setTimeout(() => setSyncLabel('Sync', '#a1a1aa'), 4000);
      }
      if (icon) { icon.style.animation = ''; }
    }

    // ── Library search + sort state and helpers ──────────────────────────────────
    // The Library lists used to render only a truncated head (24 watched / 12 disliked
    // / 50 hidden) with a "+N more" label and no way to reach the rest. These helpers
    // let search + sort operate across the ENTIRE list so a 700-item library is
    // actually browsable. Re-rendering the active pane on every keystroke/sort change.
    let librarySearch = '';
    let librarySort = 'added';
    const LIBRARY_DISPLAY_CAP = 120; // cap rendered nodes for performance; search narrows further

    function onLibrarySearch() {
      const el = document.getElementById('library-search');
      librarySearch = (el ? el.value : '').trim().toLowerCase();
      rerenderActivePersonalPane();
    }
    function onLibrarySort() {
      const el = document.getElementById('library-sort');
      librarySort = el ? el.value : 'added';
      rerenderActivePersonalPane();
    }
    // Re-run only the render for whichever personal pane is currently visible.
    function rerenderActivePersonalPane() {
      if (!document.getElementById('pane-towatch')?.classList.contains('hidden')) { renderToWatch(); return; }
      if (!document.getElementById('pane-watched')?.classList.contains('hidden')) { renderWatched(); return; }
      if (!document.getElementById('pane-disliked')?.classList.contains('hidden')) { renderDisliked(); return; }
      if (!document.getElementById('pane-notinterested')?.classList.contains('hidden')) { renderNotInterested(); return; }
    }
    // Apply the active search term + sort order to a list, returning a new array.
    // `opts.preserveOrder` keeps the list's own order for the "added" sort (lists are
    // unshift-ordered = most-recent-first already), so we don't disturb queue order.
    function applyLibraryView(list) {
      let out = list.slice();
      if (librarySearch) {
        out = out.filter(it => {
          const t = (it.title || it.name || it.original_title || it.original_name || '').toLowerCase();
          return t.includes(librarySearch);
        });
      }
      switch (librarySort) {
        case 'rating':
          out.sort((a, b) => (b.rating || 0) - (a.rating || 0));
          break;
        case 'title':
          out.sort((a, b) => (a.title || a.name || '').localeCompare(b.title || b.name || ''));
          break;
        case 'year': {
          const yr = x => parseInt((x.release_date || x.first_air_date || '0').slice(0, 4)) || 0;
          out.sort((a, b) => yr(b) - yr(a));
          break;
        }
        // 'added' → leave in native (most-recent-first) order
      }
      return out;
    }
    // Small helper: the "+N more" footer, only shown when not searching and the list
    // exceeds the display cap.
    function libraryMoreFooter(total, shown) {
      if (librarySearch || total <= shown) return '';
      return `<div class="col-span-full text-[10px] text-zinc-500 px-1 pt-1">Showing ${shown} of ${total} — use search to find any title</div>`;
    }

    function renderLibraryNextUp(item) {
      const el = document.getElementById('library-next-up');
      if (!el) return;
      if (!item) {
        el.classList.add('hidden');
        el.innerHTML = '';
        return;
      }
      const mediaType = item._mediaType || 'movie';
      const title = item.title || item.name || 'Untitled';
      const year = (item.release_date || '').slice(0, 4);
      const poster = item.poster_path
        ? `https://image.tmdb.org/t/p/w342${item.poster_path}`
        : '';
      const titleSafe = escapeHtml(title);
      el.classList.remove('hidden');
      el.innerHTML = `
        <div class="library-next-inner">
          ${poster
            ? `<img class="library-next-poster" src="${poster}" alt="${titleSafe} poster" loading="eager">`
            : `<div class="library-next-poster library-next-poster-fallback">🎬</div>`}
          <div class="library-next-body">
            <div class="library-next-kicker">Next up</div>
            <div class="library-next-title">${titleSafe}</div>
            <div class="library-next-meta">${year || ''}${mediaType === 'tv' ? ' · TV' : ' · Movie'}</div>
            ${typeof wtwBlockHtml === 'function' ? wtwBlockHtml(item.id, mediaType, { compact: false }) : ''}
            <div class="library-next-actions">
              <button type="button" class="th-primary roku-play-btn" data-lnu="play">Play</button>
              <button type="button" class="th-primary" data-lnu="watched">Watched</button>
              <button type="button" class="th-secondary" data-lnu="random">Random</button>
              <button type="button" class="th-ghost" data-lnu="remove">Remove</button>
            </div>
          </div>
        </div>`;
      const posterEl = el.querySelector('.library-next-poster');
      if (posterEl) {
        posterEl.style.cursor = 'pointer';
        posterEl.onclick = () => openModal(item, { sourceEl: posterEl }).catch(() => {});
      }
      const playNext = el.querySelector('[data-lnu="play"]');
      if (playNext) playNext.onclick = (e) => {
        e.stopPropagation();
        if (typeof playOnRoku === "function") playOnRoku(item, playNext);
      };
      el.querySelector('[data-lnu="watched"]').onclick = () => markWatchedFromToWatch(item.id, mediaType);
      el.querySelector('[data-lnu="random"]').onclick = () => pickRandomToWatch();
      el.querySelector('[data-lnu="remove"]').onclick = () => removeFromToWatch(item.id, mediaType);
      // WTW filled once with the full To Watch list in renderToWatch (after both hero + rows exist).
    }

    function renderToWatch() {
      const c = document.getElementById('to-watch-content');
      if (!c) return;
      if (!toWatchList.length) {
        renderLibraryNextUp(null);
        c.innerHTML = `<div class="empty-state lib-empty">
          <span class="empty-state-icon">🎬</span>
          <div class="text-sm font-medium text-zinc-200">Nothing queued yet</div>
          <div class="text-xs text-zinc-500 mt-1 max-w-xs mx-auto">Pick Tonight’s title or browse the catalog.</div>
          <div class="flex justify-center gap-2 mt-4 flex-wrap">
            <button type="button" onclick="switchMainTab('foryou')" class="text-xs px-4 py-2 rounded-full bg-emerald-700 text-white font-semibold">For You</button>
            <button type="button" onclick="switchMainTab('browse')" class="text-xs px-4 py-2 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-200">Browse</button>
          </div>
        </div>`;
        return;
      }
      // Filter + sort across the WHOLE queue, then cap for rendering. Each rendered
      // row is addressed by item id + media type (not array index), so it stays
      // correct after sorting/searching and after concurrent swipe/click actions.
      const view = applyLibraryView(toWatchList);
      if (!view.length) {
        renderLibraryNextUp(null);
        c.innerHTML = `<div class="empty-state col-span-full"><span class="empty-state-icon">🔍</span><div class="text-sm font-medium text-zinc-400">No matches in your queue</div></div>`;
        return;
      }
      // Next-up hero uses the first item in native queue order (not search-filtered),
      // so "what's next" stays stable while browsing the list.
      renderLibraryNextUp(toWatchList[0]);
      const shown = view.slice(0, LIBRARY_DISPLAY_CAP);
      let html = '';
      shown.forEach(item => {
        const mediaType = item._mediaType || 'movie';
        const year = (item.release_date || '').slice(0,4);
        const topGenre = (item.genre_ids && item.genre_ids.length) ? (GENRES.find(g=>g.id===item.genre_ids[0])?.name || '') : '';
        const itemTitleSafe = escapeHtml(item.title || item.name || 'Untitled');
        const posterImg = item.poster_path
          ? `<img src="https://image.tmdb.org/t/p/w342${item.poster_path}" loading="lazy" alt="${itemTitleSafe} poster" style="width:100%;height:100%;object-fit:cover;display:block;">`
          : `🎬`;
        const itemTitle = item.title || item.name || '';
        const imdbSearchUrl = `https://www.imdb.com/find/?q=${encodeURIComponent(itemTitle + (year ? ' ' + year : ''))}&s=tt&ttype=ft`;
        const rtSearchUrl = rtUrl(itemTitle, mediaType);
        html += `<div class="library-item library-item-v2 library-card" data-id="${item.id}" data-media-type="${mediaType}" style="position:relative;">
          <button onclick="removeFromToWatch(${item.id}, '${mediaType}')" aria-label="Remove ${itemTitleSafe} from To Watch" title="Remove from To Watch" style="position:absolute;top:7px;right:8px;width:18px;height:18px;font-size:11px;line-height:1;background:rgba(39,39,42,0.85);border:1px solid #3f3f46;border-radius:50%;color:#f87171;display:flex;align-items:center;justify-content:center;z-index:1;">×</button>
          <div class="lib-poster">${posterImg}</div>
          <div class="lib-body flex-1">
            <div class="lib-title" style="padding-right:18px;">${itemTitleSafe}</div>
            <div class="lib-meta">
              ${year ? `<span class="text-[10px] text-zinc-500">${year}</span>` : ''}
              ${topGenre ? `<span class="library-genre-tag">${topGenre}</span>` : ''}
            </div>
            ${typeof wtwBlockHtml === 'function' ? wtwBlockHtml(item.id, mediaType, { compact: true }) : ''}
            <div class="lib-actions">
              <button type="button" class="roku-play-btn" onclick="event.stopPropagation(); playOnRokuFromQueue(${item.id}, '${mediaType}', this)">Play</button>
              <button onclick="markWatchedFromToWatch(${item.id}, '${mediaType}')" class="bg-emerald-900 border border-emerald-700/50 text-emerald-300">Watched</button>
              <button id="tw-trailer-${item.id}" class="border border-zinc-700 text-zinc-600 hidden">▶</button>
              <button onclick="passFromToWatch(${item.id}, '${mediaType}')" class="border border-zinc-700 text-zinc-300" title="Pass">Pass</button>
            </div>
            <div class="lib-external-links">
              <a href="${imdbSearchUrl}" target="_blank" rel="noopener" title="Find on IMDb" aria-label="Find ${itemTitleSafe} on IMDb" class="bg-[#f5c518] text-black">IMDb</a>
              <a href="${rtSearchUrl}" target="_blank" rel="noopener" title="Find on Rotten Tomatoes" aria-label="Find ${itemTitleSafe} on Rotten Tomatoes" class="bg-[#fa320a] text-white">RT</a>
            </div>
          </div>
        </div>`;
      });
      html += libraryMoreFooter(toWatchList.length, shown.length);
      c.innerHTML = html;
      // Include Next-up title so both hero + list row get providers in one fill pass
      // (avoids a second fill aborting the first mid-flight).
      const wtwTargets = [...shown];
      if (toWatchList[0] && !wtwTargets.some(x => x.id === toWatchList[0].id
          && (x._mediaType || 'movie') === (toWatchList[0]._mediaType || 'movie'))) {
        wtwTargets.unshift(toWatchList[0]);
      }
      if (typeof fillWtwForItems === 'function') {
        // Defer one frame so the DOM ids from innerHTML are queryable everywhere
        requestAnimationFrame(() => fillWtwForItems(wtwTargets, { compact: true }));
      }

      // Async: fetch trailers for each visible To Watch item and show button if found
      shown.forEach(item => {
        const mediaPath = (item._mediaType || 'movie') === 'tv' ? 'tv' : 'movie';
        apiFetch(`/api/tmdb/3/${mediaPath}/${item.id}/videos`).then(vdata => {
          const trailer = (vdata?.results || []).find(v => v.site === 'YouTube' && v.type === 'Trailer') ||
                          (vdata?.results || []).find(v => v.site === 'YouTube');
          if (trailer) {
            const btn = document.getElementById(`tw-trailer-${item.id}`);
            if (btn) {
              btn.classList.remove('hidden', 'text-zinc-600');
              btn.classList.add('text-red-400');
              btn.onclick = (e) => { e.stopPropagation(); window.open(`https://www.youtube.com/watch?v=${trailer.key}`, '_blank', 'noopener'); };
            }
          }
        }).catch(() => {});
      });

      // Make poster area clickable to open detail modal
      const toWatchRows = c.querySelectorAll('.library-item');
      shown.forEach((item, i) => {
        if (i >= toWatchRows.length) return;
        const posterEl = toWatchRows[i].querySelector('.lib-poster');
        if (posterEl && item) {
          posterEl.style.cursor = 'pointer';
          posterEl.title = 'View details';
          posterEl.onclick = (e) => {
            if (e.target.closest('a')) return; // let the IMDb/RT badge links navigate instead of opening the modal
            e.stopPropagation();
            openModal(item, { sourceEl: posterEl }).catch(()=>{});
          };
        }
      });

      // Swipe gestures on mobile
      setupSwipeActions(c, 'towatch');
    }

    let activeRatingPromptCleanup = null;

    function closeActiveRatingPrompt() {
      if (typeof activeRatingPromptCleanup === 'function') activeRatingPromptCleanup();
    }

    function openInlineRatingPrompt(anchor, item, onRated, options = {}) {
      if (!anchor || !item) return;
      closeActiveRatingPrompt();

      const title = item.title || item.name || 'this title';
      const useSheet = !!options.sheet
        || !!(anchor && anchor.classList && anchor.classList.contains('rec-card'))
        || !!(anchor && anchor.closest && anchor.closest('.rec-card'))
        || !!(anchor && anchor.id === 'tonight-hero');

      // Rate sheet near the card, always fully inside the viewport (under sticky nav).
      if (useSheet) {
        const backdrop = document.createElement('div');
        backdrop.className = 'rate-sheet-backdrop rate-sheet-enter rate-sheet-near';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-label', `Rate ${title}`);

        const sheet = document.createElement('div');
        sheet.className = 'rate-sheet rate-sheet-anchored';
        sheet.innerHTML = `
          <div class="rate-sheet-title">How was it?</div>
          <div class="rate-sheet-sub">Rate <strong style="color:#e4e4e7">${escapeHtml(title)}</strong>. A 3 teaches the engine more than another 5.</div>
          <div class="rate-sheet-stars" role="group" aria-label="Star rating"></div>
          <button type="button" class="rate-sheet-dislike">Dislike</button>
          <button type="button" class="rate-sheet-skip">Skip rating</button>`;

        const stars = sheet.querySelector('.rate-sheet-stars');
        let hoverRating = 0;
        const starButtons = [];

        const onViewportChange = () => positionSheetNearAnchor();

        const cleanup = () => {
          window.removeEventListener('resize', onViewportChange);
          window.removeEventListener('scroll', onViewportChange, true);
          backdrop.classList.add('rate-sheet-exit');
          setTimeout(() => {
            backdrop.remove();
            document.removeEventListener('keydown', onKey, true);
            if (activeRatingPromptCleanup === cleanup) activeRatingPromptCleanup = null;
          }, prefersReducedMotion && prefersReducedMotion() ? 0 : 180);
        };

        function positionSheetNearAnchor() {
          const rect = (anchor && anchor.getBoundingClientRect)
            ? anchor.getBoundingClientRect()
            : { left: window.innerWidth / 2, top: window.innerHeight / 2, width: 0, height: 0, bottom: window.innerHeight / 2 };
          const pad = 10;
          const sticky = document.getElementById('sticky-nav');
          const topSafe = Math.max(pad, sticky ? Math.ceil(sticky.getBoundingClientRect().bottom) + 8 : 64);
          const bottomSafe = window.innerHeight - pad;
          const availH = Math.max(160, bottomSafe - topSafe);
          const sheetW = Math.min(320, window.innerWidth - pad * 2);

          sheet.style.width = sheetW + 'px';
          sheet.style.maxHeight = availH + 'px';
          sheet.style.overflowY = 'auto';

          // Force layout so offsetHeight is real
          void sheet.offsetHeight;
          const sheetH = Math.min(sheet.offsetHeight || 220, availH);
          const gap = 10;

          // 1) Prefer below card  2) else above  3) else pin in safe band
          let top = rect.bottom + gap;
          if (top + sheetH > bottomSafe) top = rect.top - sheetH - gap;
          if (top < topSafe || top + sheetH > bottomSafe) {
            // Center vertically in the safe area so full sheet is always visible
            top = topSafe + Math.max(0, (availH - sheetH) / 2);
          }
          top = Math.max(topSafe, Math.min(top, bottomSafe - sheetH));

          let left = rect.left + rect.width / 2 - sheetW / 2;
          left = Math.max(pad, Math.min(left, window.innerWidth - sheetW - pad));

          sheet.style.left = Math.round(left) + 'px';
          sheet.style.top = Math.round(top) + 'px';
        }

        const paintStars = (filled) => {
          starButtons.forEach((b, i) => {
            const on = i < filled;
            b.classList.toggle('star-on', on);
            b.classList.toggle('star-off', !on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
          });
        };

        const onKey = (ev) => {
          if (ev.key === 'Escape') { cleanup(); return; }
          if (ev.key >= '1' && ev.key <= '5') {
            ev.preventDefault();
            const b = starButtons[Number(ev.key) - 1];
            if (b) b.click();
            return;
          }
          if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
            ev.preventDefault();
            const cur = hoverRating || 0;
            hoverRating = ev.key === 'ArrowRight' ? Math.min(5, cur + 1) : Math.max(1, cur - 1);
            paintStars(hoverRating);
            return;
          }
          if (ev.key === 'Enter' && hoverRating > 0) {
            ev.preventDefault();
            const b = starButtons[hoverRating - 1];
            if (b) b.click();
          }
        };

        for (let r = 1; r <= 5; r++) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'rate-star-btn star-off';
          b.innerHTML = '<span class="rate-star-glyph" aria-hidden="true">★</span><span class="rate-star-num">' + r + '</span>';
          b.setAttribute('aria-label', `Rate ${r} stars`);
          b.dataset.rating = String(r);
          b.onmouseenter = () => { hoverRating = r; paintStars(r); };
          b.onfocus = () => { hoverRating = r; paintStars(r); };
          b.onclick = (ev) => {
            ev.stopImmediatePropagation();
            paintStars(r);
            b.classList.add('rate-star-pop');
            stars.classList.add('rate-stars-commit');
            if (r === 5) {
              stars.classList.add('rate-stars-five');
              try { if (navigator.vibrate) navigator.vibrate([8, 30, 8]); } catch (_) {}
            } else {
              try { if (navigator.vibrate) navigator.vibrate(6); } catch (_) {}
            }
            const delay = (typeof prefersReducedMotion === 'function' && prefersReducedMotion()) ? 0 : 280;
            setTimeout(() => {
              cleanup();
              onRated(r);
            }, delay);
          };
          starButtons.push(b);
          stars.appendChild(b);
        }
        stars.onmouseleave = () => { hoverRating = 0; paintStars(0); };

        sheet.querySelector('.rate-sheet-skip').onclick = (ev) => {
          ev.stopImmediatePropagation();
          cleanup();
          onRated(null);
        };
        const dislikeSheetBtn = sheet.querySelector('.rate-sheet-dislike');
        if (dislikeSheetBtn) dislikeSheetBtn.onclick = (ev) => {
          ev.stopImmediatePropagation();
          cleanup();
          if (typeof addToDisliked === 'function') addToDisliked(item);
        };
        backdrop.onclick = (ev) => { if (ev.target === backdrop) cleanup(); };
        sheet.addEventListener('click', ev => ev.stopPropagation());
        backdrop.appendChild(sheet);
        document.body.appendChild(backdrop);

        positionSheetNearAnchor();
        requestAnimationFrame(() => {
          positionSheetNearAnchor();
          backdrop.classList.add('rate-sheet-in');
          requestAnimationFrame(positionSheetNearAnchor);
        });
        window.addEventListener('resize', onViewportChange);
        window.addEventListener('scroll', onViewportChange, true);

        activeRatingPromptCleanup = cleanup;
        document.addEventListener('keydown', onKey, true);
        return;
      }

      const hiddenButtons = options.hideButtons || [];
      hiddenButtons.forEach(b => { if (b) b.style.display = 'none'; });

      const libraryRow = anchor.closest('.library-item');
      const curatorRow = anchor.closest('.curator-pick-row');
      const browseCard = anchor.closest('.movie-card-v2');
      const overlayHost = libraryRow || curatorRow || browseCard;

      const rateBar = document.createElement('div');
      rateBar.className = 'inline-rating-bar';
      if (curatorRow) {
        // Full-cover overlay over the compact Curator pick card — replaces the
        // row content with a clean row of 5 even star buttons (matches To Watch).
        rateBar.style.cssText = 'position:absolute;inset:0;z-index:20;display:flex;gap:4px;align-items:center;padding:6px 8px;background:rgba(10,8,14,0.96);border:1px solid rgba(245,158,11,0.3);border-radius:14px;';
      } else if (browseCard) {
        // Full-width bar across the bottom of the Browse card so the 5 stars are
        // large and evenly spaced instead of cramped into the narrow text column.
        rateBar.style.cssText = 'position:absolute;left:0;right:0;bottom:0;z-index:20;display:flex;gap:8px;align-items:center;padding:12px 16px;background:rgba(10,8,14,0.97);border-top:1px solid rgba(245,158,11,0.3);border-radius:0 0 24px 24px;';
      } else if (libraryRow) {
        // Absolute overlay at bottom of row — does not push poster or expand height
        rateBar.style.cssText = 'position:absolute;bottom:0;left:0;right:0;z-index:20;display:flex;gap:4px;align-items:center;padding:4px 6px;background:rgba(10,8,14,0.93);border-top:1px solid rgba(245,158,11,0.25);border-radius:0 0 8px 8px;';
      } else {
        rateBar.style.cssText = 'display:flex;gap:4px;align-items:center;width:100%;margin-top:6px;flex-wrap:nowrap;';
      }
      rateBar.addEventListener('pointerdown', ev => ev.stopPropagation());
      rateBar.addEventListener('click', ev => ev.stopPropagation());

      const cleanup = () => {
        rateBar.remove();
        hiddenButtons.forEach(b => { if (b) b.style.display = ''; });
        document.removeEventListener('pointerdown', outsideHandler, true);
        if (activeRatingPromptCleanup === cleanup) activeRatingPromptCleanup = null;
        if (overlayHost) { overlayHost.style.position = ''; overlayHost.style.overflow = ''; }
      };

      const outsideHandler = ev => {
        if (!rateBar.contains(ev.target)) cleanup();
      };

      for (let r = 1; r <= 5; r++) {
        const b = document.createElement('button');
        b.textContent = r + '★';
        b.className = 'flex-1 rounded-lg bg-amber-500/20 hover:bg-amber-500 active:bg-amber-400 text-amber-300 hover:text-white border border-amber-500/30 font-semibold transition-colors';
        b.style.cssText = 'min-height:0 !important; font-size:13px !important; line-height:1.4; padding:4px 2px !important; min-width:0;';
        b.onclick = ev => {
          ev.stopImmediatePropagation();
          cleanup();
          onRated(r);
        };
        rateBar.appendChild(b);
      }

      if (overlayHost) {
        // Mount on the row itself so absolute positioning works correctly
        overlayHost.style.position = 'relative';
        overlayHost.style.overflow = 'visible';
        overlayHost.appendChild(rateBar);
      } else {
        anchor.appendChild(rateBar);
      }
      activeRatingPromptCleanup = cleanup;

      setTimeout(() => document.addEventListener('pointerdown', outsideHandler, true), 0);
    }

    function markWatchedFromToWatch(id, mediaType = 'movie') {
      const item = toWatchList.find(x => x.id === id && (x._mediaType || 'movie') === mediaType);
      if (!item) return;
      const container = document.getElementById('to-watch-content');
      // Look up the row by item id (not DOM position or array index) — works
      // correctly regardless of search/sort order or concurrent list mutation.
      const row = container ? container.querySelector(`[data-id="${id}"][data-media-type="${mediaType}"]`) : null;
      openInlineRatingPrompt(row || document.getElementById('library-next-up') || document.body, item, r => {
        addToWatched(item, r);
        if (row) row.style.opacity = '0.4';
      }, { sheet: true });
    }
    function dislikeFromToWatch(id, mediaType = 'movie') {
      const item = toWatchList.find(x => x.id === id && (x._mediaType || 'movie') === mediaType);
      if (!item) return;
      addToDisliked(item);
    }

    function passFromToWatch(id, mediaType = 'movie') {
      const item = toWatchList.find(x => x.id === id && (x._mediaType || 'movie') === mediaType);
      if (!item) return;
      if (typeof addToNotInterested === 'function') addToNotInterested(item);
    }

    function renderWatched() {
      const c = document.getElementById('watched-content');
      if (!c) return;
      if (!watchedList.length) {
        c.innerHTML = `<div class="empty-state lib-empty">
          <span class="empty-state-icon">👁</span>
          <div class="text-sm font-medium text-zinc-400">No watched titles yet</div>
          <div class="text-xs text-zinc-600 mt-1 max-w-xs mx-auto">Rate films as you watch — this powers For You. Or import a Letterboxd CSV to skip the grind.</div>
          <div class="flex justify-center gap-2 mt-4 flex-wrap">
            <button type="button" onclick="showSettings('data')" class="text-xs px-4 py-2 rounded-full bg-emerald-700 hover:bg-emerald-600 text-white font-semibold">Import Letterboxd</button>
            <button type="button" onclick="switchMainTab('foryou')" class="text-xs px-4 py-2 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-200">Rate starters</button>
          </div>
        </div>`;
        return;
      }
      const view = applyLibraryView(watchedList);
      if (!view.length) {
        c.innerHTML = `<div class="empty-state col-span-full"><span class="empty-state-icon">🔍</span><div class="text-sm font-medium text-zinc-400">No matches in your watched library</div></div>`;
        return;
      }
      const shown = view.slice(0, LIBRARY_DISPLAY_CAP);
      let html = '';
      shown.forEach((item) => {
        const year = (item.release_date || '').slice(0,4);
        const wGenre = (item.genre_ids && item.genre_ids.length) ? (GENRES.find(g=>g.id===item.genre_ids[0])?.name || '') : '';
        const itemTitleSafe = escapeHtml(item.title || item.name || 'Untitled');
        const posterImg = item.poster_path
          ? `<img src="https://image.tmdb.org/t/p/w342${item.poster_path}" loading="lazy" alt="${itemTitleSafe} poster" style="width:100%;height:100%;object-fit:cover;display:block;">`
          : `🎬`;
        const starCount = clampStarRating(item.rating); // never let a bad stored value throw in repeat()
        const stars = starCount ? `<span class="library-rating text-[10px]">${'★'.repeat(starCount)}${'☆'.repeat(5 - starCount)}</span>` : '';
        html += `<div class="library-item library-item-v2 library-card" data-id="${item.id}" data-media-type="${item._mediaType || 'movie'}">
          <div class="lib-poster">${posterImg}</div>
          <div class="lib-body flex-1">
            <div class="lib-title">${itemTitleSafe}</div>
            <div class="lib-meta">
              ${year ? `<span class="text-[10px] text-zinc-500">${year}</span>` : ''}
              ${wGenre ? `<span class="library-genre-tag">${wGenre}</span>` : ''}
              ${stars}
            </div>
            ${typeof wtwBlockHtml === 'function' ? wtwBlockHtml(item.id, item._mediaType || 'movie', { compact: true }) : ''}
            <div class="lib-actions">
              <button onclick="removeFromWatched(${item.id}, '${item._mediaType}')" class="text-red-400 border border-zinc-700" aria-label="Remove ${itemTitleSafe} from Watched" title="Remove from Watched">×</button>
            </div>
          </div>
        </div>`;
      });
      html += libraryMoreFooter(watchedList.length, shown.length);
      c.innerHTML = html;
      if (typeof fillWtwForItems === 'function') fillWtwForItems(shown, { compact: true });

      // Make poster area clickable to open detail modal
      const watchedRows = c.querySelectorAll('.library-item');
      shown.forEach((item, i) => {
        if (i >= watchedRows.length) return;
        const posterEl = watchedRows[i].querySelector('.lib-poster');
        if (posterEl && item) {
          posterEl.style.cursor = 'pointer';
          posterEl.title = 'View details';
          posterEl.onclick = (e) => { e.stopPropagation(); openModal(item, { sourceEl: posterEl }).catch(()=>{}); };
        }
      });

      // Swipe gestures on mobile
      setupSwipeActions(c, 'watched');
    }

    function renderDisliked() {
      const c = document.getElementById('disliked-content');
      if (!c) return;
      if (!dislikedList.length) { c.innerHTML = `<div class="empty-state"><span class="empty-state-icon">👎</span><div class="text-sm font-medium text-zinc-400">Nothing disliked yet</div><div class="text-xs text-zinc-600 mt-1">Disliked titles are excluded from recommendations.</div></div>`; return; }
      const view = applyLibraryView(dislikedList);
      if (!view.length) {
        c.innerHTML = `<div class="empty-state col-span-full"><span class="empty-state-icon">🔍</span><div class="text-sm font-medium text-zinc-400">No matches in your disliked list</div></div>`;
        return;
      }
      const shown = view.slice(0, LIBRARY_DISPLAY_CAP);
      let html = '';
      shown.forEach((item) => {
        const displayTitle = escapeHtml(item.title || item.name || item.original_title || item.original_name || 'Unknown Title');
        const year = (item.release_date || item.first_air_date || '').slice(0,4);
        const topGenre = (item.genre_ids && item.genre_ids.length) ? (GENRES.find(g=>g.id===item.genre_ids[0])?.name || '') : '';
        const posterImg = item.poster_path
          ? `<img src="https://image.tmdb.org/t/p/w342${item.poster_path}" loading="lazy" alt="${displayTitle} poster" style="width:100%;height:100%;object-fit:cover;display:block;">`
          : `🎬`;
        html += `<div class="library-item library-item-v2 library-card" data-id="${item.id}" data-media-type="${item._mediaType || 'movie'}">
          <div class="lib-poster">${posterImg}</div>
          <div class="lib-body flex-1">
            <div class="lib-title">${displayTitle}</div>
            <div class="lib-meta">
              ${year ? `<span class="text-[10px] text-zinc-500">${year}</span>` : ''}
              ${topGenre ? `<span class="library-genre-tag">${topGenre}</span>` : ''}
            </div>
            <div class="lib-actions">
              <button onclick="removeFromDisliked(${item.id}, '${item._mediaType || 'movie'}')" class="text-red-400 border border-zinc-700" title="Remove from disliked" aria-label="Remove ${displayTitle} from Disliked">×</button>
            </div>
          </div>
        </div>`;
      });
      html += libraryMoreFooter(dislikedList.length, shown.length);
      c.innerHTML = html;

      // Make poster area clickable to open detail modal
      const dislikedRows = c.querySelectorAll('.library-item');
      shown.forEach((item, i) => {
        if (i >= dislikedRows.length) return;
        const posterEl = dislikedRows[i].querySelector('.lib-poster');
        if (posterEl && item) {
          posterEl.style.cursor = 'pointer';
          posterEl.title = 'View details';
          posterEl.onclick = (e) => { e.stopPropagation(); openModal(item, { sourceEl: posterEl }).catch(()=>{}); };
        }
      });

      // Swipe gestures on mobile
      setupSwipeActions(c, 'disliked');
    }

    function renderNotInterested() {
      const c = document.getElementById('notinterested-content');
      if (!c) return;
      if (!notInterestedList.length) {
        c.innerHTML = `<div class="empty-state"><span class="empty-state-icon">🚫</span><div class="text-sm font-medium text-zinc-400">Nothing passed yet</div><div class="text-xs text-zinc-600 mt-1">Pass hides a title and ranks films like it lower.</div></div>`;
        return;
      }
      const view = applyLibraryView(notInterestedList);
      if (!view.length) {
        c.innerHTML = `<div class="empty-state col-span-full"><span class="empty-state-icon">🔍</span><div class="text-sm font-medium text-zinc-400">No matches in your hidden list</div></div>`;
        return;
      }
      const shown = view.slice(0, LIBRARY_DISPLAY_CAP);
      let html = '';
      shown.forEach((item, idx) => {
        const displayTitle = escapeHtml(item.title || item.name || item.original_title || 'Unknown Title');
        const year = (item.release_date || item.first_air_date || '').slice(0, 4);
        const topGenre = (item.genre_ids && item.genre_ids.length) ? (GENRES.find(g => g.id === item.genre_ids[0])?.name || '') : '';
        const posterImg = item.poster_path
          ? `<img src="https://image.tmdb.org/t/p/w342${item.poster_path}" loading="lazy" alt="${displayTitle} poster" style="width:100%;height:100%;object-fit:cover;display:block;">`
          : `🎬`;
        html += `<div class="library-item library-item-v2 library-card" data-ni-idx="${idx}">
          <div class="lib-poster">${posterImg}</div>
          <div class="lib-body flex-1">
            <div class="lib-title">${displayTitle}</div>
            <div class="lib-meta">
              ${year ? `<span class="text-[10px] text-zinc-500">${year}</span>` : ''}
              ${topGenre ? `<span class="library-genre-tag">${topGenre}</span>` : ''}
            </div>
            <div class="lib-actions">
              <button onclick="removeFromNotInterested(${item.id}, '${item._mediaType || 'movie'}')" class="text-zinc-400 border border-zinc-700" title="Unhide">× Unhide</button>
            </div>
          </div>
        </div>`;
      });
      html += libraryMoreFooter(notInterestedList.length, shown.length);
      c.innerHTML = html;
    }

    // Migrate old disliked entries missing title/poster — re-fetch from TMDB silently
    async function migrateDislikedData() {
      const needsMigration = dislikedList.filter(d => !d.title && !d.name);
      if (!needsMigration.length) return;
      let changed = false;
      for (const item of needsMigration) {
        if (!item.id) continue;
        try {
          const mediaType = item._mediaType || 'movie';
          const data = await apiFetch(`/api/tmdb/3/${mediaType}/${item.id}?language=en-US`);
          if (data && (data.title || data.name)) {
            item.title = data.title || data.name;
            item.name = data.name || data.title;
            item.poster_path = item.poster_path || data.poster_path;
            item.release_date = item.release_date || data.release_date || data.first_air_date;
            item.vote_average = item.vote_average || data.vote_average;
            item.genre_ids = item.genre_ids && item.genre_ids.length ? item.genre_ids : (data.genre_ids || (data.genres || []).map(g=>g.id));
            changed = true;
          }
        } catch(e) { /* silent */ }
      }
      if (changed) {
        saveDisliked();
        renderDisliked();
      }
    }

    // Basic pull-to-refresh for personal lists area (mobile)
    function setupPullToRefresh() {
      const content = document.getElementById('personal-content');
      const bar = document.getElementById('personal-tabs-bar');
      if (!content || !bar) return;
      let startY = 0;
      let pulling = false;
      bar.addEventListener('touchstart', (e) => {
        if (content.scrollTop > 5) return;
        startY = e.touches[0].clientY;
        pulling = true;
      }, {passive: true});
      bar.addEventListener('touchmove', (e) => {
        if (!pulling) return;
        const dy = e.touches[0].clientY - startY;
        if (dy > 60) {
          content.style.transition = 'none';
          content.style.transform = `translateY(${Math.min(dy-60, 40)}px)`;
        }
      }, {passive: true});
      bar.addEventListener('touchend', () => {
        if (!pulling) return;
        pulling = false;
        const wasPulled = content.style.transform && parseFloat(content.style.transform) > 20;
        content.style.transition = 'transform 0.2s ease';
        content.style.transform = '';
        if (wasPulled) {
          updateAllLibraryRenders();
          showToast('Lists refreshed');
          recomputeRecommendations();
        }
      });
    }

    function pickRandomToWatch() {
      if (!toWatchList.length) { alert('To Watch is empty.'); return; }
      const pick = toWatchList[Math.floor(Math.random()*toWatchList.length)];
      // show in modal or just toast + detail if possible
      openModal(pick).catch(()=>{});
    }

    function updateAllLibraryRenders() {
      updateLibraryCounts();
      renderToWatch();
      renderWatched();
      renderDisliked();
      renderNotInterested();
      // Migrate any old disliked entries missing title/poster
      setTimeout(() => migrateDislikedData().catch(()=>{}), 1500);
      try { renderWatchlist(); } catch(e){}
      applyListsCollapse();
    }

    // Master collapse for all three personal list panes (To Watch / Watched / Disliked).
    // Persisted so it remembers across reloads. Single toggle for all at once.
    let listsCollapsed = Store.getItem('horror_roki_lists_collapsed') === 'true';

    function toggleAllLists() {
      listsCollapsed = !listsCollapsed;
      Store.setItem('horror_roki_lists_collapsed', listsCollapsed);
      applyListsCollapse();
    }

    function applyListsCollapse() {
      const wrapper = document.getElementById('personal-content');
      const btn = document.getElementById('lists-toggle');
      const bar = document.getElementById('personal-tabs-bar');
      if (wrapper) {
        wrapper.style.display = listsCollapsed ? 'none' : '';
      }
      if (btn) {
        btn.textContent = listsCollapsed ? '▸' : '▾';
        btn.title = listsCollapsed ? 'Show all lists' : 'Hide all lists';
      }
      if (bar) {
        if (listsCollapsed) bar.classList.add('rounded-b-2xl');
        else bar.classList.remove('rounded-b-2xl');
      }
    }

    // Simple tabs for top personal (To Watch etc moved to top)
    function switchPersonalTab(tab) {
      // Clear the search box when switching lists so each tab starts unfiltered.
      const searchEl = document.getElementById('library-search');
      if (searchEl && searchEl.value) { searchEl.value = ''; librarySearch = ''; }
      document.querySelectorAll('.personal-pane').forEach(p => p.classList.add('hidden'));
      document.querySelectorAll('.personal-tab').forEach(b => b.classList.remove('active'));
      const pane = document.getElementById('pane-' + tab);
      if (pane) {
        pane.classList.remove('hidden');
        pane.style.animation = 'none';
        pane.offsetHeight; // reflow
        pane.style.animation = '';
      }
      const btn = document.getElementById('tab-' + tab);
      if (btn) btn.classList.add('active');

      // Re-apply swipes for the newly visible pane
      setTimeout(() => {
        const activePane = document.querySelector('.personal-pane:not(.hidden)');
        if (activePane) {
          const content = activePane.querySelector('#to-watch-content, #watched-content, #disliked-content');
          if (content) {
            const type = activePane.id.includes('towatch') ? 'towatch' : activePane.id.includes('watched') ? 'watched' : 'disliked';
            setupSwipeActions(content, type);
          }
        }
      }, 50);
    }


