/**
 * AniClips - My Clip Board (IndexedDB Store + Bookmark Board Picker UI)
 * Zero-dependency local persistence for Boards, Bookmarks, and Download History.
 * Encryption keys are NOT stored here; they are returned live from POST /api/clips/resolve.
 */
(function () {
    'use strict';

    const DB_NAME = 'aniclips_clipboard';
    const DB_VERSION = 1;
    const DEFAULT_BOARD_ID = 'general';
    const DEFAULT_BOARD_NAME = 'General';
    const MAX_CLIPS_PER_BOARD = 200;
    const MAX_BOARD_NAME_LEN = 50;
    const MAX_RESOLVE_BATCH = 200;

    let dbPromise = null;
    let activePickerEl = null;
    let activeBoardCtxMenu = null;
    const coverBlobCache = new Map(); // clip_id -> decrypted thumbnail URL (in-memory session cache)
    const coverKeyCache = new Map();  // "malId-epNum" -> { key: CryptoKey, ivSeed: Uint8Array }
    const episodeAudioCache = new Map(); // "slug:ep" -> formatted audio label string
    const DEFAULT_API_URL = 'https://api.aniclips.site/api';

    function getSourcePage() {
        const p = (window.location.pathname || '').toLowerCase();
        if (p.includes('my-clipboard')) return 'my-clipboard';
        if (p.includes('anime')) return 'anime';
        return p.replace(/^\/|\.html$/g, '') || 'home';
    }

    function trackGA(eventName, params = {}) {
        if (typeof window.gtag !== 'function') return;
        try {
            window.gtag('event', eventName, {
                source_page: getSourcePage(),
                ...params
            });
        } catch (_) {}
    }

    // --- IndexedDB Init ---

    function openDB() {
        if (dbPromise) return dbPromise;

        dbPromise = new Promise((resolve, reject) => {
            if (!window.indexedDB) {
                return reject(new Error('IndexedDB is not supported in this browser.'));
            }

            const req = window.indexedDB.open(DB_NAME, DB_VERSION);

            req.onupgradeneeded = (event) => {
                const db = event.target.result;

                if (!db.objectStoreNames.contains('boards')) {
                    const boardStore = db.createObjectStore('boards', { keyPath: 'id' });
                    boardStore.createIndex('created_at', 'created_at', { unique: false });
                    boardStore.put({
                        id: DEFAULT_BOARD_ID,
                        name: DEFAULT_BOARD_NAME,
                        is_default: true,
                        created_at: Date.now()
                    });
                }

                if (!db.objectStoreNames.contains('board_items')) {
                    const itemStore = db.createObjectStore('board_items', { keyPath: ['board_id', 'clip_id'] });
                    itemStore.createIndex('board_id', 'board_id', { unique: false });
                    itemStore.createIndex('clip_id', 'clip_id', { unique: false });
                    itemStore.createIndex('added_at', 'added_at', { unique: false });
                }

                if (!db.objectStoreNames.contains('download_history')) {
                    const histStore = db.createObjectStore('download_history', { keyPath: 'id', autoIncrement: true });
                    histStore.createIndex('downloaded_at', 'downloaded_at', { unique: false });
                }
            };

            req.onsuccess = (event) => {
                const db = event.target.result;
                // Ensure General board always exists even if DB was partially altered
                const tx = db.transaction('boards', 'readwrite');
                const store = tx.objectStore('boards');
                const checkReq = store.get(DEFAULT_BOARD_ID);
                checkReq.onsuccess = () => {
                    if (!checkReq.result) {
                        store.put({
                            id: DEFAULT_BOARD_ID,
                            name: DEFAULT_BOARD_NAME,
                            is_default: true,
                            created_at: 0
                        });
                    }
                };
                tx.oncomplete = () => resolve(db);
                tx.onerror = () => resolve(db);
            };

            req.onerror = () => {
                dbPromise = null;
                reject(req.error || new Error('Failed to open IndexedDB.'));
            };
        });

        return dbPromise;
    }

    function reqToPromise(request) {
        return new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    function txDone(tx) {
        return new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
    }

    function generateBoardId() {
        return 'b_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
    }

    // --- Board CRUD ---

    async function getBoards() {
        const db = await openDB();
        const tx = db.transaction('boards', 'readonly');
        const boards = await reqToPromise(tx.objectStore('boards').getAll());
        return boards.sort((a, b) => {
            if (a.is_default && !b.is_default) return -1;
            if (!a.is_default && b.is_default) return 1;
            return (a.created_at || 0) - (b.created_at || 0);
        });
    }

    async function getBoardCounts() {
        const db = await openDB();
        const tx = db.transaction('board_items', 'readonly');
        const items = await reqToPromise(tx.objectStore('board_items').getAll());
        const counts = {};
        for (const item of items) {
            counts[item.board_id] = (counts[item.board_id] || 0) + 1;
        }
        return counts;
    }

    async function createBoard(name) {
        const clean = String(name || '').trim().slice(0, MAX_BOARD_NAME_LEN);
        if (!clean) {
            const err = new Error('Please enter a board name.');
            err.code = 'INVALID_NAME';
            throw err;
        }

        const existing = await getBoards();
        const duplicate = existing.find(b => b.name.toLowerCase() === clean.toLowerCase());
        if (duplicate) {
            const err = new Error('A board with that name already exists.');
            err.code = 'DUPLICATE_NAME';
            throw err;
        }

        const board = {
            id: generateBoardId(),
            name: clean,
            is_default: false,
            created_at: Date.now()
        };

        const db = await openDB();
        const tx = db.transaction('boards', 'readwrite');
        tx.objectStore('boards').add(board);
        await txDone(tx);
        trackGA('clipboard_board_create', { board_id: board.id, board_name: board.name });
        return board;
    }

    async function renameBoard(boardId, newName) {
        const clean = String(newName || '').trim().slice(0, MAX_BOARD_NAME_LEN);
        if (!clean) {
            const err = new Error('Please enter a board name.');
            err.code = 'INVALID_NAME';
            throw err;
        }

        const db = await openDB();
        const tx = db.transaction('boards', 'readwrite');
        const store = tx.objectStore('boards');
        const board = await reqToPromise(store.get(boardId));
        if (!board) {
            throw new Error('Board not found.');
        }
        if (board.is_default) {
            throw new Error('The General board cannot be renamed.');
        }

        const all = await reqToPromise(store.getAll());
        const duplicate = all.find(b => b.id !== boardId && b.name.toLowerCase() === clean.toLowerCase());
        if (duplicate) {
            const err = new Error('A board with that name already exists.');
            err.code = 'DUPLICATE_NAME';
            throw err;
        }

        board.name = clean;
        store.put(board);
        await txDone(tx);
        trackGA('clipboard_board_rename', { board_id: board.id, board_name: board.name });
        return board;
    }

    async function deleteBoard(boardId) {
        if (boardId === DEFAULT_BOARD_ID) {
            throw new Error('The General board cannot be deleted.');
        }

        const db = await openDB();
        const tx = db.transaction(['boards', 'board_items'], 'readwrite');
        const boardStore = tx.objectStore('boards');
        const board = await reqToPromise(boardStore.get(boardId));
        if (!board) return false;
        if (board.is_default) {
            throw new Error('The General board cannot be deleted.');
        }

        const itemStore = tx.objectStore('board_items');
        const index = itemStore.index('board_id');
        const range = IDBKeyRange.only(boardId);
        const keys = await reqToPromise(index.getAllKeys(range));
        for (const key of keys) {
            itemStore.delete(key);
        }
        boardStore.delete(boardId);
        await txDone(tx);
        trackGA('clipboard_board_delete', { board_id: boardId });
        return true;
    }

    async function setBoardCover(boardId, clipId) {
        const db = await openDB();
        const tx = db.transaction('boards', 'readwrite');
        const store = tx.objectStore('boards');
        const board = await reqToPromise(store.get(boardId));
        if (!board) {
            throw new Error('Board not found.');
        }
        board.cover_clip_id = clipId || null;
        store.put(board);
        await txDone(tx);
        trackGA('clipboard_board_cover_set', { board_id: boardId, clip_id: clipId || '' });
        return board;
    }

    function pickBoardCoverItem(board, boardItems) {
        if (!Array.isArray(boardItems) || boardItems.length === 0) return null;
        if (board?.cover_clip_id) {
            const custom = boardItems.find(i => i.clip_id === board.cover_clip_id);
            if (custom) return custom;
        }
        // Default: first (oldest) clip added to the board
        let first = boardItems[0];
        for (let i = 1; i < boardItems.length; i++) {
            const cur = boardItems[i];
            if ((cur.added_at || 0) < (first.added_at || 0)) {
                first = cur;
            }
        }
        return first;
    }

    // --- Board Items / Bookmarks ---

    async function getItemsInBoard(boardId) {
        const db = await openDB();
        const tx = db.transaction('board_items', 'readonly');
        const index = tx.objectStore('board_items').index('board_id');
        const items = await reqToPromise(index.getAll(IDBKeyRange.only(boardId)));
        return items.sort((a, b) => (b.added_at || 0) - (a.added_at || 0));
    }

    async function getAllBoardItems() {
        const db = await openDB();
        const tx = db.transaction('board_items', 'readonly');
        return reqToPromise(tx.objectStore('board_items').getAll());
    }

    // Returns { [boardId]: coverBoardItem } using custom cover_clip_id if valid, otherwise first (oldest) clip
    async function getBoardCovers() {
        const [boards, items] = await Promise.all([getBoards(), getAllBoardItems()]);
        const byBoard = {};
        for (const item of items) {
            if (!byBoard[item.board_id]) byBoard[item.board_id] = [];
            byBoard[item.board_id].push(item);
        }
        const covers = {};
        for (const b of boards) {
            const cover = pickBoardCoverItem(b, byBoard[b.id] || []);
            if (cover) covers[b.id] = cover;
        }
        return covers;
    }

    function getCoverUrlChain(url, slug, clipId) {
        if (!url) return [];
        const isGDriveOrTg = url.startsWith('gd=') || url.includes('gd=') || url.includes('aniclips.site');
        const chain = [];
        if (isGDriveOrTg) {
            if (url.startsWith('gd=') && slug && clipId) {
                chain.push(`https://cdn.aniclips.site/asset/${slug}/${clipId}/thumbnail`);
            } else {
                chain.push(url);
            }
            return chain;
        }
        // GitHub raw first, then proxy fallback (matches anime.html FALLBACK_LEVEL = 2)
        const jsdMatch = url.match(/cdn\.jsdelivr\.net\/gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.+)/);
        if (jsdMatch) {
            chain.push(`https://raw.githubusercontent.com/${jsdMatch[1]}/${jsdMatch[2]}/${jsdMatch[3]}/${jsdMatch[4]}`);
        } else if (url.includes('raw.githubusercontent.com/')) {
            chain.push(url);
        } else {
            chain.push(url);
        }
        if (slug && clipId) {
            chain.push(`https://cdn.aniclips.site/asset/${slug}/${clipId}/thumbnail`);
        }
        return chain;
    }

    async function decryptCoverThumb(thumbUrl, slug, clipId, keyData) {
        if (!thumbUrl) return '';
        if (!thumbUrl.endsWith('.ebp')) return thumbUrl;
        if (coverBlobCache.has(clipId)) return coverBlobCache.get(clipId);

        const parts = clipId.split('-');
        const token = `${parts[0]}-${parts[1]}`;
        let epCrypto = coverKeyCache.get(token);
        if (!epCrypto && keyData?.key && keyData?.iv_seed) {
            const keyBytes = new Uint8Array(keyData.key.match(/.{1,2}/g).map(b => parseInt(b, 16)));
            const ivSeedBytes = new Uint8Array(keyData.iv_seed.match(/.{1,2}/g).map(b => parseInt(b, 16)));
            const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CTR' }, false, ['decrypt']);
            epCrypto = { key: cryptoKey, ivSeed: ivSeedBytes };
            coverKeyCache.set(token, epCrypto);
        }
        if (!epCrypto) return '';

        const ivHmacKey = await crypto.subtle.importKey('raw', epCrypto.ivSeed, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        const sig = await crypto.subtle.sign('HMAC', ivHmacKey, new TextEncoder().encode(clipId));
        const clipIv = new Uint8Array(sig).slice(0, 16);

        const chain = getCoverUrlChain(thumbUrl, slug, clipId);
        let resp = null;
        for (const candidate of chain) {
            try {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), 3000);
                const r = await fetch(candidate, { signal: ctrl.signal });
                clearTimeout(timer);
                if (r.ok) {
                    resp = r;
                    break;
                }
            } catch (e) { /* try next fallback */ }
        }
        if (!resp) return '';

        const cipherBuf = await resp.arrayBuffer();
        const plainBuf = await crypto.subtle.decrypt(
            { name: 'AES-CTR', counter: clipIv, length: 128 },
            epCrypto.key,
            cipherBuf
        );
        const blobUrl = URL.createObjectURL(new Blob([plainBuf], { type: 'image/webp' }));
        coverBlobCache.set(clipId, blobUrl);
        return blobUrl;
    }

    async function hydrateBoardCoverImages(listEl, coversByBoard, { getThumbForClip, apiUrl } = {}) {
        const toResolve = [];
        const imgTargetsByClip = new Map(); // clip_id -> HTMLImageElement[]

        listEl.querySelectorAll('img[data-cover-clip-id]').forEach(img => {
            const cid = img.getAttribute('data-cover-clip-id');
            if (!cid) return;

            // 1. Check in-memory session cache or caller's DOM/blobCache first (0 ms, 0 network)
            let localSrc = coverBlobCache.get(cid) || '';
            if (!localSrc && typeof getThumbForClip === 'function') {
                localSrc = getThumbForClip(cid) || '';
                if (localSrc) coverBlobCache.set(cid, localSrc);
            }

            if (localSrc) {
                img.src = localSrc;
                img.classList.remove('opacity-0');
                img.classList.add('opacity-100');
                return;
            }

            if (!imgTargetsByClip.has(cid)) {
                imgTargetsByClip.set(cid, []);
                const item = Object.values(coversByBoard).find(it => it.clip_id === cid);
                if (item) toResolve.push({ slug: item.slug || '', clip_id: cid });
            }
            imgTargetsByClip.get(cid).push(img);
        });

        if (toResolve.length === 0) return;

        // 2. Single batched POST /api/clips/resolve for any off-screen board covers
        try {
            const resolved = await resolveClips(toResolve, apiUrl || window.API_URL || DEFAULT_API_URL);
            const clipsMap = resolved.clips || {};
            const keysMap = resolved.keys || {};

            await Promise.all(Array.from(imgTargetsByClip.entries()).map(async ([cid, imgs]) => {
                const clip = clipsMap[cid];
                const thumbUrl = clip?.sources?.thumbnail;
                if (!thumbUrl) return;
                const parts = cid.split('-');
                const keyData = keysMap[`${parts[0]}-${parts[1]}`];
                try {
                    const blobUrl = await decryptCoverThumb(thumbUrl, clip.slug, cid, keyData);
                    if (!blobUrl) return;
                    imgs.forEach(img => {
                        if (!img.isConnected) return;
                        img.src = blobUrl;
                        img.classList.remove('opacity-0');
                        img.classList.add('opacity-100');
                    });
                } catch (e) { /* leave icon fallback */ }
            }));
        } catch (e) {
            // Silently fall back to folder icon tiles if offline/rate-limited
        }
    }

    async function getBoardsForClip(clipId) {
        if (!clipId) return [];
        const db = await openDB();
        const tx = db.transaction('board_items', 'readonly');
        const index = tx.objectStore('board_items').index('clip_id');
        const items = await reqToPromise(index.getAll(IDBKeyRange.only(clipId)));
        return items.map(i => i.board_id);
    }

    async function getAllBookmarkedClipIds() {
        const items = await getAllBoardItems();
        return new Set(items.map(i => i.clip_id));
    }

    async function addClipToBoard(boardId, clipId, slug) {
        const db = await openDB();
        const tx = db.transaction('board_items', 'readwrite');
        const store = tx.objectStore('board_items');
        const existing = await reqToPromise(store.get([boardId, clipId]));
        if (existing) {
            return { added: false, alreadyExists: true };
        }

        const count = await reqToPromise(store.index('board_id').count(IDBKeyRange.only(boardId)));
        if (count >= MAX_CLIPS_PER_BOARD) {
            const err = new Error(`This board is full (max ${MAX_CLIPS_PER_BOARD} clips).`);
            err.code = 'BOARD_FULL';
            throw err;
        }

        store.put({
            board_id: boardId,
            clip_id: clipId,
            slug: String(slug || '').trim(),
            added_at: Date.now()
        });
        await txDone(tx);
        trackGA('clipboard_clip_saved', {
            clip_id: clipId,
            anime_slug: String(slug || '').trim(),
            board_id: boardId
        });
        return { added: true, alreadyExists: false };
    }

    async function removeClipFromBoard(boardId, clipId) {
        const db = await openDB();
        const tx = db.transaction('board_items', 'readwrite');
        tx.objectStore('board_items').delete([boardId, clipId]);
        await txDone(tx);
        trackGA('clipboard_clip_removed', { clip_id: clipId, board_id: boardId });
        return { removed: true };
    }

    async function toggleClipInBoard(boardId, clipId, slug) {
        const boardIds = await getBoardsForClip(clipId);
        if (boardIds.includes(boardId)) {
            await removeClipFromBoard(boardId, clipId);
            return { inBoard: false };
        } else {
            await addClipToBoard(boardId, clipId, slug);
            return { inBoard: true };
        }
    }

    // --- Download History (duplicates allowed, second-precision timestamp) ---

    async function logDownload(clipId, slug) {
        if (!clipId) return null;
        const entry = {
            clip_id: String(clipId).trim(),
            slug: String(slug || '').trim(),
            downloaded_at: Date.now()
        };
        const db = await openDB();
        const tx = db.transaction('download_history', 'readwrite');
        const id = await reqToPromise(tx.objectStore('download_history').add(entry));
        await txDone(tx);
        return { id, ...entry };
    }

    async function getHistory() {
        const db = await openDB();
        const tx = db.transaction('download_history', 'readonly');
        const items = await reqToPromise(tx.objectStore('download_history').getAll());
        return items.sort((a, b) => {
            if (b.downloaded_at !== a.downloaded_at) return b.downloaded_at - a.downloaded_at;
            return (b.id || 0) - (a.id || 0);
        });
    }

    async function deleteHistoryItem(id) {
        const db = await openDB();
        const tx = db.transaction('download_history', 'readwrite');
        tx.objectStore('download_history').delete(id);
        await txDone(tx);
        return true;
    }

    async function clearHistory() {
        const db = await openDB();
        const tx = db.transaction('download_history', 'readwrite');
        tx.objectStore('download_history').clear();
        await txDone(tx);
        return true;
    }

    // --- Backend Batch Resolver ---

    async function resolveClips(items, apiBaseUrl) {
        const base = String(apiBaseUrl || window.API_URL || '').replace(/\/+$/, '');
        if (!base) {
            throw new Error('API base URL is not configured.');
        }

        // Deduplicate by clip_id before batching
        const seen = new Set();
        const unique = [];
        for (const item of (items || [])) {
            const clipId = item?.clip_id;
            const slug = item?.slug;
            if (!clipId || seen.has(clipId)) continue;
            seen.add(clipId);
            unique.push({ slug: slug || '', clip_id: clipId });
        }

        const merged = { clips: {}, keys: {}, missing: [] };
        if (unique.length === 0) return merged;

        for (let i = 0; i < unique.length; i += MAX_RESOLVE_BATCH) {
            const chunk = unique.slice(i, i + MAX_RESOLVE_BATCH);
            const resp = await fetch(`${base}/clips/resolve`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ clips: chunk })
            });

            if (!resp.ok) {
                const errText = await resp.text().catch(() => '');
                throw new Error(`Resolve failed (${resp.status})${errText ? ': ' + errText : ''}`);
            }

            const data = await resp.json();
            Object.assign(merged.clips, data.clips || {});
            Object.assign(merged.keys, data.keys || {});
            if (Array.isArray(data.missing)) {
                merged.missing.push(...data.missing);
            }
        }

        return merged;
    }

    // --- Pick-first Bookmark Board Picker Modal ---

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function closeBoardContextMenu() {
        if (activeBoardCtxMenu) {
            activeBoardCtxMenu.remove();
            activeBoardCtxMenu = null;
        }
        document.removeEventListener('mousedown', handleBoardCtxOutside, true);
        window.removeEventListener('resize', closeBoardContextMenu);
    }

    function handleBoardCtxOutside(e) {
        if (activeBoardCtxMenu && !activeBoardCtxMenu.contains(e.target)) {
            closeBoardContextMenu();
        }
    }

    function closeBoardPicker() {
        closeBoardContextMenu();
        if (activePickerEl) {
            activePickerEl.remove();
            activePickerEl = null;
        }
        document.removeEventListener('keydown', handlePickerEsc);
    }

    function handlePickerEsc(e) {
        if (e.key === 'Escape') {
            if (activeBoardCtxMenu) {
                e.stopPropagation();
                closeBoardContextMenu();
                return;
            }
            closeBoardPicker();
        }
    }

    function formatMsToClock(ms) {
        const totalSec = Math.max(0, Math.floor(ms / 1000));
        const h = Math.floor(totalSec / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = totalSec % 60;
        if (h > 0) return `${h}:${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
        return `${m}:${s < 10 ? '0' : ''}${s}`;
    }

    // Parse self-describing v4 clip ID: {mal_id}-{ep_num}-{start_ms}-{end_ms}-{hash}
    function parseClipIdMeta(clipId) {
        const parts = String(clipId || '').split('-');
        if (parts.length < 4) return {};
        const epNum = parts[1];
        const startMs = parseInt(parts[2], 10);
        const endMs = parseInt(parts[3], 10);
        const meta = {};
        if (epNum && /^\d+$/.test(epNum)) meta.episode = epNum;
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
            meta.startMs = startMs;
            meta.endMs = endMs;
            meta.range = `${formatMsToClock(startMs)} – ${formatMsToClock(endMs)}`;
            const sec = (endMs - startMs) / 1000;
            meta.duration = `${sec % 1 === 0 ? sec : sec.toFixed(1)}s`;
            meta.serialGuess = Math.floor(startMs / 10000) + 1;
        }
        return meta;
    }

    function formatAudioTracksLabel(audioTracks) {
        if (!Array.isArray(audioTracks)) return '';
        if (audioTracks.length === 0) return 'No audio';
        const normalizeLang = (t, idx) => {
            const raw = String(t?.language || t?.lang || '').toLowerCase();
            const name = String(t?.name || '').toLowerCase();
            if (raw.startsWith('jp') || raw === 'ja' || name.includes('sub')) return 'JP';
            if (raw.startsWith('en') || name.includes('dub')) return 'EN';
            if (raw && raw !== 'und') return raw.slice(0, 3).toUpperCase();
            return idx === 0 ? 'JP' : 'EN';
        };
        if (audioTracks.length === 1) {
            const raw = String(audioTracks[0]?.language || audioTracks[0]?.lang || '').toLowerCase();
            if (raw.startsWith('jp') || raw === 'ja') return 'Single (JP)';
            if (raw.startsWith('en')) return 'Single (EN)';
            return 'Single audio';
        }
        const langs = audioTracks.slice(0, 2).map((t, i) => normalizeLang(t, i));
        return `Dual (${langs.join(' / ')})`;
    }

    async function openBoardPicker({ clipId, slug, clipName, thumbSrc, videoSrc, duration, title, subtitle, getThumbForClip, getAudioInfo, apiUrl, onChange } = {}) {
        if (!clipId) return;
        closeBoardPicker();
        trackGA('clipboard_picker_open', {
            clip_id: clipId,
            anime_slug: String(slug || '').trim()
        });

        // Prime session cover cache with the active clip's thumbnail so newly saved boards display it instantly
        if (thumbSrc && typeof thumbSrc === 'string') {
            coverBlobCache.set(clipId, thumbSrc);
        }

        // Inject lightweight picker animations once (keeps CSS self-contained across pages)
        if (!document.getElementById('ac-board-picker-styles')) {
            const styleEl = document.createElement('style');
            styleEl.id = 'ac-board-picker-styles';
            styleEl.textContent = `
                @keyframes acPickerFadeIn {
                    from { opacity: 0; }
                    to { opacity: 1; }
                }
                @keyframes acPickerPopIn {
                    from { opacity: 0; transform: translateY(10px) scale(0.96); }
                    to { opacity: 1; transform: translateY(0) scale(1); }
                }
                @keyframes acBookmarkPop {
                    0% { transform: scale(1); }
                    45% { transform: scale(1.24); }
                    100% { transform: scale(1); }
                }
                .ac-picker-backdrop {
                    animation: acPickerFadeIn 0.16s ease-out both;
                }
                .ac-picker-dialog {
                    animation: acPickerPopIn 0.22s cubic-bezier(0.16, 1, 0.3, 1) both;
                }
                .ac-bm-pop {
                    animation: acBookmarkPop 0.28s cubic-bezier(0.16, 1, 0.3, 1);
                }
                .ac-picker-scroll::-webkit-scrollbar { width: 5px; }
                .ac-picker-scroll::-webkit-scrollbar-track { background: transparent; }
                .ac-picker-scroll::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.25); border-radius: 999px; }
                .ac-picker-scroll::-webkit-scrollbar-thumb:hover { background: rgba(148, 163, 184, 0.45); }
            `;
            document.head.appendChild(styleEl);
        }

        const idMeta = parseClipIdMeta(clipId);
        const safeThumb = (typeof thumbSrc === 'string' && thumbSrc.trim()) ? thumbSrc.trim() : '';
        const safeVideo = (typeof videoSrc === 'string' && videoSrc.trim() && (videoSrc.startsWith('blob:') || videoSrc.endsWith('.mp4'))) ? videoSrc.trim() : '';
        const safeDur = (duration ? String(duration).trim() : '') || idMeta.duration || '';
        const displayTitle = (title ? String(title).trim() : '') || (slug ? String(slug).replace(/_/g, ' ') : 'Anime Clip');
        const displayEp = idMeta.episode ? `Ep ${idMeta.episode}` : '';
        const friendlyClipName = (clipName && String(clipName).trim())
            || [
                slug || displayTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''),
                idMeta.episode ? `ep${idMeta.episode}` : '',
                idMeta.serialGuess || ''
            ].filter(Boolean).join('-') + '.mp4';
        const safeSub = subtitle ? String(subtitle).trim() : [displayTitle, displayEp].filter(Boolean).join(' · ');

        const epCacheKey = (slug && idMeta.episode) ? `${slug}:${idMeta.episode}` : '';
        const cachedAudioLabel = epCacheKey ? (episodeAudioCache.get(epCacheKey) || '') : '';

        const specRows = [
            { label: 'Anime', value: displayTitle, mono: false },
            ...(idMeta.episode ? [{ label: 'Episode', value: idMeta.episode, mono: true }] : []),
            ...(idMeta.range ? [{ label: 'Timestamp', value: idMeta.range, mono: true }] : []),
            ...(safeDur ? [{ label: 'Duration', value: safeDur, mono: true }] : [])
        ];

        const overlay = document.createElement('div');
        overlay.id = 'ac-board-picker-overlay';
        overlay.className = 'ac-picker-backdrop fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-[3px]';
        overlay.innerHTML = `
            <div class="ac-picker-dialog w-full max-w-lg md:max-w-3xl bg-[#0b1120] border border-white/10 rounded-2xl shadow-[0_28px_80px_-16px_rgba(0,0,0,0.85)] overflow-hidden flex flex-col md:flex-row max-h-[88vh] md:min-h-[460px]" role="dialog" aria-modal="true" aria-label="Save to board">

                <!-- LEFT COLUMN (Desktop): Clip Preview & Metadata Table -->
                <aside class="hidden md:flex md:w-[42%] flex-col bg-[#080d19] border-r border-white/[0.07] p-5 gap-4 shrink-0">
                    <div class="relative w-full aspect-video rounded-xl overflow-hidden bg-slate-950 border border-white/10 shadow-xl flex items-center justify-center">
                        ${safeVideo
                            ? `<video src="${escapeHtml(safeVideo)}" poster="${escapeHtml(safeThumb)}" autoplay muted loop playsinline class="w-full h-full object-cover"></video>`
                            : (safeThumb
                                ? `<img src="${escapeHtml(safeThumb)}" alt="" class="w-full h-full object-cover">`
                                : `<span class="material-symbols-rounded text-slate-600 text-4xl">movie</span>`
                            )
                        }
                        ${safeDur
                            ? `<span class="absolute bottom-2 right-2 px-1.5 py-0.5 rounded-md bg-black/80 backdrop-blur-sm text-[10px] font-mono text-white border border-white/10">${escapeHtml(safeDur)}</span>`
                            : ''
                        }
                    </div>

                    <div class="rounded-xl border border-white/[0.07] bg-slate-950/50 overflow-hidden">
                        <table class="w-full text-xs border-collapse">
                            <tbody class="divide-y divide-white/[0.06]">
                                ${specRows.map(r => `
                                    <tr>
                                        <th scope="row" class="py-2 pl-3 pr-2 text-left font-medium text-slate-500 whitespace-nowrap w-24">${escapeHtml(r.label)}</th>
                                        <td class="py-2 pr-3 text-right ${r.mono ? 'font-mono text-slate-200' : 'font-semibold text-white'} truncate max-w-[160px]" title="${escapeHtml(r.value)}">${escapeHtml(r.value)}</td>
                                    </tr>
                                `).join('')}
                                ${typeof getAudioInfo === 'function' || cachedAudioLabel ? `
                                    <tr>
                                        <th scope="row" class="py-2 pl-3 pr-2 text-left font-medium text-slate-500 whitespace-nowrap w-24">Audio</th>
                                        <td data-picker-audio-cell class="py-2 pr-3 text-right font-medium ${cachedAudioLabel ? 'text-slate-200' : 'text-slate-500'} whitespace-nowrap">
                                            ${cachedAudioLabel
                                                ? escapeHtml(cachedAudioLabel)
                                                : `<span class="inline-flex items-center gap-1.5 text-[11px]"><span class="inline-block w-2.5 h-2.5 rounded-full border-2 border-slate-600 border-t-blue-400 animate-spin"></span>Checking…</span>`
                                            }
                                        </td>
                                    </tr>
                                ` : ''}
                                <tr>
                                    <th scope="row" class="py-2 pl-3 pr-2 text-left font-medium text-slate-500 whitespace-nowrap align-middle">File</th>
                                    <td class="py-1.5 pr-2 text-right">
                                        <div class="inline-flex items-center justify-end gap-1 max-w-full">
                                            <code class="text-[11px] font-mono text-slate-200 truncate max-w-[148px] select-all" title="${escapeHtml(friendlyClipName)}">${escapeHtml(friendlyClipName)}</code>
                                            <button type="button" data-picker-copy-id title="Copy file name"
                                                class="w-6 h-6 rounded-md flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 transition-colors shrink-0">
                                                <span class="material-symbols-rounded text-[14px] leading-none">content_copy</span>
                                            </button>
                                        </div>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </aside>

                <!-- RIGHT COLUMN: Boards Picker & Create View -->
                <div class="flex-1 flex flex-col min-w-0 min-h-0">

                    <!-- VIEW 1: Save to board -->
                    <div data-picker-view="list" class="flex flex-col flex-1 min-h-0">
                        <!-- Header (shows compact thumb only on mobile; clean title on desktop) -->
                        <div class="flex items-center gap-3 px-5 py-4 border-b border-white/[0.07]">
                            <div class="md:hidden relative w-20 aspect-video rounded-lg overflow-hidden bg-slate-950 border border-white/10 shrink-0 flex items-center justify-center">
                                ${safeThumb
                                    ? `<img src="${escapeHtml(safeThumb)}" alt="" class="w-full h-full object-cover">`
                                    : `<span class="material-symbols-rounded text-slate-600 text-xl">movie</span>`
                                }
                                ${safeDur
                                    ? `<span class="absolute bottom-0.5 right-0.5 px-1 py-px rounded bg-black/80 text-[9px] font-mono text-white/95 leading-tight">${escapeHtml(safeDur)}</span>`
                                    : ''
                                }
                            </div>
                            <div class="min-w-0 flex-1">
                                <div class="flex items-center gap-2">
                                    <h3 class="text-base font-bold text-white leading-tight">Save to board</h3>
                                    <span data-picker-saved-pill class="hidden px-2 py-0.5 rounded-full bg-blue-500/15 border border-blue-500/30 text-[10px] font-bold text-blue-400"></span>
                                </div>
                                <p class="md:hidden text-xs text-slate-400 truncate mt-0.5">${escapeHtml(safeSub)}</p>
                            </div>
                            <button type="button" data-picker-close class="w-8 h-8 rounded-full flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 transition-colors shrink-0" aria-label="Close">
                                <span class="material-symbols-rounded text-xl leading-none">close</span>
                            </button>
                        </div>

                        <!-- Search (auto-shown when user has 5+ boards) -->
                        <div data-picker-search-wrap class="hidden px-4 pt-3">
                            <div class="relative">
                                <span class="material-symbols-rounded absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-lg pointer-events-none">search</span>
                                <input type="text" data-picker-search placeholder="Search boards…" autocomplete="off"
                                    class="w-full bg-slate-900/90 border border-white/10 focus:border-blue-500/70 rounded-xl pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 outline-none transition-colors">
                            </div>
                        </div>

                        <!-- Scrollable Boards List -->
                        <div data-picker-list class="ac-picker-scroll px-3.5 py-2.5 overflow-y-auto space-y-1.5 flex-1 min-h-0 max-h-[360px]">
                            <div class="py-6 text-center text-xs text-slate-500">Loading boards...</div>
                        </div>

                        <div data-picker-list-error class="hidden mx-4 mb-2 px-3.5 py-2 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-xs leading-snug"></div>

                        <!-- Pinterest-style Create Board row -->
                        <div class="px-3 py-1.5 border-t border-white/[0.07]">
                            <button type="button" data-picker-open-create
                                class="group w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-xl hover:bg-white/5 active:scale-[0.99] transition-all text-left">
                                <div class="flex items-center gap-2.5">
                                    <div class="w-7 h-7 rounded-lg bg-white/5 group-hover:bg-blue-500/20 text-slate-300 group-hover:text-blue-400 border border-white/10 group-hover:border-blue-500/30 flex items-center justify-center transition-colors shrink-0">
                                        <span class="material-symbols-rounded text-lg leading-none">add</span>
                                    </div>
                                    <span class="text-xs font-bold text-slate-100 group-hover:text-white transition-colors">Create board</span>
                                </div>
                                <span class="material-symbols-rounded text-base text-slate-500 group-hover:text-slate-300 transition-colors">chevron_right</span>
                            </button>
                        </div>

                        <!-- Footer -->
                        <div class="px-4 py-2 border-t border-white/[0.06] flex items-center justify-between bg-[#080d19]">
                            <a href="/my-clipboard.html" class="text-[11px] font-medium text-slate-400 hover:text-blue-400 transition-colors inline-flex items-center gap-1 group">
                                <span>View all boards</span>
                                <span class="material-symbols-rounded text-xs leading-none transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5">north_east</span>
                            </a>
                            <button type="button" data-picker-close
                                class="px-4 py-1.5 bg-slate-100 hover:bg-white text-slate-950 text-xs font-bold rounded-lg transition-colors shadow-sm">
                                Done
                            </button>
                        </div>
                    </div>

                    <!-- VIEW 2: Create board (with live preview) -->
                    <div data-picker-view="create" class="hidden flex-col flex-1 min-h-0">
                        <div class="flex items-center justify-between gap-3 px-4 py-3.5 border-b border-white/[0.07]">
                            <button type="button" data-picker-back class="w-8 h-8 rounded-full flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 transition-colors shrink-0" aria-label="Back">
                                <span class="material-symbols-rounded text-xl leading-none">arrow_back</span>
                            </button>
                            <h3 class="text-base font-bold text-white leading-tight">Create board</h3>
                            <button type="button" data-picker-close class="w-8 h-8 rounded-full flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 transition-colors shrink-0" aria-label="Close">
                                <span class="material-symbols-rounded text-xl leading-none">close</span>
                            </button>
                        </div>

                        <form data-picker-form class="flex flex-col flex-1">
                            <div class="px-6 py-6 space-y-5 flex-1">
                                <!-- Live board preview card with current clip as thumbnail -->
                                <div class="w-full max-w-[240px] mx-auto bg-slate-900/75 border border-white/10 rounded-2xl overflow-hidden shadow-xl">
                                    <div class="relative aspect-video bg-slate-950 flex items-center justify-center overflow-hidden">
                                        ${safeThumb
                                            ? `<img src="${escapeHtml(safeThumb)}" alt="" class="w-full h-full object-cover">`
                                            : `<span class="material-symbols-rounded text-slate-700 text-4xl">folder</span>`
                                        }
                                        <div class="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-slate-950/90 to-transparent pointer-events-none"></div>
                                        <span class="absolute bottom-2 left-2.5 text-[10px] font-mono text-slate-200 bg-black/60 backdrop-blur-sm px-2 py-0.5 rounded-md border border-white/10">1 clip</span>
                                    </div>
                                    <div class="px-3.5 py-2.5 flex items-center gap-2">
                                        <span class="material-symbols-rounded text-base text-slate-400 shrink-0">folder</span>
                                        <span data-picker-preview-name class="text-xs font-bold text-slate-500 truncate">Board name</span>
                                    </div>
                                </div>

                                <!-- Board name input -->
                                <div class="space-y-1.5">
                                    <label class="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider px-0.5">Name</label>
                                    <input type="text" data-picker-input maxlength="${MAX_BOARD_NAME_LEN}" placeholder="e.g. Fight Scenes, Twixtor Raw" autocomplete="off"
                                        class="w-full bg-slate-900/90 border border-white/10 focus:border-blue-500/70 rounded-xl px-4 py-2.5 text-sm text-white placeholder-slate-500 outline-none transition-colors">
                                    <div data-picker-error class="hidden px-3 py-2 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-xs leading-snug"></div>
                                </div>
                            </div>

                            <!-- Create View Footer -->
                            <div class="px-4 py-2 border-t border-white/[0.06] flex items-center justify-end gap-2 bg-[#080d19]">
                                <button type="button" data-picker-back
                                    class="px-3.5 py-1.5 bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white text-xs font-semibold rounded-lg transition-colors">
                                    Cancel
                                </button>
                                <button type="submit" data-picker-create disabled
                                    class="px-4 py-1.5 rounded-lg text-xs font-semibold transition-all border border-white/[0.06] bg-white/5 text-slate-500 cursor-default">
                                    Create
                                </button>
                            </div>
                        </form>
                    </div>

                </div>
            </div>
        `;

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay || e.target.closest('[data-picker-close]')) {
                closeBoardPicker();
            }
        });

        document.body.appendChild(overlay);
        activePickerEl = overlay;
        document.addEventListener('keydown', handlePickerEsc);

        const listViewEl = overlay.querySelector('[data-picker-view="list"]');
        const createViewEl = overlay.querySelector('[data-picker-view="create"]');
        const createTitleEl = createViewEl.querySelector('h3');
        const createPreviewImgWrap = createViewEl.querySelector('.aspect-video');
        const createPreviewCountEl = createPreviewImgWrap?.querySelector('span');
        const listEl = overlay.querySelector('[data-picker-list]');
        const listErrEl = overlay.querySelector('[data-picker-list-error]');
        const errEl = overlay.querySelector('[data-picker-error]');
        const formEl = overlay.querySelector('[data-picker-form]');
        const inputEl = overlay.querySelector('[data-picker-input]');
        const previewNameEl = overlay.querySelector('[data-picker-preview-name]');
        const createBtn = overlay.querySelector('[data-picker-create]');
        const searchWrapEl = overlay.querySelector('[data-picker-search-wrap]');
        const searchInputEl = overlay.querySelector('[data-picker-search]');
        const savedPillEl = overlay.querySelector('[data-picker-saved-pill]');
        const copyIdBtn = overlay.querySelector('[data-picker-copy-id]');

        let searchQuery = '';
        let formMode = { type: 'create', boardId: null, initialName: '' };
        let lastBoards = [];
        let lastCounts = {};
        let lastCovers = {};
        let lastSavedSet = new Set();

        listEl.addEventListener('scroll', closeBoardContextMenu);

        if (copyIdBtn) {
            copyIdBtn.addEventListener('click', () => {
                navigator.clipboard?.writeText(friendlyClipName).then(() => {
                    const icon = copyIdBtn.querySelector('.material-symbols-rounded');
                    if (icon) {
                        icon.textContent = 'check';
                        copyIdBtn.classList.add('text-emerald-400');
                        setTimeout(() => {
                            icon.textContent = 'content_copy';
                            copyIdBtn.classList.remove('text-emerald-400');
                        }, 1400);
                    }
                }).catch(() => {});
            });
        }

        function setPreviewCard(thumbUrl, countLabel, fallbackIcon) {
            if (!createPreviewImgWrap) return;
            createPreviewImgWrap.innerHTML = `
                ${thumbUrl
                    ? `<img src="${escapeHtml(thumbUrl)}" alt="" class="w-full h-full object-cover">`
                    : `<span class="material-symbols-rounded text-slate-700 text-4xl">${escapeHtml(fallbackIcon || 'folder')}</span>`
                }
                <div class="absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-slate-950/90 to-transparent pointer-events-none"></div>
                <span class="absolute bottom-2 left-2.5 text-[10px] font-mono text-slate-200 bg-black/60 backdrop-blur-sm px-2 py-0.5 rounded-md border border-white/10">${escapeHtml(countLabel)}</span>
            `;
        }

        function showView(viewName, options = {}) {
            closeBoardContextMenu();
            showError('');
            showListError('');
            if (viewName === 'create') {
                formMode = { type: 'create', boardId: null, initialName: '' };
                if (createTitleEl) createTitleEl.textContent = 'Create board';
                createBtn.textContent = 'Create';
                setPreviewCard(safeThumb, '1 clip', 'folder');
                inputEl.value = '';
                listViewEl.classList.add('hidden');
                listViewEl.classList.remove('flex');
                createViewEl.classList.remove('hidden');
                createViewEl.classList.add('flex');
                createViewEl.classList.add('ac-picker-dialog');
                updateCreateBtnState();
                setTimeout(() => inputEl.focus(), 40);
            } else if (viewName === 'rename' && options.board) {
                const b = options.board;
                const count = lastCounts[b.id] || 0;
                const countLabel = `${count} ${count === 1 ? 'clip' : 'clips'}`;
                const coverItem = lastCovers[b.id];
                const coverSrc = coverItem ? (coverBlobCache.get(coverItem.clip_id) || '') : '';

                formMode = { type: 'rename', boardId: b.id, initialName: b.name };
                if (createTitleEl) createTitleEl.textContent = 'Rename board';
                createBtn.textContent = 'Save';
                setPreviewCard(coverSrc, countLabel, b.is_default ? 'bookmarks' : 'folder');
                inputEl.value = b.name;
                listViewEl.classList.add('hidden');
                listViewEl.classList.remove('flex');
                createViewEl.classList.remove('hidden');
                createViewEl.classList.add('flex');
                createViewEl.classList.add('ac-picker-dialog');
                updateCreateBtnState();
                setTimeout(() => {
                    inputEl.focus();
                    inputEl.select();
                }, 40);
            } else {
                createViewEl.classList.add('hidden');
                createViewEl.classList.remove('flex');
                listViewEl.classList.remove('hidden');
                listViewEl.classList.add('flex');
            }
        }

        function openBoardRowContextMenu(event, board) {
            event.preventDefault();
            event.stopPropagation();
            closeBoardContextMenu();

            const saved = lastSavedSet.has(board.id);
            const count = lastCounts[board.id] || 0;
            const isFull = count >= MAX_CLIPS_PER_BOARD && !saved;

            const menu = document.createElement('div');
            menu.className = 'fixed z-[120] min-w-[180px] bg-slate-900/95 backdrop-blur-xl border border-white/10 rounded-xl shadow-2xl p-1.5 text-xs ac-picker-dialog';
            menu.innerHTML = `
                <button type="button" data-bctx="toggle" ${isFull ? 'disabled' : ''}
                    class="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left font-medium transition-colors ${isFull ? 'text-slate-600 cursor-not-allowed' : 'text-slate-200 hover:bg-white/10 hover:text-white'}">
                    <span class="material-symbols-rounded text-base ${saved ? 'text-blue-400' : 'text-slate-400'}" style="font-variation-settings: 'FILL' ${saved ? 1 : 0};">${saved ? 'bookmark_remove' : 'bookmark_add'}</span>
                    <span>${saved ? 'Remove clip' : (isFull ? 'Board is full' : 'Save clip here')}</span>
                </button>
                ${!board.is_default ? `
                    <button type="button" data-bctx="rename"
                        class="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-slate-200 hover:bg-white/10 hover:text-white transition-colors text-left font-medium">
                        <span class="material-symbols-rounded text-base text-slate-400">edit</span>
                        <span>Rename</span>
                    </button>
                    <div class="my-1 border-t border-white/10"></div>
                    <button type="button" data-bctx="delete"
                        class="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-red-300 hover:bg-red-500/15 hover:text-red-200 transition-colors text-left font-medium">
                        <span class="material-symbols-rounded text-base">delete</span>
                        <span>Delete board</span>
                    </button>
                ` : `
                    <div class="my-1 border-t border-white/10"></div>
                    <div class="px-3 py-1.5 text-[11px] text-slate-500 flex items-center gap-1.5">
                        <span class="material-symbols-rounded text-sm">lock</span>
                        <span>Default board</span>
                    </div>
                `}
            `;

            document.body.appendChild(menu);
            activeBoardCtxMenu = menu;

            const menuW = menu.offsetWidth || 180;
            const menuH = menu.offsetHeight || 120;
            const x = Math.min(Math.max(8, event.clientX), window.innerWidth - menuW - 8);
            const y = Math.min(Math.max(8, event.clientY), window.innerHeight - menuH - 8);
            menu.style.left = `${x}px`;
            menu.style.top = `${y}px`;

            setTimeout(() => {
                document.addEventListener('mousedown', handleBoardCtxOutside, true);
                window.addEventListener('resize', closeBoardContextMenu);
            }, 0);

            menu.querySelector('[data-bctx="toggle"]')?.addEventListener('click', async () => {
                closeBoardContextMenu();
                if (isFull) return;
                showListError('');
                try {
                    await toggleClipInBoard(board.id, clipId, slug);
                    const updatedIds = await getBoardsForClip(clipId);
                    if (typeof onChange === 'function') {
                        onChange({ clipId, boardIds: updatedIds, isBookmarked: updatedIds.length > 0 });
                    }
                    await renderList(board.id);
                } catch (err) {
                    showListError(err.message || 'Could not update board.');
                }
            });

            menu.querySelector('[data-bctx="rename"]')?.addEventListener('click', () => {
                closeBoardContextMenu();
                showView('rename', { board });
            });

            menu.querySelector('[data-bctx="delete"]')?.addEventListener('click', async () => {
                closeBoardContextMenu();
                if (!confirm(`Delete board "${board.name}"? Clips inside will only be removed from this board.`)) return;
                showListError('');
                try {
                    await deleteBoard(board.id);
                    const updatedIds = await getBoardsForClip(clipId);
                    if (typeof onChange === 'function') {
                        onChange({ clipId, boardIds: updatedIds, isBookmarked: updatedIds.length > 0 });
                    }
                    await renderList();
                } catch (err) {
                    showListError(err.message || 'Could not delete board.');
                }
            });
        }

        overlay.querySelector('[data-picker-open-create]').addEventListener('click', () => showView('create'));
        overlay.querySelectorAll('[data-picker-back]').forEach(btn => {
            btn.addEventListener('click', () => showView('list'));
        });

        function updateCreateBtnState() {
            const trimmed = inputEl.value.trim();
            const isRename = formMode.type === 'rename';
            const unchanged = isRename && trimmed.toLowerCase() === String(formMode.initialName || '').toLowerCase() && trimmed === String(formMode.initialName || '');
            const canSubmit = trimmed.length > 0 && !unchanged;
            createBtn.disabled = !canSubmit;
            if (previewNameEl) {
                previewNameEl.textContent = trimmed.length > 0 ? trimmed : 'Board name';
                previewNameEl.classList.toggle('text-white', trimmed.length > 0);
                previewNameEl.classList.toggle('text-slate-500', trimmed.length === 0);
            }
            if (canSubmit) {
                createBtn.className = 'px-4 py-1.5 rounded-lg text-xs font-bold transition-all border border-blue-500/40 bg-blue-600 hover:bg-blue-500 text-white cursor-pointer shadow-sm';
            } else {
                createBtn.className = 'px-4 py-1.5 rounded-lg text-xs font-semibold transition-all border border-white/[0.06] bg-white/5 text-slate-500 cursor-default';
            }
        }

        inputEl.addEventListener('input', () => {
            showError('');
            updateCreateBtnState();
        });

        searchInputEl.addEventListener('input', () => {
            searchQuery = searchInputEl.value.trim().toLowerCase();
            renderList();
        });

        function showListError(msg) {
            if (!msg) {
                listErrEl.classList.add('hidden');
                listErrEl.textContent = '';
                return;
            }
            listErrEl.textContent = msg;
            listErrEl.classList.remove('hidden');
        }

        function showError(msg) {
            if (!msg) {
                errEl.classList.add('hidden');
                errEl.textContent = '';
                return;
            }
            errEl.textContent = msg;
            errEl.classList.remove('hidden');
        }

        async function renderList(justToggledBoardId = null) {
            try {
                const [boards, counts, clipBoardIds, coversByBoard] = await Promise.all([
                    getBoards(),
                    getBoardCounts(),
                    getBoardsForClip(clipId),
                    getBoardCovers()
                ]);
                const checkedSet = new Set(clipBoardIds);
                lastBoards = boards;
                lastCounts = counts;
                lastCovers = coversByBoard;
                lastSavedSet = checkedSet;

                if (savedPillEl) {
                    if (clipBoardIds.length > 0) {
                        savedPillEl.textContent = `Saved to ${clipBoardIds.length}`;
                        savedPillEl.classList.remove('hidden');
                    } else {
                        savedPillEl.classList.add('hidden');
                    }
                }

                // Only reveal search bar once the list grows to 5+ boards
                if (boards.length >= 5) {
                    searchWrapEl.classList.remove('hidden');
                } else {
                    searchWrapEl.classList.add('hidden');
                    searchQuery = '';
                    searchInputEl.value = '';
                }

                const visibleBoards = searchQuery
                    ? boards.filter(b => b.name.toLowerCase().includes(searchQuery))
                    : boards;

                if (visibleBoards.length === 0) {
                    listEl.innerHTML = `<div class="py-5 text-center text-xs text-slate-500">No boards match "${escapeHtml(searchQuery)}"</div>`;
                    return;
                }

                listEl.innerHTML = visibleBoards.map(b => {
                    const saved = checkedSet.has(b.id);
                    const count = counts[b.id] || 0;
                    const isFull = count >= MAX_CLIPS_PER_BOARD && !saved;
                    const countText = isFull ? 'Full' : `${count} ${count === 1 ? 'clip' : 'clips'}`;
                    const metaText = b.is_default ? `Default · ${countText}` : countText;
                    const popClass = justToggledBoardId === b.id ? 'ac-bm-pop' : '';
                    const folderIcon = b.is_default ? 'bookmarks' : 'folder';
                    const coverItem = coversByBoard[b.id];
                    const cachedCoverSrc = coverItem ? (coverBlobCache.get(coverItem.clip_id) || '') : '';

                    return `
                        <button type="button" data-board-id="${escapeHtml(b.id)}" aria-pressed="${saved ? 'true' : 'false'}" ${isFull ? 'disabled' : ''}
                            class="group w-full flex items-center justify-between gap-3.5 px-3 py-2.5 rounded-2xl text-left transition-all ${isFull ? 'opacity-50 cursor-not-allowed' : 'hover:bg-white/5 cursor-pointer active:scale-[0.99]'} ${saved ? 'bg-blue-500/10 border border-blue-500/30' : 'border border-transparent'}">
                            <div class="flex items-center gap-3.5 min-w-0">
                                <div class="relative w-24 aspect-video rounded-xl overflow-hidden shrink-0 flex items-center justify-center border border-white/10 transition-colors ${saved ? 'bg-blue-500/15 text-blue-400' : 'bg-white/5 text-slate-400'}">
                                    <span class="material-symbols-rounded text-2xl leading-none" style="font-variation-settings: 'FILL' ${saved ? 1 : 0};">${folderIcon}</span>
                                    ${coverItem ? `<img data-cover-clip-id="${escapeHtml(coverItem.clip_id)}" src="${escapeHtml(cachedCoverSrc)}" alt="" class="absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${cachedCoverSrc ? 'opacity-100' : 'opacity-0'}">` : ''}
                                </div>
                                <div class="min-w-0">
                                    <div class="text-sm font-bold leading-tight truncate ${saved ? 'text-white' : 'text-slate-100 group-hover:text-white'}">${escapeHtml(b.name)}</div>
                                    <div class="text-xs leading-tight mt-1 ${isFull ? 'text-amber-400' : 'text-slate-400'}">${escapeHtml(metaText)}</div>
                                </div>
                            </div>
                            <div class="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 transition-colors ${saved ? 'bg-blue-500/20 text-blue-400' : 'text-slate-500 group-hover:bg-white/10 group-hover:text-slate-200'}">
                                <span class="material-symbols-rounded text-[22px] leading-none transition-all ${popClass}"
                                    style="font-variation-settings: 'FILL' ${saved ? 1 : 0};">bookmark</span>
                            </div>
                        </button>
                    `;
                }).join('');

                // Populate cover thumbnails immediately from cache/caller or single batched resolve
                hydrateBoardCoverImages(listEl, coversByBoard, { getThumbForClip, apiUrl });

                listEl.querySelectorAll('[data-board-id]').forEach(btn => {
                    const boardId = btn.getAttribute('data-board-id');
                    const boardObj = lastBoards.find(b => b.id === boardId);

                    if (boardObj) {
                        btn.addEventListener('contextmenu', (e) => {
                            openBoardRowContextMenu(e, boardObj);
                        });
                    }

                    btn.addEventListener('click', async () => {
                        showListError('');
                        btn.disabled = true;
                        try {
                            await toggleClipInBoard(boardId, clipId, slug);
                            const updatedIds = await getBoardsForClip(clipId);
                            if (typeof onChange === 'function') {
                                onChange({ clipId, boardIds: updatedIds, isBookmarked: updatedIds.length > 0 });
                            }
                            await renderList(boardId);
                        } catch (err) {
                            showListError(err.message || 'Could not update board.');
                            btn.disabled = false;
                        }
                    });
                });
            } catch (err) {
                listEl.innerHTML = `<div class="py-4 text-center text-xs text-red-400">${escapeHtml(err.message || 'Failed to load boards.')}</div>`;
            }
        }

        formEl.addEventListener('submit', async (e) => {
            e.preventDefault();
            showError('');
            const name = inputEl.value.trim();
            if (!name) {
                inputEl.focus();
                return;
            }
            createBtn.disabled = true;
            try {
                if (formMode.type === 'rename' && formMode.boardId) {
                    await renameBoard(formMode.boardId, name);
                    inputEl.value = '';
                    updateCreateBtnState();
                    await renderList();
                    showView('list');
                } else {
                    const newBoard = await createBoard(name);
                    await addClipToBoard(newBoard.id, clipId, slug);
                    inputEl.value = '';
                    updateCreateBtnState();
                    const updatedIds = await getBoardsForClip(clipId);
                    if (typeof onChange === 'function') {
                        onChange({ clipId, boardIds: updatedIds, isBookmarked: updatedIds.length > 0 });
                    }
                    await renderList(newBoard.id);
                    showView('list');
                    listEl.scrollTop = listEl.scrollHeight;
                }
            } catch (err) {
                showError(err.message || (formMode.type === 'rename' ? 'Could not rename board.' : 'Could not create board.'));
                updateCreateBtnState();
            }
        });

        await renderList();

        // Populate Audio row lazily using already-previewed clip or first clip of the episode
        const audioCellEl = overlay.querySelector('[data-picker-audio-cell]');
        if (audioCellEl && !cachedAudioLabel && typeof getAudioInfo === 'function') {
            Promise.resolve(getAudioInfo()).then(info => {
                if (!overlay.isConnected || !audioCellEl.isConnected) return;
                let label = '';
                if (typeof info === 'string') {
                    label = info.trim();
                } else if (info && Array.isArray(info.tracks)) {
                    label = formatAudioTracksLabel(info.tracks);
                } else if (info && typeof info.isDualAudio === 'boolean') {
                    label = info.isDualAudio ? 'Dual (JP / EN)' : 'Single audio';
                }
                if (label) {
                    if (epCacheKey) episodeAudioCache.set(epCacheKey, label);
                    audioCellEl.textContent = label;
                    audioCellEl.classList.remove('text-slate-500');
                    audioCellEl.classList.add('text-slate-200');
                } else {
                    audioCellEl.textContent = 'Unknown';
                }
            }).catch(() => {
                if (overlay.isConnected && audioCellEl.isConnected) {
                    audioCellEl.textContent = 'Unknown';
                }
            });
        }
    }

    window.ClipboardStore = {
        DEFAULT_BOARD_ID,
        DEFAULT_BOARD_NAME,
        MAX_CLIPS_PER_BOARD,
        MAX_BOARD_NAME_LEN,
        openDB,
        getBoards,
        getBoardCounts,
        createBoard,
        renameBoard,
        deleteBoard,
        setBoardCover,
        pickBoardCoverItem,
        getItemsInBoard,
        getAllBoardItems,
        getBoardCovers,
        getBoardsForClip,
        getAllBookmarkedClipIds,
        addClipToBoard,
        removeClipFromBoard,
        toggleClipInBoard,
        logDownload,
        getHistory,
        deleteHistoryItem,
        clearHistory,
        resolveClips,
        formatAudioTracksLabel,
        trackGA,
        openBoardPicker,
        closeBoardPicker
    };
})();
