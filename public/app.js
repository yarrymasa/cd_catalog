/* ==========================================================================
   Discoteca — Pure Vanilla JavaScript PWA
   Features:
   - Rear-camera EAN/UPC barcode scanner (html5-qrcode CDN, playsinline & muted)
   - MusicBrainz public API client with strict 1 req/sec FIFO rate limiter
   - Cover Art Archive download & local storage as offline Blob in IndexedDB
   - navigator.storage.persist() on startup + storage quota indicator
   - Diacritic-insensitive collection search, sorting, grid/list views
   - Full JSON backup export & validated import (merge or replace)
   - Service worker registration, in-app install prompt (Android & iOS Safari)
   ========================================================================== */

'use strict';

(function () {
  // ------------------------------------------------------------------------
  // Constants & Global State
  // ------------------------------------------------------------------------
  const DB_NAME = 'DiscotecaDB';
  const DB_VERSION = 1;
  const STORE_NAME = 'cds';
  const MB_BASE = 'https://musicbrainz.org/ws/2';
  const CAA_BASE = 'https://coverartarchive.org';
  const MB_MIN_INTERVAL_MS = 1100; // Strict >= 1 request per second
  const MAX_COVER_PX = 520;
  const THEME_KEY = 'discoteca-theme';
  const LAYOUT_KEY = 'discoteca-layout';

  const state = {
    db: null,
    cds: [],
    currentView: 'collection',
    layout: loadPref(LAYOUT_KEY, 'grid'),
    theme: loadPref(THEME_KEY, 'system'),
    searchQuery: '',
    sortBy: 'addedDesc',
    activeDetailId: null,
    pendingImportItems: null,
    // Scanner state
    qrScanner: null,
    scannerActive: false,
    scannerVideoObserver: null,
    torchEnabled: false,
    lastScannedCode: '',
    lastScannedAt: 0,
    // PWA install prompt
    deferredPrompt: null,
    isStandalone: false,
    isIOS: false,
    // Storage persistence status
    storagePersisted: null,
    storageEstimate: null,
    // Object URL registry to avoid memory leaks
    objectUrls: new Map(),
    // Audio context for subtle scan beep
    audioCtx: null
  };

  // MusicBrainz request queue (strict 1 req/s)
  const mbQueue = {
    chain: Promise.resolve(),
    lastRequestAt: 0
  };

  // ------------------------------------------------------------------------
  // Small Helpers
  // ------------------------------------------------------------------------
  function $(id) {
    return document.getElementById(id);
  }

  function loadPref(key, fallback) {
    try {
      return localStorage.getItem(key) || fallback;
    } catch {
      return fallback;
    }
  }

  function savePref(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }

  function normalizeText(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  function normalizeBarcode(raw) {
    return String(raw || '').replace(/[^0-9]/g, '');
  }

  function escapeLucene(term) {
    return String(term || '')
      .replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1')
      .trim();
  }

  function generateId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'cd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1).replace('.', ',') + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2).replace('.', ',') + ' MB';
  }

  function formatDatePT(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat('pt-PT', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      }).format(d);
    } catch {
      return d.toISOString().slice(0, 10);
    }
  }

  function makeDuplicateKey(cd) {
    const artist = normalizeText(cd.artist);
    const title = normalizeText(cd.title);
    return `${artist}::${title}`;
  }

  function isAlreadyInCollection(candidate) {
    const mbid = candidate.mbid ? String(candidate.mbid) : '';
    const barcode = normalizeBarcode(candidate.barcode);
    const key = makeDuplicateKey(candidate);

    return state.cds.some((existing) => {
      if (mbid && existing.mbid && existing.mbid === mbid) return true;
      if (barcode && barcode.length >= 8 && normalizeBarcode(existing.barcode) === barcode) {
        return true;
      }
      if (key !== '::' && makeDuplicateKey(existing) === key) return true;
      return false;
    });
  }

  function showToast(message, variant) {
    const container = $('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = 'toast' + (variant ? ' is-' + variant : '');
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(-6px)';
      toast.style.transition = 'opacity 180ms ease, transform 180ms ease';
      setTimeout(() => toast.remove(), 200);
    }, variant === 'error' ? 4200 : 2800);
  }

  function setNotice(el, message, variant) {
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'inline-notice';
      return;
    }
    el.hidden = false;
    el.textContent = message;
    el.className = 'inline-notice' + (variant ? ' is-' + variant : '');
  }

  function createSvgIcon(type) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    if (type === 'disc') {
      svg.setAttribute('width', '28');
      svg.setAttribute('height', '28');
      const c1 = document.createElementNS(ns, 'circle');
      c1.setAttribute('cx', '12');
      c1.setAttribute('cy', '12');
      c1.setAttribute('r', '9');
      const c2 = document.createElementNS(ns, 'circle');
      c2.setAttribute('cx', '12');
      c2.setAttribute('cy', '12');
      c2.setAttribute('r', '2.5');
      svg.appendChild(c1);
      svg.appendChild(c2);
    } else if (type === 'chevron') {
      svg.setAttribute('width', '18');
      svg.setAttribute('height', '18');
      const p = document.createElementNS(ns, 'polyline');
      p.setAttribute('points', '9 18 15 12 9 6');
      svg.appendChild(p);
    } else if (type === 'check') {
      svg.setAttribute('width', '15');
      svg.setAttribute('height', '15');
      const p = document.createElementNS(ns, 'polyline');
      p.setAttribute('points', '20 6 9 17 4 12');
      svg.appendChild(p);
    }

    return svg;
  }

  // Play crisp feedback beep & gentle vibration on barcode scan
  function triggerScanFeedback() {
    const toggle = $('toggle-scan-sound');
    if (!toggle || !toggle.checked) return;

    try {
      if (navigator.vibrate) navigator.vibrate(70);
    } catch {
      // Ignore vibration errors
    }

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!state.audioCtx) state.audioCtx = new AudioCtx();
      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume().catch(() => {});
      }
      const osc = state.audioCtx.createOscillator();
      const gain = state.audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1046.5, state.audioCtx.currentTime);
      gain.gain.setValueAtTime(0.08, state.audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, state.audioCtx.currentTime + 0.14);
      osc.connect(gain);
      gain.connect(state.audioCtx.destination);
      osc.start();
      osc.stop(state.audioCtx.currentTime + 0.15);
    } catch {
      // Ignore audio errors
    }
  }

  // ------------------------------------------------------------------------
  // Object URL Registry (for IndexedDB Cover Blobs)
  // ------------------------------------------------------------------------
  function getCoverUrl(cd) {
    if (!cd || !(cd.coverBlob instanceof Blob)) return null;
    if (state.objectUrls.has(cd.id)) {
      const cached = state.objectUrls.get(cd.id);
      if (cached.blob === cd.coverBlob) return cached.url;
      URL.revokeObjectURL(cached.url);
    }
    const url = URL.createObjectURL(cd.coverBlob);
    state.objectUrls.set(cd.id, { blob: cd.coverBlob, url });
    return url;
  }

  function revokeCoverUrl(id) {
    if (state.objectUrls.has(id)) {
      URL.revokeObjectURL(state.objectUrls.get(id).url);
      state.objectUrls.delete(id);
    }
  }

  function revokeAllCoverUrls() {
    for (const entry of state.objectUrls.values()) {
      URL.revokeObjectURL(entry.url);
    }
    state.objectUrls.clear();
  }

  // ------------------------------------------------------------------------
  // IndexedDB Persistence Layer
  // ------------------------------------------------------------------------
  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB não é suportado neste navegador.'));
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('artist', 'artist', { unique: false });
          store.createIndex('title', 'title', { unique: false });
          store.createIndex('year', 'year', { unique: false });
          store.createIndex('barcode', 'barcode', { unique: false });
          store.createIndex('mbid', 'mbid', { unique: false });
          store.createIndex('addedAt', 'addedAt', { unique: false });
        }
      };

      request.onsuccess = (event) => {
        resolve(event.target.result);
      };

      request.onerror = () => {
        reject(request.error || new Error('Erro ao abrir IndexedDB.'));
      };
    });
  }

  function dbGetAll() {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
  }

  function dbPut(record) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve(record);
      tx.onerror = () => reject(tx.error);
    });
  }

  function dbDelete(id) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function dbClear() {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function dbBulkWrite(records, replaceAll) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      if (replaceAll) store.clear();
      for (const rec of records) {
        store.put(rec);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function requestPersistentStorage(interactive) {
    if (!navigator.storage) return;
    try {
      let persisted = false;
      if (typeof navigator.storage.persisted === 'function') {
        persisted = await navigator.storage.persisted();
      }
      if (!persisted && typeof navigator.storage.persist === 'function') {
        persisted = await navigator.storage.persist();
      }
      state.storagePersisted = persisted;
      if (interactive) {
        showToast(
          persisted
            ? 'Armazenamento persistente ativado.'
            : 'O navegador manteve o armazenamento temporário. Instale a app para maior proteção.',
          persisted ? 'success' : ''
        );
      }
    } catch {
      state.storagePersisted = false;
    }

    try {
      if (typeof navigator.storage.estimate === 'function') {
        state.storageEstimate = await navigator.storage.estimate();
      }
    } catch {
      state.storageEstimate = null;
    }

    renderBackupStats();
  }

  // ------------------------------------------------------------------------
  // Image Blob Utilities (Compression & Base64 Conversion)
  // ------------------------------------------------------------------------
  async function compressBlobToJpeg(blob, maxSize = MAX_COVER_PX, quality = 0.84) {
    if (!(blob instanceof Blob) || !blob.type.startsWith('image/')) return null;

    // Try bitmap resize for fast low-memory compression
    try {
      const imgUrl = URL.createObjectURL(blob);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Falha ao decodificar imagem'));
        el.src = imgUrl;
      });
      URL.revokeObjectURL(imgUrl);

      let { naturalWidth: w, naturalHeight: h } = img;
      if (!w || !h) return blob;

      if (w <= maxSize && h <= maxSize && blob.size < 90 * 1024) {
        return blob;
      }

      const scale = Math.min(1, maxSize / Math.max(w, h));
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      const compressed = await new Promise((resolve) => {
        canvas.toBlob((out) => resolve(out), 'image/jpeg', quality);
      });
      return compressed || blob;
    } catch {
      return blob;
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  function dataUrlToBlob(dataUrl) {
    if (typeof dataUrl !== 'string') return null;
    const match = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
    if (!match) return null;
    try {
      const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
      const binary = atob(match[2].replace(/\s+/g, ''));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new Blob([bytes], { type: mime });
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------------
  // MusicBrainz Public API (Strict 1 request/second FIFO Queue)
  // ------------------------------------------------------------------------
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function enqueueMusicBrainzRequest(url, onWaiting) {
    const job = mbQueue.chain.then(async () => {
      const now = Date.now();
      const waitMs = mbQueue.lastRequestAt + MB_MIN_INTERVAL_MS - now;
      if (waitMs > 0) {
        if (typeof onWaiting === 'function') onWaiting(waitMs);
        await sleep(waitMs);
      }

      mbQueue.lastRequestAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 14000);

      try {
        let res = await fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal
        });

        // Respect rate-limit responses (429 / 503) with a single polite retry
        if (res.status === 429 || res.status === 503) {
          await sleep(1600);
          mbQueue.lastRequestAt = Date.now();
          res = await fetch(url, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: controller.signal
          });
        }

        if (!res.ok) {
          throw new Error(`MusicBrainz devolveu erro HTTP ${res.status}.`);
        }

        return await res.json();
      } finally {
        clearTimeout(timer);
      }
    });

    mbQueue.chain = job.catch(() => {});
    return job;
  }

  function mapRelease(rel) {
    const artistCredit = Array.isArray(rel['artist-credit'])
      ? rel['artist-credit']
          .map((item) => (item.name || (item.artist && item.artist.name) || '') + (item.joinphrase || ''))
          .join('')
          .trim()
      : '';

    const labelInfo = Array.isArray(rel['label-info']) ? rel['label-info'] : [];
    const firstLabel = labelInfo.find((li) => li && li.label && li.label.name);
    const labelName = firstLabel ? firstLabel.label.name : '';

    const dateStr = rel.date || (rel['release-group'] && rel['release-group']['first-release-date']) || '';
    const yearMatch = /^(\d{4})/.exec(dateStr);

    const media = Array.isArray(rel.media) ? rel.media : [];
    const format = media.map((m) => m.format).filter(Boolean).join(' + ') || 'CD';
    const trackCount = media.reduce((sum, m) => sum + (Number(m['track-count']) || 0), 0);

    return {
      mbid: rel.id || '',
      releaseGroupId: (rel['release-group'] && rel['release-group'].id) || '',
      title: rel.title || 'Sem título',
      artist: artistCredit || 'Artista desconhecido',
      year: yearMatch ? yearMatch[1] : '',
      label: labelName,
      country: rel.country || '',
      barcode: rel.barcode || '',
      format,
      trackCount
    };
  }

  async function searchMusicBrainzByBarcode(rawCode, onWaiting) {
    const code = normalizeBarcode(rawCode);
    if (!code || code.length < 8) {
      throw new Error('Introduza um código EAN/UPC válido (mínimo 8 dígitos).');
    }

    const url = `${MB_BASE}/release/?query=barcode:${encodeURIComponent(code)}&fmt=json&limit=10`;
    const data = await enqueueMusicBrainzRequest(url, onWaiting);
    let releases = Array.isArray(data.releases) ? data.releases : [];

    // Fallback: EAN-13 leading zero -> UPC-12
    if (releases.length === 0 && code.length === 13 && code.startsWith('0')) {
      const upc = code.slice(1);
      const upcUrl = `${MB_BASE}/release/?query=barcode:${encodeURIComponent(upc)}&fmt=json&limit=10`;
      const upcData = await enqueueMusicBrainzRequest(upcUrl, onWaiting);
      releases = Array.isArray(upcData.releases) ? upcData.releases : [];
    }

    // Fallback: UPC-12 -> EAN-13 with leading zero
    if (releases.length === 0 && code.length === 12) {
      const ean = '0' + code;
      const eanUrl = `${MB_BASE}/release/?query=barcode:${encodeURIComponent(ean)}&fmt=json&limit=10`;
      const eanData = await enqueueMusicBrainzRequest(eanUrl, onWaiting);
      releases = Array.isArray(eanData.releases) ? eanData.releases : [];
    }

    return releases.map((r) => {
      const mapped = mapRelease(r);
      if (!mapped.barcode) mapped.barcode = code;
      return mapped;
    });
  }

  async function searchMusicBrainzByText(artist, album, onWaiting) {
    const cleanArtist = artist.trim();
    const cleanAlbum = album.trim();
    const parts = [];

    if (cleanArtist) parts.push(`artist:(${escapeLucene(cleanArtist)})`);
    if (cleanAlbum) parts.push(`release:(${escapeLucene(cleanAlbum)})`);

    if (parts.length === 0) {
      throw new Error('Escreva pelo menos o nome do artista ou do álbum.');
    }

    const query = parts.join(' AND ');
    const url = `${MB_BASE}/release/?query=${encodeURIComponent(query)}&fmt=json&limit=18`;
    const data = await enqueueMusicBrainzRequest(url, onWaiting);
    const releases = Array.isArray(data.releases) ? data.releases : [];
    return releases.map(mapRelease);
  }

  // Cover Art Archive fetcher returning offline Blob (resizing to crisp JPEG)
  async function fetchCoverArtBlob(mbid, releaseGroupId) {
    const candidates = [];
    if (mbid) {
      candidates.push(`${CAA_BASE}/release/${encodeURIComponent(mbid)}/front-250`);
      candidates.push(`${CAA_BASE}/release/${encodeURIComponent(mbid)}/front-500`);
    }
    if (releaseGroupId) {
      candidates.push(`${CAA_BASE}/release-group/${encodeURIComponent(releaseGroupId)}/front-250`);
    }

    for (const url of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (res.ok) {
          const blob = await res.blob();
          if (blob && blob.size > 0 && blob.type.startsWith('image/')) {
            clearTimeout(timer);
            return await compressBlobToJpeg(blob);
          }
        }
      } catch {
        // Continue to next fallback URL
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  // ------------------------------------------------------------------------
  // Adding a Release from MusicBrainz (with Offline Cover Blob)
  // ------------------------------------------------------------------------
  async function saveMusicBrainzRelease(release, triggerBtn) {
    if (isAlreadyInCollection(release)) {
      showToast('Este CD já está na sua coleção.', '');
      return false;
    }

    const originalText = triggerBtn ? triggerBtn.textContent : '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'A guardar capa…';
    }

    let coverBlob = null;
    if (navigator.onLine) {
      coverBlob = await fetchCoverArtBlob(release.mbid, release.releaseGroupId);
    }

    const record = {
      id: generateId(),
      mbid: release.mbid || '',
      releaseGroupId: release.releaseGroupId || '',
      title: release.title || 'Sem título',
      artist: release.artist || 'Artista desconhecido',
      year: release.year || '',
      label: release.label || '',
      country: release.country || '',
      barcode: normalizeBarcode(release.barcode),
      format: release.format || 'CD',
      trackCount: Number(release.trackCount) || 0,
      location: '',
      notes: '',
      coverBlob,
      addedAt: new Date().toISOString()
    };

    try {
      await dbPut(record);
      state.cds.push(record);
      renderCollection();
      renderBackupStats();

      showToast(
        coverBlob
          ? `«${record.title}» guardado com capa offline.`
          : `«${record.title}» guardado (sem capa disponível no Cover Art Archive).`,
        'success'
      );

      if (triggerBtn) {
        replaceButtonWithSavedNote(triggerBtn);
      }
      return true;
    } catch (err) {
      showToast('Erro ao guardar no dispositivo: ' + (err.message || err), 'error');
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = originalText || 'Adicionar';
      }
      return false;
    }
  }

  function replaceButtonWithSavedNote(btn) {
    const note = document.createElement('span');
    note.className = 'saved-note';
    note.appendChild(createSvgIcon('check'));
    const txt = document.createElement('span');
    txt.textContent = 'Na coleção';
    note.appendChild(txt);
    btn.replaceWith(note);
  }

  // ------------------------------------------------------------------------
  // Rendering: Collection View
  // ------------------------------------------------------------------------
  function getFilteredAndSortedCDs() {
    const q = normalizeText(state.searchQuery);
    let list = state.cds;

    if (q) {
      list = list.filter((cd) => {
        const hay = [
          cd.artist,
          cd.title,
          cd.year,
          cd.label,
          cd.barcode,
          cd.location,
          cd.notes,
          cd.country
        ]
          .map(normalizeText)
          .join(' ');
        return hay.includes(q);
      });
    }

    const sorted = list.slice();
    sorted.sort((a, b) => {
      switch (state.sortBy) {
        case 'artistAsc': {
          const cmp = (a.artist || '').localeCompare(b.artist || '', 'pt', { sensitivity: 'base' });
          return cmp !== 0 ? cmp : (a.title || '').localeCompare(b.title || '', 'pt', { sensitivity: 'base' });
        }
        case 'titleAsc':
          return (a.title || '').localeCompare(b.title || '', 'pt', { sensitivity: 'base' });
        case 'yearDesc':
          return (parseInt(b.year, 10) || 0) - (parseInt(a.year, 10) || 0);
        case 'yearAsc':
          return (parseInt(a.year, 10) || 9999) - (parseInt(b.year, 10) || 9999);
        case 'addedDesc':
        default:
          return String(b.addedAt || '').localeCompare(String(a.addedAt || ''));
      }
    });

    return sorted;
  }

  function buildCoverFallback(title) {
    const fallback = document.createElement('div');
    fallback.className = 'cd-cover-fallback';
    fallback.appendChild(createSvgIcon('disc'));
    const label = document.createElement('span');
    label.className = 'cd-cover-fallback-text';
    label.textContent = title || 'CD';
    fallback.appendChild(label);
    return fallback;
  }

  function renderCollection() {
    const total = state.cds.length;
    const withCovers = state.cds.filter((cd) => cd.coverBlob instanceof Blob).length;
    const artistCount = new Set(state.cds.map((cd) => normalizeText(cd.artist)).filter(Boolean)).size;

    const statsEl = $('collection-stats');
    statsEl.textContent = '';
    const countSpan = document.createElement('span');
    countSpan.className = 'tabular';
    countSpan.textContent = total === 1 ? '1 CD' : `${total} CDs`;
    statsEl.appendChild(countSpan);

    if (total > 0) {
      const sep1 = document.createElement('span');
      sep1.setAttribute('aria-hidden', 'true');
      sep1.textContent = '·';
      const covSpan = document.createElement('span');
      covSpan.className = 'tabular';
      covSpan.textContent = withCovers === 1 ? '1 com capa offline' : `${withCovers} com capa offline`;
      const sep2 = document.createElement('span');
      sep2.setAttribute('aria-hidden', 'true');
      sep2.textContent = '·';
      const artSpan = document.createElement('span');
      artSpan.className = 'tabular';
      artSpan.textContent = artistCount === 1 ? '1 artista' : `${artistCount} artistas`;
      statsEl.append(sep1, covSpan, sep2, artSpan);
    }

    const toolbar = $('collection-toolbar');
    const emptyEl = $('collection-empty');
    const noResEl = $('collection-no-results');
    const gridEl = $('collection-grid');
    const filterSummary = $('filter-summary');

    if (total === 0) {
      toolbar.hidden = true;
      emptyEl.hidden = false;
      noResEl.hidden = true;
      filterSummary.hidden = true;
      gridEl.textContent = '';
      revokeAllCoverUrls();
      return;
    }

    toolbar.hidden = false;
    emptyEl.hidden = true;

    const items = getFilteredAndSortedCDs();
    gridEl.className = 'cd-grid' + (state.layout === 'list' ? ' is-list' : '');
    gridEl.textContent = '';

    if (state.searchQuery.trim()) {
      filterSummary.hidden = false;
      filterSummary.textContent = `A mostrar ${items.length} de ${total} ${total === 1 ? 'CD' : 'CDs'}.`;
    } else {
      filterSummary.hidden = true;
    }

    if (items.length === 0) {
      noResEl.hidden = false;
      return;
    }
    noResEl.hidden = true;

    const frag = document.createDocumentFragment();
    for (const cd of items) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'cd-card';
      card.addEventListener('click', () => openDetailModal(cd.id));

      const coverWrap = document.createElement('div');
      coverWrap.className = 'cd-cover';

      const coverUrl = getCoverUrl(cd);
      if (coverUrl) {
        const img = document.createElement('img');
        img.src = coverUrl;
        img.alt = `Capa de ${cd.title} de ${cd.artist}`;
        img.loading = 'lazy';
        img.decoding = 'async';
        img.addEventListener('error', () => {
          coverWrap.textContent = '';
          coverWrap.appendChild(buildCoverFallback(cd.title));
        });
        coverWrap.appendChild(img);
      } else {
        coverWrap.appendChild(buildCoverFallback(cd.title));
      }

      const info = document.createElement('div');
      info.className = 'cd-info';

      const titleEl = document.createElement('h3');
      titleEl.className = 'cd-title';
      titleEl.textContent = cd.title;

      const artistEl = document.createElement('p');
      artistEl.className = 'cd-artist';
      artistEl.textContent = cd.artist;

      const metaParts = [cd.year, cd.label].filter(Boolean);
      const metaEl = document.createElement('p');
      metaEl.className = 'cd-meta';
      metaEl.textContent = metaParts.join(' · ') || cd.format || 'CD';

      info.append(titleEl, artistEl, metaEl);

      const chevron = createSvgIcon('chevron');
      chevron.classList.add('cd-list-chevron');

      card.append(coverWrap, info, chevron);
      frag.appendChild(card);
    }

    gridEl.appendChild(frag);
  }

  // ------------------------------------------------------------------------
  // Rendering: MusicBrainz Search / Barcode Results
  // ------------------------------------------------------------------------
  function renderReleaseResults(container, releases) {
    container.textContent = '';
    if (!releases || releases.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'panel-desc';
      empty.style.margin = '8px 0 0';
      empty.textContent = 'Nenhum lançamento encontrado no MusicBrainz. Tente outros termos ou adicione manualmente.';
      container.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const rel of releases) {
      const card = document.createElement('article');
      card.className = 'result-card';

      const coverBox = document.createElement('div');
      coverBox.className = 'result-cover';
      coverBox.appendChild(createSvgIcon('disc'));

      if (rel.mbid && navigator.onLine) {
        const img = document.createElement('img');
        img.src = `${CAA_BASE}/release/${encodeURIComponent(rel.mbid)}/front-250`;
        img.alt = `Capa de ${rel.title}`;
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        img.style.display = 'none';
        img.addEventListener('load', () => {
          coverBox.textContent = '';
          img.style.display = 'block';
          coverBox.appendChild(img);
        }, { once: true });
        img.addEventListener('error', () => {
          img.remove();
        }, { once: true });
        coverBox.appendChild(img);
      }

      const body = document.createElement('div');
      body.className = 'result-body';

      const title = document.createElement('h3');
      title.className = 'result-title';
      title.textContent = rel.title;

      const artist = document.createElement('p');
      artist.className = 'result-artist';
      artist.textContent = rel.artist;

      const metaParts = [
        rel.year,
        rel.label,
        rel.country,
        rel.format,
        rel.trackCount > 0 ? `${rel.trackCount} faixas` : ''
      ].filter(Boolean);

      const meta = document.createElement('p');
      meta.className = 'result-meta';
      meta.textContent = metaParts.join(' · ') || 'Lançamento';

      const actionRow = document.createElement('div');
      actionRow.className = 'result-action';

      if (isAlreadyInCollection(rel)) {
        const note = document.createElement('span');
        note.className = 'saved-note';
        note.appendChild(createSvgIcon('check'));
        const txt = document.createElement('span');
        txt.textContent = 'Na coleção';
        note.appendChild(txt);
        actionRow.appendChild(note);
      } else {
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'btn-primary btn-sm';
        addBtn.textContent = 'Adicionar';
        addBtn.addEventListener('click', () => saveMusicBrainzRelease(rel, addBtn));
        actionRow.appendChild(addBtn);
      }

      body.append(title, artist, meta, actionRow);
      card.append(coverBox, body);
      frag.appendChild(card);
    }

    container.appendChild(frag);
  }

  // ------------------------------------------------------------------------
  // Camera Barcode Scanner (html5-qrcode CDN)
  // ------------------------------------------------------------------------
  function enforceInlineVideoAttributes(container) {
    if (!container) return;
    const apply = () => {
      const videos = container.querySelectorAll('video');
      for (const video of videos) {
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.setAttribute('muted', '');
        video.setAttribute('autoplay', '');
        video.playsInline = true;
        video.muted = true;
      }
    };
    apply();
    if (state.scannerVideoObserver) state.scannerVideoObserver.disconnect();
    state.scannerVideoObserver = new MutationObserver(apply);
    state.scannerVideoObserver.observe(container, { childList: true, subtree: true });
  }

  function getScannerFormats() {
    if (!window.Html5QrcodeSupportedFormats) return undefined;
    const F = window.Html5QrcodeSupportedFormats;
    return [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128].filter((v) => v !== undefined);
  }

  async function startScanner() {
    const msgEl = $('scanner-message');
    const readerEl = $('qr-reader');
    setNotice(msgEl, '', '');

    if (!window.Html5Qrcode) {
      setNotice(
        msgEl,
        navigator.onLine
          ? 'A biblioteca de leitura de código de barras (html5-qrcode) ainda não carregou. Recarregue a página ou introduza o código manualmente.'
          : 'Sem ligação e sem cópia em cache da biblioteca html5-qrcode. Introduza o código de barras manualmente.',
        'error'
      );
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setNotice(
        msgEl,
        'A câmara não está disponível neste contexto (requer HTTPS e permissão no navegador). Use a entrada manual.',
        'error'
      );
      return;
    }

    if (state.scannerActive) return;

    enforceInlineVideoAttributes(readerEl);

    const formats = getScannerFormats();
    const scanner = new window.Html5Qrcode('qr-reader', formats ? { formatsToSupport: formats, verbose: false } : false);
    state.qrScanner = scanner;

    const config = {
      fps: 12,
      qrbox: (viewW, viewH) => ({
        width: Math.max(180, Math.min(320, Math.floor(viewW * 0.78))),
        height: Math.max(96, Math.min(180, Math.floor(viewH * 0.44)))
      }),
      aspectRatio: 1.333333,
      disableFlip: false
    };

    const onSuccess = (decodedText) => {
      const code = normalizeBarcode(decodedText);
      if (code.length < 8) return;
      const now = Date.now();
      if (code === state.lastScannedCode && now - state.lastScannedAt < 3200) return;

      state.lastScannedCode = code;
      state.lastScannedAt = now;
      triggerScanFeedback();
      $('barcode-input').value = code;
      setNotice(msgEl, `Código lido: ${code}. A consultar MusicBrainz…`, 'success');
      lookupBarcode(code);
    };

    const onScanError = () => {
      // Normal frame without barcode — stay silent
    };

    try {
      // Prefer exact rear camera on Android/iOS, fallback gracefully
      try {
        await scanner.start({ facingMode: { exact: 'environment' } }, config, onSuccess, onScanError);
      } catch {
        try {
          await scanner.start({ facingMode: 'environment' }, config, onSuccess, onScanError);
        } catch {
          const cameras = await window.Html5Qrcode.getCameras();
          if (!cameras || cameras.length === 0) {
            throw new Error('Nenhuma câmara detetada no dispositivo.');
          }
          const preferred =
            cameras.find((c) => /back|rear|traseira|environment/i.test(c.label || '')) ||
            cameras[cameras.length - 1];
          await scanner.start(preferred.id, config, onSuccess, onScanError);
        }
      }

      enforceInlineVideoAttributes(readerEl);
      state.scannerActive = true;
      state.torchEnabled = false;
      $('scanner-placeholder').hidden = true;
      $('scanner-reticle').hidden = false;
      $('btn-start-scan').hidden = true;
      $('btn-stop-scan').hidden = false;

      // Detect torch support cleanly
      try {
        const capabilities = scanner.getRunningTrackCameraCapabilities();
        const hasTorch = capabilities && capabilities.torchFeature && capabilities.torchFeature().isSupported();
        const torchBtn = $('btn-toggle-torch');
        torchBtn.hidden = !hasTorch;
        torchBtn.setAttribute('aria-pressed', 'false');
      } catch {
        $('btn-toggle-torch').hidden = true;
      }
    } catch (err) {
      state.scannerActive = false;
      state.qrScanner = null;
      const errMsg = String((err && err.message) || err || '');
      let userText = 'Não foi possível aceder à câmara. Verifique as permissões do navegador ou introduza o código manualmente.';
      if (/NotAllowed|Permission/i.test(errMsg)) {
        userText = 'Permissão de câmara recusada. Ative o acesso à câmara nas definições do navegador para ler códigos de barras.';
      }
      setNotice(msgEl, userText, 'error');
    }
  }

  async function stopScanner() {
    if (state.scannerVideoObserver) {
      state.scannerVideoObserver.disconnect();
      state.scannerVideoObserver = null;
    }

    const scanner = state.qrScanner;
    state.qrScanner = null;
    state.scannerActive = false;
    state.torchEnabled = false;

    if (scanner) {
      try {
        if (scanner.isScanning) await scanner.stop();
      } catch {
        // Ignore stop errors
      }
      try {
        scanner.clear();
      } catch {
        // Ignore clear errors
      }
    }

    $('scanner-placeholder').hidden = false;
    $('scanner-reticle').hidden = true;
    $('btn-start-scan').hidden = false;
    $('btn-stop-scan').hidden = true;
    $('btn-toggle-torch').hidden = true;
  }

  async function toggleTorch() {
    if (!state.qrScanner || !state.scannerActive) return;
    try {
      const capabilities = state.qrScanner.getRunningTrackCameraCapabilities();
      const torch = capabilities && capabilities.torchFeature ? capabilities.torchFeature() : null;
      if (!torch || !torch.isSupported()) return;
      state.torchEnabled = !state.torchEnabled;
      await torch.apply(state.torchEnabled);
      const btn = $('btn-toggle-torch');
      btn.setAttribute('aria-pressed', String(state.torchEnabled));
      btn.querySelector('span').textContent = state.torchEnabled ? 'Desligar lanterna' : 'Lanterna';
    } catch {
      showToast('Não foi possível alternar a lanterna.', 'error');
    }
  }

  async function lookupBarcode(rawCode) {
    const code = normalizeBarcode(rawCode);
    const panel = $('barcode-results-panel');
    const titleEl = $('barcode-results-title');
    const statusEl = $('barcode-results-status');
    const listEl = $('barcode-results-list');
    const scannerMsg = $('scanner-message');

    if (!code || code.length < 8) {
      setNotice(scannerMsg, 'Introduza um código de barras EAN/UPC válido (mínimo 8 dígitos).', 'error');
      return;
    }

    if (!navigator.onLine) {
      setNotice(
        scannerMsg,
        'Está offline. Ligue-se à internet para consultar o MusicBrainz ou registe o CD manualmente.',
        'error'
      );
      return;
    }

    panel.hidden = false;
    titleEl.textContent = `Código ${code}`;
    statusEl.hidden = false;
    listEl.textContent = '';

    try {
      const results = await searchMusicBrainzByBarcode(code, () => {
        statusEl.querySelector('span:last-child').textContent = 'A respeitar limite de 1 pedido/segundo…';
      });
      statusEl.hidden = true;
      renderReleaseResults(listEl, results);
      if (results.length > 0) {
        setNotice(scannerMsg, `${results.length} ${results.length === 1 ? 'edição encontrada' : 'edições encontradas'} para ${code}.`, 'success');
      } else {
        setNotice(scannerMsg, `Nenhum álbum encontrado para o código ${code}. Experimente a pesquisa manual por artista.`, '');
      }
    } catch (err) {
      statusEl.hidden = true;
      setNotice(scannerMsg, err.message || 'Erro ao consultar o MusicBrainz.', 'error');
    }
  }

  // ------------------------------------------------------------------------
  // MusicBrainz Text Search View
  // ------------------------------------------------------------------------
  async function handleTextSearch(event) {
    if (event) event.preventDefault();
    const artist = $('mb-artist-input').value.trim();
    const album = $('mb-album-input').value.trim();
    const statusEl = $('mb-search-status');
    const statusText = $('mb-search-status-text');
    const errEl = $('mb-search-error');
    const listEl = $('mb-results-list');
    const searchBtn = $('btn-mb-search');

    setNotice(errEl, '', '');

    if (!artist && !album) {
      setNotice(errEl, 'Indique pelo menos um artista ou título de álbum para pesquisar.', 'error');
      return;
    }

    if (!navigator.onLine) {
      setNotice(errEl, 'Está offline. Não é possível consultar o MusicBrainz sem ligação à internet.', 'error');
      return;
    }

    statusEl.hidden = false;
    statusText.textContent = 'A consultar MusicBrainz…';
    searchBtn.disabled = true;
    listEl.textContent = '';

    try {
      const results = await searchMusicBrainzByText(artist, album, () => {
        statusText.textContent = 'Em fila — a respeitar limite de 1 pedido/segundo…';
      });
      statusEl.hidden = true;
      renderReleaseResults(listEl, results);
    } catch (err) {
      statusEl.hidden = true;
      setNotice(errEl, err.message || 'Erro ao pesquisar no MusicBrainz.', 'error');
    } finally {
      searchBtn.disabled = false;
    }
  }

  // ------------------------------------------------------------------------
  // Backup & Storage Stats View
  // ------------------------------------------------------------------------
  function renderBackupStats() {
    const total = state.cds.length;
    const withCovers = state.cds.filter((cd) => cd.coverBlob instanceof Blob).length;
    const artists = new Set(state.cds.map((cd) => normalizeText(cd.artist)).filter(Boolean)).size;

    $('stat-total-cds').textContent = String(total);
    $('stat-covers-count').textContent = String(withCovers);
    $('stat-artists-count').textContent = String(artists);

    if (state.storageEstimate && Number.isFinite(state.storageEstimate.usage)) {
      const used = formatBytes(state.storageEstimate.usage);
      const quota = Number.isFinite(state.storageEstimate.quota)
        ? ' de ' + formatBytes(state.storageEstimate.quota)
        : '';
      $('stat-storage-usage').textContent = used + quota;
    } else {
      $('stat-storage-usage').textContent = '—';
    }

    const persistEl = $('stat-storage-persist');
    const persistBtn = $('btn-request-persist');
    if (state.storagePersisted === true) {
      persistEl.textContent = 'Ativa (persistente)';
      persistEl.style.color = 'var(--success)';
      persistBtn.hidden = true;
    } else if (state.storagePersisted === false) {
      persistEl.textContent = 'Temporária';
      persistEl.style.color = 'var(--warning)';
      persistBtn.hidden = !(navigator.storage && typeof navigator.storage.persist === 'function');
    } else {
      persistEl.textContent = 'Não suportado';
      persistEl.style.color = '';
      persistBtn.hidden = true;
    }
  }

  async function exportBackupJson() {
    if (state.cds.length === 0) {
      showToast('A coleção está vazia. Adicione um CD antes de exportar.', '');
      return;
    }

    const btn = $('btn-export-json');
    const includeCovers = $('export-include-covers').checked;
    btn.disabled = true;
    const originalText = btn.querySelector('span').textContent;
    btn.querySelector('span').textContent = 'A preparar ficheiro…';

    try {
      const items = [];
      for (const cd of state.cds) {
        const entry = {
          id: cd.id,
          mbid: cd.mbid || '',
          releaseGroupId: cd.releaseGroupId || '',
          title: cd.title || '',
          artist: cd.artist || '',
          year: cd.year || '',
          label: cd.label || '',
          country: cd.country || '',
          barcode: cd.barcode || '',
          format: cd.format || 'CD',
          trackCount: Number(cd.trackCount) || 0,
          location: cd.location || '',
          notes: cd.notes || '',
          addedAt: cd.addedAt || new Date().toISOString()
        };

        if (includeCovers && cd.coverBlob instanceof Blob) {
          entry.coverDataUrl = await blobToDataUrl(cd.coverBlob);
        }
        items.push(entry);
      }

      const payload = {
        app: 'Discoteca',
        version: 1,
        exportedAt: new Date().toISOString(),
        count: items.length,
        items
      };

      const json = JSON.stringify(payload, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const dateStr = new Date().toISOString().slice(0, 10);
      const link = document.createElement('a');
      link.href = url;
      link.download = `discoteca-backup-${dateStr}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      showToast(`Backup exportado (${items.length} CDs · ${formatBytes(blob.size)}).`, 'success');
    } catch (err) {
      showToast('Erro ao exportar backup: ' + (err.message || err), 'error');
    } finally {
      btn.disabled = false;
      btn.querySelector('span').textContent = originalText;
    }
  }

  async function handleImportFileSelected(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const rawItems = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.items) ? parsed.items : null;

      if (!rawItems) {
        throw new Error('Formato de backup inválido. Selecione um ficheiro JSON exportado pela Discoteca.');
      }

      const validItems = [];
      let coverCount = 0;

      for (const raw of rawItems) {
        if (!raw || typeof raw !== 'object') continue;
        const title = String(raw.title || '').trim();
        const artist = String(raw.artist || '').trim();
        if (!title && !artist) continue;

        const coverBlob = raw.coverDataUrl ? dataUrlToBlob(raw.coverDataUrl) : null;
        if (coverBlob) coverCount++;

        validItems.push({
          id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId(),
          mbid: typeof raw.mbid === 'string' ? raw.mbid.trim() : '',
          releaseGroupId: typeof raw.releaseGroupId === 'string' ? raw.releaseGroupId.trim() : '',
          title: title || 'Sem título',
          artist: artist || 'Artista desconhecido',
          year: String(raw.year || '').replace(/[^0-9]/g, '').slice(0, 4),
          label: String(raw.label || '').trim(),
          country: String(raw.country || '').trim(),
          barcode: normalizeBarcode(raw.barcode),
          format: String(raw.format || 'CD').trim(),
          trackCount: Number(raw.trackCount) || 0,
          location: String(raw.location || '').trim(),
          notes: String(raw.notes || '').trim(),
          coverBlob,
          addedAt: typeof raw.addedAt === 'string' ? raw.addedAt : new Date().toISOString()
        });
      }

      if (validItems.length === 0) {
        throw new Error('O ficheiro não contém nenhum CD válido.');
      }

      state.pendingImportItems = validItems;
      $('import-preview-text').textContent = `Encontrados ${validItems.length} ${validItems.length === 1 ? 'CD' : 'CDs'} (${coverCount} com capa offline) em «${file.name}».`;
      $('import-preview').hidden = false;
    } catch (err) {
      state.pendingImportItems = null;
      $('import-preview').hidden = true;
      showToast(err.message || 'Não foi possível ler o ficheiro JSON.', 'error');
    }
  }

  async function confirmImport() {
    if (!state.pendingImportItems) return;
    const modeInput = document.querySelector('input[name="import-mode"]:checked');
    const mode = modeInput ? modeInput.value : 'merge';
    const incoming = state.pendingImportItems;

    try {
      if (mode === 'replace') {
        await dbBulkWrite(incoming, true);
        revokeAllCoverUrls();
        state.cds = incoming;
        showToast(`Coleção substituída (${incoming.length} CDs importados).`, 'success');
      } else {
        const existingKeys = new Set(state.cds.map(makeDuplicateKey));
        const existingBarcodes = new Set(
          state.cds.map((cd) => normalizeBarcode(cd.barcode)).filter((b) => b.length >= 8)
        );
        const existingMbids = new Set(state.cds.map((cd) => cd.mbid).filter(Boolean));

        const toAdd = [];
        for (const item of incoming) {
          const dupByMbid = item.mbid && existingMbids.has(item.mbid);
          const dupByBarcode = item.barcode && item.barcode.length >= 8 && existingBarcodes.has(item.barcode);
          const dupByKey = existingKeys.has(makeDuplicateKey(item));
          if (dupByMbid || dupByBarcode || dupByKey) continue;
          // Ensure unique id against existing records
          if (state.cds.some((c) => c.id === item.id)) item.id = generateId();
          toAdd.push(item);
          if (item.mbid) existingMbids.add(item.mbid);
          if (item.barcode && item.barcode.length >= 8) existingBarcodes.add(item.barcode);
          existingKeys.add(makeDuplicateKey(item));
        }

        if (toAdd.length > 0) {
          await dbBulkWrite(toAdd, false);
          state.cds = state.cds.concat(toAdd);
        }
        const skipped = incoming.length - toAdd.length;
        showToast(
          `Importação concluída: ${toAdd.length} novos CDs${skipped > 0 ? `, ${skipped} duplicados ignorados` : ''}.`,
          'success'
        );
      }

      state.pendingImportItems = null;
      $('import-preview').hidden = true;
      renderCollection();
      await requestPersistentStorage(false);
    } catch (err) {
      showToast('Erro ao importar backup: ' + (err.message || err), 'error');
    }
  }

  // ------------------------------------------------------------------------
  // Modals: Detail Sheet & Add/Edit Sheet
  // ------------------------------------------------------------------------
  function openModal(id) {
    const el = $(id);
    if (!el) return;
    el.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function closeModal(id) {
    const el = $(id);
    if (!el) return;
    el.hidden = true;
    const anyOpen = document.querySelector('.modal-backdrop:not([hidden])');
    if (!anyOpen) document.body.style.overflow = '';
  }

  function openDetailModal(cdId) {
    const cd = state.cds.find((item) => item.id === cdId);
    if (!cd) return;
    state.activeDetailId = cd.id;

    const coverWrap = $('detail-cover-wrap');
    coverWrap.textContent = '';
    const coverUrl = getCoverUrl(cd);
    if (coverUrl) {
      const img = document.createElement('img');
      img.src = coverUrl;
      img.alt = `Capa de ${cd.title}`;
      coverWrap.appendChild(img);
    } else {
      coverWrap.appendChild(buildCoverFallback(cd.title));
    }

    $('detail-title').textContent = cd.title;
    $('detail-artist').textContent = cd.artist;
    $('detail-meta-line').textContent = [cd.year, cd.label, cd.format].filter(Boolean).join(' · ') || 'CD';

    const specs = $('detail-specs');
    specs.textContent = '';
    const rows = [
      ['Ano', cd.year || '—'],
      ['Editora', cd.label || '—'],
      ['Código de barras', cd.barcode || '—'],
      ['País / Formato', [cd.country, cd.format].filter(Boolean).join(' · ') || '—'],
      ['Faixas', cd.trackCount > 0 ? String(cd.trackCount) : '—'],
      ['Prateleira / Local', cd.location || '—'],
      ['Capa offline', cd.coverBlob instanceof Blob ? 'Guardada no dispositivo' : 'Não guardada'],
      ['Adicionado em', formatDatePT(cd.addedAt)]
    ];

    for (const [k, v] of rows) {
      const row = document.createElement('div');
      row.className = 'stats-row';
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      if (k === 'Código de barras' || k === 'Ano' || k === 'Faixas') {
        dd.className = 'tabular';
      }
      row.append(dt, dd);
      specs.appendChild(row);
    }

    const notesWrap = $('detail-notes-wrap');
    if (cd.notes) {
      notesWrap.hidden = false;
      $('detail-notes').textContent = cd.notes;
    } else {
      notesWrap.hidden = true;
    }

    // Show "Procurar capa" only when we have a MusicBrainz ID
    $('btn-detail-fetch-cover').hidden = !cd.mbid;
    $('btn-detail-delete-ask').hidden = false;
    $('detail-delete-confirm').hidden = true;

    openModal('detail-modal');
  }

  function openEditModal(cd) {
    const isEdit = Boolean(cd);
    $('edit-modal-title').textContent = isEdit ? 'Editar CD' : 'Adicionar CD manualmente';
    $('edit-id').value = isEdit ? cd.id : '';
    $('edit-artist').value = isEdit ? cd.artist : '';
    $('edit-title').value = isEdit ? cd.title : '';
    $('edit-year').value = isEdit ? cd.year || '' : '';
    $('edit-label').value = isEdit ? cd.label || '' : '';
    $('edit-barcode').value = isEdit ? cd.barcode || '' : '';
    $('edit-location').value = isEdit ? cd.location || '' : '';
    $('edit-notes').value = isEdit ? cd.notes || '' : '';
    $('edit-cover-input').value = '';
    $('btn-edit-save').textContent = isEdit ? 'Guardar alterações' : 'Guardar CD';
    openModal('edit-modal');
    setTimeout(() => $('edit-artist').focus(), 100);
  }

  async function handleEditFormSubmit(event) {
    event.preventDefault();
    const id = $('edit-id').value.trim();
    const artist = $('edit-artist').value.trim();
    const title = $('edit-title').value.trim();

    if (!artist || !title) {
      showToast('Preencha pelo menos o artista e o título do álbum.', 'error');
      return;
    }

    const fileInput = $('edit-cover-input');
    const selectedFile = fileInput.files && fileInput.files[0];
    let uploadedBlob = null;
    if (selectedFile) {
      uploadedBlob = await compressBlobToJpeg(selectedFile);
    }

    const existing = id ? state.cds.find((c) => c.id === id) : null;
    const record = existing
      ? Object.assign({}, existing, {
          artist,
          title,
          year: $('edit-year').value.replace(/[^0-9]/g, '').slice(0, 4),
          label: $('edit-label').value.trim(),
          barcode: normalizeBarcode($('edit-barcode').value),
          location: $('edit-location').value.trim(),
          notes: $('edit-notes').value.trim(),
          coverBlob: uploadedBlob || existing.coverBlob || null
        })
      : {
          id: generateId(),
          mbid: '',
          releaseGroupId: '',
          artist,
          title,
          year: $('edit-year').value.replace(/[^0-9]/g, '').slice(0, 4),
          label: $('edit-label').value.trim(),
          country: '',
          barcode: normalizeBarcode($('edit-barcode').value),
          format: 'CD',
          trackCount: 0,
          location: $('edit-location').value.trim(),
          notes: $('edit-notes').value.trim(),
          coverBlob: uploadedBlob,
          addedAt: new Date().toISOString()
        };

    try {
      await dbPut(record);
      if (existing) {
        const idx = state.cds.findIndex((c) => c.id === existing.id);
        if (idx >= 0) state.cds[idx] = record;
        showToast('Alterações guardadas.', 'success');
      } else {
        state.cds.push(record);
        showToast(`«${record.title}» adicionado à coleção.`, 'success');
      }

      closeModal('edit-modal');
      renderCollection();
      renderBackupStats();

      if (existing && state.activeDetailId === record.id && !$('detail-modal').hidden) {
        openDetailModal(record.id);
      }
    } catch (err) {
      showToast('Erro ao guardar CD: ' + (err.message || err), 'error');
    }
  }

  // ------------------------------------------------------------------------
  // Navigation, Theme & Connectivity
  // ------------------------------------------------------------------------
  function navigateTo(viewName) {
    if (!viewName) return;
    if (state.currentView === 'scanner' && viewName !== 'scanner') {
      stopScanner();
    }

    state.currentView = viewName;

    for (const sec of document.querySelectorAll('.view')) {
      const active = sec.dataset.view === viewName;
      sec.hidden = !active;
      sec.classList.toggle('is-active', active);
    }

    for (const btn of document.querySelectorAll('[data-nav]')) {
      if (btn.classList.contains('brand')) continue;
      const active = btn.dataset.nav === viewName;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }

    if (viewName === 'backup') {
      requestPersistentStorage(false);
    }

    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function applyTheme(pref) {
    state.theme = pref;
    savePref(THEME_KEY, pref);
    const isDark =
      pref === 'dark' ||
      (pref === 'system' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);

    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    const themeMeta = $('meta-theme-color');
    if (themeMeta) themeMeta.setAttribute('content', isDark ? '#0e1014' : '#f4f5f7');
    const appleMeta = $('meta-apple-status');
    if (appleMeta) appleMeta.setAttribute('content', isDark ? 'black-translucent' : 'default');

    for (const btn of document.querySelectorAll('[data-theme-choice]')) {
      const active = btn.dataset.themeChoice === pref;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  function updateOnlineBanner() {
    $('offline-banner').hidden = navigator.onLine;
  }

  // ------------------------------------------------------------------------
  // PWA Installation (Android Chrome beforeinstallprompt + Safari iOS guide)
  // ------------------------------------------------------------------------
  function detectPWAEnvironment() {
    state.isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
    state.isIOS = /iphone|ipad|ipod/i.test(window.navigator.userAgent || '');
    updateInstallUI();
  }

  function updateInstallUI() {
    const topInstall = $('topbar-install-btn');
    const topAdd = $('topbar-add-btn');
    const backupBox = $('backup-install-box');
    const backupDesc = $('backup-install-desc');
    const backupBtn = $('btn-backup-install');

    if (state.isStandalone) {
      topInstall.hidden = true;
      topAdd.hidden = false;
      backupBox.hidden = true;
      return;
    }

    if (state.deferredPrompt) {
      topInstall.hidden = false;
      topAdd.hidden = true;
      backupBox.hidden = false;
      backupDesc.textContent = 'Instale a Discoteca para abrir em ecrã completo e consultar a sua coleção offline.';
      backupBtn.textContent = 'Instalar aplicação';
      return;
    }

    if (state.isIOS) {
      topInstall.hidden = false;
      topAdd.hidden = true;
      backupBox.hidden = false;
      backupDesc.textContent = 'No Safari iOS, toque em Partilhar e depois em «Adicionar ao ecrã principal».';
      backupBtn.textContent = 'Ver instruções iOS';
      return;
    }

    topInstall.hidden = true;
    topAdd.hidden = false;
    backupBox.hidden = true;
  }

  async function triggerInstall() {
    if (state.deferredPrompt) {
      try {
        await state.deferredPrompt.prompt();
        const choice = await state.deferredPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          state.isStandalone = true;
          state.deferredPrompt = null;
          showToast('Discoteca instalada no dispositivo.', 'success');
        }
      } catch {
        // Ignore user dismiss errors
      }
      updateInstallUI();
      return;
    }

    if (state.isIOS) {
      openModal('ios-install-modal');
    }
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .catch(() => {
          // Non-fatal in unsupported dev contexts
        });
    });
  }

  // ------------------------------------------------------------------------
  // Event Wiring
  // ------------------------------------------------------------------------
  function bindEvents() {
    // Navigation buttons
    for (const btn of document.querySelectorAll('[data-nav]')) {
      btn.addEventListener('click', () => navigateTo(btn.dataset.nav));
    }

    // Top bar CTA
    $('topbar-add-btn').addEventListener('click', () => navigateTo('scanner'));
    $('topbar-install-btn').addEventListener('click', triggerInstall);
    $('btn-backup-install').addEventListener('click', triggerInstall);

    // Collection search, sort, layout
    const searchInput = $('collection-search');
    const clearBtn = $('collection-search-clear');
    searchInput.addEventListener('input', () => {
      state.searchQuery = searchInput.value;
      clearBtn.hidden = !state.searchQuery;
      renderCollection();
    });
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      state.searchQuery = '';
      clearBtn.hidden = true;
      renderCollection();
      searchInput.focus();
    });
    $('btn-reset-filter').addEventListener('click', () => {
      searchInput.value = '';
      state.searchQuery = '';
      clearBtn.hidden = true;
      renderCollection();
    });
    $('collection-sort').addEventListener('change', (e) => {
      state.sortBy = e.target.value;
      renderCollection();
    });
    for (const btn of document.querySelectorAll('[data-layout]')) {
      btn.addEventListener('click', () => {
        state.layout = btn.dataset.layout;
        savePref(LAYOUT_KEY, state.layout);
        for (const other of document.querySelectorAll('[data-layout]')) {
          const active = other.dataset.layout === state.layout;
          other.classList.toggle('is-active', active);
          other.setAttribute('aria-pressed', String(active));
        }
        renderCollection();
      });
    }

    // Manual Add triggers
    $('btn-open-manual-add').addEventListener('click', () => openEditModal(null));
    $('btn-empty-manual').addEventListener('click', () => openEditModal(null));
    $('btn-search-manual-fallback').addEventListener('click', () => openEditModal(null));

    // Scanner actions
    $('btn-start-scan').addEventListener('click', startScanner);
    $('btn-stop-scan').addEventListener('click', stopScanner);
    $('btn-toggle-torch').addEventListener('click', toggleTorch);
    $('barcode-form').addEventListener('submit', (e) => {
      e.preventDefault();
      lookupBarcode($('barcode-input').value);
    });
    $('btn-clear-barcode-results').addEventListener('click', () => {
      $('barcode-results-panel').hidden = true;
      $('barcode-results-list').textContent = '';
      setNotice($('scanner-message'), '', '');
    });

    // MusicBrainz text search
    $('mb-search-form').addEventListener('submit', handleTextSearch);
    for (const chip of document.querySelectorAll('.quick-btn')) {
      chip.addEventListener('click', () => {
        $('mb-artist-input').value = chip.dataset.artist || '';
        $('mb-album-input').value = chip.dataset.album || '';
        handleTextSearch();
      });
    }

    // Backup & Storage actions
    $('btn-request-persist').addEventListener('click', () => requestPersistentStorage(true));
    $('btn-export-json').addEventListener('click', exportBackupJson);
    $('btn-trigger-import').addEventListener('click', () => $('import-json-input').click());
    $('import-json-input').addEventListener('change', handleImportFileSelected);
    $('btn-confirm-import').addEventListener('click', confirmImport);
    $('btn-cancel-import').addEventListener('click', () => {
      state.pendingImportItems = null;
      $('import-preview').hidden = true;
    });

    // Clear all (2-step inline confirmation)
    $('btn-clear-all-ask').addEventListener('click', () => {
      if (state.cds.length === 0) {
        showToast('A coleção já está vazia.', '');
        return;
      }
      $('clear-all-initial').hidden = true;
      $('clear-all-confirm').hidden = false;
    });
    $('btn-clear-all-cancel').addEventListener('click', () => {
      $('clear-all-confirm').hidden = true;
      $('clear-all-initial').hidden = false;
    });
    $('btn-clear-all-confirm').addEventListener('click', async () => {
      try {
        await dbClear();
        revokeAllCoverUrls();
        state.cds = [];
        $('clear-all-confirm').hidden = true;
        $('clear-all-initial').hidden = false;
        renderCollection();
        await requestPersistentStorage(false);
        showToast('Coleção apagada deste dispositivo.', 'success');
      } catch (err) {
        showToast('Erro ao limpar dados: ' + (err.message || err), 'error');
      }
    });

    // Theme selector
    for (const btn of document.querySelectorAll('[data-theme-choice]')) {
      btn.addEventListener('click', () => applyTheme(btn.dataset.themeChoice));
    }
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        if (state.theme === 'system') applyTheme('system');
      });
    }

    // Detail Sheet actions
    $('btn-detail-edit').addEventListener('click', () => {
      const cd = state.cds.find((c) => c.id === state.activeDetailId);
      if (cd) openEditModal(cd);
    });
    $('btn-detail-fetch-cover').addEventListener('click', async () => {
      const cd = state.cds.find((c) => c.id === state.activeDetailId);
      if (!cd || !cd.mbid) return;
      if (!navigator.onLine) {
        showToast('Está offline. Ligue-se à internet para transferir a capa.', 'error');
        return;
      }
      const btn = $('btn-detail-fetch-cover');
      btn.disabled = true;
      btn.textContent = 'A procurar…';
      try {
        const blob = await fetchCoverArtBlob(cd.mbid, cd.releaseGroupId);
        if (!blob) {
          showToast('Não foi encontrada capa no Cover Art Archive.', '');
        } else {
          cd.coverBlob = blob;
          await dbPut(cd);
          renderCollection();
          openDetailModal(cd.id);
          await requestPersistentStorage(false);
          showToast('Capa guardada offline com sucesso.', 'success');
        }
      } finally {
        btn.disabled = false;
        btn.textContent = 'Procurar capa';
      }
    });
    $('btn-detail-upload-cover').addEventListener('click', () => $('detail-cover-file').click());
    $('detail-cover-file').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const cd = state.cds.find((c) => c.id === state.activeDetailId);
      if (!cd) return;
      const blob = await compressBlobToJpeg(file);
      if (!blob) {
        showToast('Formato de imagem inválido.', 'error');
        return;
      }
      cd.coverBlob = blob;
      await dbPut(cd);
      renderCollection();
      openDetailModal(cd.id);
      await requestPersistentStorage(false);
      showToast('Foto da capa guardada offline.', 'success');
    });

    $('btn-detail-delete-ask').addEventListener('click', () => {
      $('btn-detail-delete-ask').hidden = true;
      $('detail-delete-confirm').hidden = false;
    });
    $('btn-detail-delete-no').addEventListener('click', () => {
      $('detail-delete-confirm').hidden = true;
      $('btn-detail-delete-ask').hidden = false;
    });
    $('btn-detail-delete-yes').addEventListener('click', async () => {
      const id = state.activeDetailId;
      if (!id) return;
      try {
        await dbDelete(id);
        revokeCoverUrl(id);
        state.cds = state.cds.filter((c) => c.id !== id);
        state.activeDetailId = null;
        closeModal('detail-modal');
        renderCollection();
        await requestPersistentStorage(false);
        showToast('CD removido da coleção.', 'success');
      } catch (err) {
        showToast('Erro ao eliminar: ' + (err.message || err), 'error');
      }
    });

    // Edit form submit
    $('cd-edit-form').addEventListener('submit', handleEditFormSubmit);

    // Close modals (buttons, backdrop click, Escape key)
    for (const btn of document.querySelectorAll('[data-close-modal]')) {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    }
    for (const backdrop of document.querySelectorAll('.modal-backdrop')) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop.id);
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const open = document.querySelector('.modal-backdrop:not([hidden])');
        if (open) closeModal(open.id);
      }
    });

    // Stop camera when tab hidden
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.scannerActive) {
        stopScanner();
      }
    });

    // Online / offline listeners
    window.addEventListener('online', updateOnlineBanner);
    window.addEventListener('offline', updateOnlineBanner);

    // PWA install prompt events
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredPrompt = e;
      updateInstallUI();
    });
    window.addEventListener('appinstalled', () => {
      state.isStandalone = true;
      state.deferredPrompt = null;
      updateInstallUI();
    });
  }

  // ------------------------------------------------------------------------
  // Initialization
  // ------------------------------------------------------------------------
  async function init() {
    applyTheme(state.theme);

    // Sync initial layout segmented toggle
    for (const btn of document.querySelectorAll('[data-layout]')) {
      const active = btn.dataset.layout === state.layout;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    detectPWAEnvironment();
    updateOnlineBanner();
    bindEvents();
    registerServiceWorker();

    try {
      state.db = await openDatabase();
      state.cds = await dbGetAll();
    } catch (err) {
      showToast('Erro ao inicializar IndexedDB: ' + (err.message || err), 'error');
    }

    renderCollection();
    await requestPersistentStorage(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
