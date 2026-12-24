/* OpenLadder Experiment Explorer — W&B / SwanLab-style static workbench.
 * Architecture:
 *   - DataProvider abstraction (StaticBinaryProvider by default; drop-in API provider ready)
 *   - 100% lossless bit-exact Float32 per-step binary trace decoder (XOR + 4-lane byte-unshuffle + gzip)
 *   - Instant preview tier for 194-run bulk aggregation + automatic full-res upgrade
 */
(function () {
  'use strict';

  const Charts = window.OpenLadderCharts;
  const DATA_BASE = document.documentElement.dataset.explorerBase || 'data/explorer';

  const PALETTE = [
    '#2563eb', '#dc2626', '#16a34a', '#d97706', '#9333ea',
    '#0891b2', '#e11d48', '#4f46e5', '#0d9488', '#ea580c',
    '#65a30d', '#7c3aed', '#0284c7', '#db2777', '#b45309',
    '#059669', '#6366f1', '#be123c', '#0e7490', '#a16207',
  ];

  const FULL_RES_AUTO_LIMIT = 36;
  const MAX_CONCURRENT_FETCH = 8;

  /* ═══════════════════════════════════════════════════════════════
   *  Binary Decoder & StaticBinaryProvider
   * ═══════════════════════════════════════════════════════════════ */

  async function gunzipIfNeeded(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') {
        throw new Error('Browser does not support DecompressionStream("gzip").');
      }
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([u8]).stream().pipeThrough(ds);
      const outBuf = await new Response(stream).arrayBuffer();
      return new Uint8Array(outBuf);
    }
    return u8;
  }

  function decodeRunTrace(u8, denseKeys) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
    if (magic !== 'OLTR') throw new Error(`Invalid trace magic: ${magic}`);
    const version = dv.getUint16(4, true);
    if (version !== 1) throw new Error(`Unsupported trace version: ${version}`);
    const numMetrics = dv.getUint16(6, true);
    const nSteps = dv.getUint32(8, true);

    let off = 12;
    const metrics = {};
    for (let m = 0; m < numMetrics; m++) {
      const mid = dv.getUint8(off);
      const enc = dv.getUint8(off + 1);
      off += 4;
      const byteLen = 4 * nSteps;
      const slice = u8.subarray(off, off + byteLen);
      off += byteLen;

      if (enc === 1) {
        const raw = new Uint8Array(byteLen);
        const n = nSteps;
        const n2 = n * 2;
        const n3 = n * 3;
        for (let i = 0; i < n; i++) {
          const j = i * 4;
          raw[j] = slice[i];
          raw[j + 1] = slice[n + i];
          raw[j + 2] = slice[n2 + i];
          raw[j + 3] = slice[n3 + i];
        }
        const u32 = new Uint32Array(raw.buffer);
        for (let i = 1; i < n; i++) u32[i] ^= u32[i - 1];
        metrics[denseKeys[mid]] = new Float32Array(raw.buffer);
      } else {
        const copy = new Uint8Array(byteLen);
        copy.set(slice);
        metrics[denseKeys[mid]] = new Float32Array(copy.buffer);
      }
    }
    return { nSteps, metrics };
  }

  function decodePreviewBundle(u8, runs, denseKeys) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
    if (magic !== 'OLPV') throw new Error(`Invalid preview magic: ${magic}`);
    const numRuns = dv.getUint16(6, true);
    let off = 8;
    const out = new Map();

    for (let r = 0; r < numRuns; r++) {
      const mCnt = dv.getUint8(off);
      off += 1;
      const runMetrics = {};
      for (let m = 0; m < mCnt; m++) {
        const mid = dv.getUint8(off);
        const pts = dv.getUint16(off + 1, true);
        off += 3;
        const steps = new Uint32Array(pts);
        for (let i = 0; i < pts; i++) {
          steps[i] = dv.getUint32(off + i * 4, true);
        }
        off += pts * 4;
        const vals = new Float32Array(pts);
        for (let i = 0; i < pts; i++) {
          vals[i] = dv.getFloat32(off + i * 4, true);
        }
        off += pts * 4;
        runMetrics[denseKeys[mid]] = { steps, values: vals };
      }
      if (runs[r]) out.set(runs[r].id, runMetrics);
    }
    return out;
  }

  class StaticBinaryProvider {
    constructor(baseUrl) {
      this.baseUrl = baseUrl.replace(/\/$/, '');
      this.manifest = null;
      this.validation = null;
      this.previewMap = null;
      this.previewPromise = null;
      this.fullTraces = new Map();
      this.inflight = new Map();
      this.queue = [];
      this.activeFetches = 0;
    }

    async init() {
      const [mResp, vResp] = await Promise.all([
        fetch(`${this.baseUrl}/manifest.json`),
        fetch(`${this.baseUrl}/validation.json`),
      ]);
      if (!mResp.ok) throw new Error(`Failed to load manifest.json (${mResp.status})`);
      if (!vResp.ok) throw new Error(`Failed to load validation.json (${vResp.status})`);
      this.manifest = await mResp.json();
      this.validation = await vResp.json();
      return this.manifest;
    }

    async ensurePreview() {
      if (this.previewMap) return this.previewMap;
      if (!this.previewPromise) {
        this.previewPromise = fetch(`${this.baseUrl}/preview.bin.gz`)
          .then((r) => {
            if (!r.ok) throw new Error(`preview.bin.gz (${r.status})`);
            return r.arrayBuffer();
          })
          .then(gunzipIfNeeded)
          .then((u8) => {
            this.previewMap = decodePreviewBundle(u8, this.manifest.runs, this.manifest.dense_keys);
            return this.previewMap;
          });
      }
      return this.previewPromise;
    }

    hasFullTrace(runId) {
      return this.fullTraces.has(runId);
    }

    getFullTrace(runId) {
      return this.fullTraces.get(runId) || null;
    }

    getPreviewTrace(runId) {
      return this.previewMap ? this.previewMap.get(runId) || null : null;
    }

    getValidation(runId) {
      return this.validation ? this.validation.runs[runId] || null : null;
    }

    loadRunTrace(runId, onProgress) {
      if (this.fullTraces.has(runId)) return Promise.resolve(this.fullTraces.get(runId));
      if (this.inflight.has(runId)) return this.inflight.get(runId);

      const promise = new Promise((resolve, reject) => {
        this.queue.push({ runId, resolve, reject, onProgress });
        this._pump();
      });
      this.inflight.set(runId, promise);
      return promise;
    }

    _pump() {
      while (this.activeFetches < MAX_CONCURRENT_FETCH && this.queue.length) {
        const job = this.queue.shift();
        this.activeFetches++;
        fetch(`${this.baseUrl}/runs/${encodeURIComponent(job.runId)}.bin.gz`)
          .then((r) => {
            if (!r.ok) throw new Error(`Run trace ${job.runId} (${r.status})`);
            return r.arrayBuffer();
          })
          .then(gunzipIfNeeded)
          .then((u8) => {
            const decoded = decodeRunTrace(u8, this.manifest.dense_keys);
            this.fullTraces.set(job.runId, decoded);
            this.inflight.delete(job.runId);
            job.resolve(decoded);
            if (job.onProgress) job.onProgress(job.runId);
          })
          .catch((err) => {
            this.inflight.delete(job.runId);
            job.reject(err);
          })
          .finally(() => {
            this.activeFetches--;
            this._pump();
          });
      }
    }
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Application State & Helpers
   * ═══════════════════════════════════════════════════════════════ */

  const TRACKS = {
    features: {
      label: 'Features',
      scales: ['1B', '2.5B', '5B', '9B', '13B', '25B'],
      match: (r) => r.role === 'main_baseline' || r.role === 'main_feature',
      defaultScale: '1B',
      defaultXAxis: 'step',
      emaForScale: (sc) => (sc === '1B' ? 0.9 : ['9B', '13B', '25B'].includes(sc) ? 0.95 : 0.92),
      singleScale: true,
    },
    baselines: {
      label: 'Baselines',
      scales: ['1B', '2.5B', '5B', '9B', '13B', '25B'],
      match: (r) => r.role === 'main_baseline',
      defaultScale: null,
      defaultXAxis: 'progress',
      emaForScale: () => 0.95,
      singleScale: false,
    },
    sweeps: {
      label: 'Sweeps',
      scales: ['1B', '2.5B', '5B', '9B'],
      match: (r) => r.tracks.includes('sweep'),
      defaultScale: '1B',
      defaultXAxis: 'tokens',
      emaForScale: (sc) => (sc === '5B' ? 0.94 : sc === '9B' ? 0.95 : 0.92),
      singleScale: true,
    },
    all: {
      label: 'All',
      scales: ['1B', '2.5B', '5B', '9B', '13B', '25B'],
      match: () => true,
      defaultScale: null,
      defaultXAxis: 'progress',
      emaForScale: () => 0.95,
      singleScale: false,
    },
  };

  const PRESET_TO_TRACK = {
    main_1b: ['features', ['1B']],
    main_2p5b: ['features', ['2.5B']],
    main_5b: ['features', ['5B']],
    main_9b: ['features', ['9B']],
    main_13b: ['features', ['13B']],
    main_25b: ['features', ['25B']],
    baselines_6: ['baselines', []],
    sweep_1b: ['sweeps', ['1B']],
    sweep_2p5b: ['sweeps', ['2.5B']],
    sweep_5b: ['sweeps', ['5B']],
    sweep_9b: ['sweeps', ['9B']],
    all_194: ['all', []],
    all_185: ['all', []],
  };

  const state = {
    theme: localStorage.getItem('ol_exp_theme') || 'light',
    sidebarOpen: true,
    activeTab: 'charts', // 'charts' | 'table' | 'scatter'
    track: 'features', // 'features' | 'baselines' | 'sweeps' | 'all'

    // Sidebar filter
    search: '',
    scales: new Set(['1B']), // empty = all available scales for current track

    // Grouping (disabled in UI; kept for engine compatibility)
    groupBy: 'none',
    groupRegex: '',
    aggCentral: 'mean',
    aggBand: 'minmax',
    showMembers: false,
    collapsedGroups: new Set(),

    // Selection & colors
    selectedIds: new Set(),
    customColors: new Map(),
    hoveredRunId: null,
    soloBackup: null,

    // Chart controls
    metricSearch: '',
    xAxis: 'step', // 'step'|'tokens'|'progress'|'flops'
    smoothAlgo: 'ema', // 'ema'|'rolling'|'gaussian'|'none'
    smoothParam: 0.92,
    showRaw: true,
    skipSteps: 200,
    logY: false,
    outlierClip: true,
    deltaMode: 'off', // 'off'|'baseline'|'run'
    deltaRefId: null,
    syncX: true,
    syncHover: true,
    cols: 3,

    // Zoom & per-card overrides
    globalXRange: null, // [min, max] | null
    cardOverrides: new Map(), // metricKey -> { xRange, yRange, logY }
    collapsedSections: new Set(),

    // Table state
    tableScope: 'selected', // 'selected'|'filtered'
    tableColGroup: 'summary', // 'summary'|'id_domains'|'ood_domains'|'id_sources'|'ood_sources'
    tableSortCol: 'iid_loss',
    tableSortAsc: true,
    tableDelta: false,

    // Scatter state
    scatterScope: 'filtered', // 'filtered'|'selected'
    scatterX: 'lr',
    scatterY: 'iid_loss',
    scatterColor: 'gbs',
    scatterLogX: true,
    scatterLogY: false,

    // Modals / Inspector
    inspectRunId: null,
    modalMetricKey: null,
  };

  const provider = new StaticBinaryProvider(DATA_BASE);
  let manifest = null;
  let runById = new Map();
  let mainBaselineByScale = new Map();
  let chartInstances = new Map(); // metricKey -> { chart, cardEl, titleEl, legendEl, metric }
  let modalChart = null;
  let scatterChart = null;
  let activeTooltipChart = null;
  let toastTimer = null;
  let pendingRenderTimer = null;

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = document.getElementById('exp-toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 2200);
  }

  function getRunColor(run) {
    if (state.customColors.has(run.id)) return state.customColors.get(run.id);
    return PALETTE[run.idx % PALETTE.length];
  }

  function getGroupColor(groupIdx) {
    return PALETTE[groupIdx % PALETTE.length];
  }

  function shortRunLabel(run) {
    if (run.role === 'main_baseline') return `${run.scale} Baseline (BS${run.gbs})`;
    if (run.role === 'main_feature') return `${run.scale} · ${run.feature_label}`;
    return `${run.scale} BS${run.gbs} LR${run.lr_str}`;
  }

  function getGroupKey(run) {
    switch (state.groupBy) {
      case 'scale': return run.scale;
      case 'feature': return run.feature_label;
      case 'role':
        return run.role === 'main_baseline' ? 'Main Baselines' : run.role === 'main_feature' ? 'Main Features' : 'Hyperparameter Sweeps';
      case 'scale_feature': return `${run.scale} · ${run.feature_label}`;
      case 'scale_gbs': return `${run.scale} · BS ${run.gbs}`;
      case 'gbs': return `BS ${run.gbs}`;
      case 'lr': return `LR ${run.lr_str}`;
      case 'regex': {
        try {
          const re = new RegExp(state.groupRegex || '(.+)');
          const m = run.id.match(re);
          if (!m) return '(unmatched)';
          return m.slice(1).filter(Boolean).join(' · ') || m[0];
        } catch {
          return '(invalid regex)';
        }
      }
      default: return null;
    }
  }

  function getXScale(run) {
    if (state.xAxis === 'tokens') return (run.gbs * manifest.sequence_length) / 1e9;
    if (state.xAxis === 'progress') return 100 / run.steps;
    if (state.xAxis === 'flops') return run.flops ? run.flops / run.steps : null;
    return 1; // step
  }

  function getTrackScaleRuns(trackId, scalesSet) {
    const cfg = TRACKS[trackId] || TRACKS.all;
    return manifest.runs.filter((r) => {
      if (!cfg.match(r)) return false;
      if (scalesSet && scalesSet.size && !scalesSet.has(r.scale)) return false;
      return true;
    });
  }

  function getFilteredRuns() {
    const q = state.search.trim().toLowerCase();
    return getTrackScaleRuns(state.track, state.scales).filter((r) => {
      if (!q) return true;
      const hay = `${r.id} ${shortRunLabel(r)} ${r.feature_label} ${r.role} bs${r.gbs}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function getSelectedRuns() {
    const out = [];
    for (const r of manifest.runs) {
      if (state.selectedIds.has(r.id)) out.push(r);
    }
    return out;
  }

  /* ═══════════════════════════════════════════════════════════════
   *  URL Hash Sync & Deep Linking
   * ═══════════════════════════════════════════════════════════════ */

  function compressIdxList(indices) {
    if (!indices.length) return '';
    const sorted = [...indices].sort((a, b) => a - b);
    const parts = [];
    let a = sorted[0];
    let b = a;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] === b + 1) b = sorted[i];
      else {
        parts.push(a === b ? `${a}` : `${a}-${b}`);
        a = b = sorted[i];
      }
    }
    parts.push(a === b ? `${a}` : `${a}-${b}`);
    return parts.join(',');
  }

  function expandIdxList(str) {
    const out = [];
    if (!str) return out;
    for (const tok of str.split(',')) {
      if (tok.includes('-')) {
        const [a, b] = tok.split('-').map(Number);
        if (Number.isInteger(a) && Number.isInteger(b)) {
          for (let i = a; i <= b; i++) out.push(i);
        }
      } else {
        const v = Number(tok);
        if (Number.isInteger(v)) out.push(v);
      }
    }
    return out;
  }

  function buildShareUrl() {
    const p = new URLSearchParams();
    const selIndices = getSelectedRuns().map((r) => r.idx);
    p.set('sel', compressIdxList(selIndices));
    if (state.track !== 'features') p.set('track', state.track);
    if (state.search) p.set('q', state.search);
    if (state.scales.size) p.set('sc', [...state.scales].join(','));
    if (state.xAxis !== 'step') p.set('x', state.xAxis);
    if (state.smoothAlgo !== 'ema') p.set('sa', state.smoothAlgo);
    p.set('sp', String(state.smoothParam));
    if (!state.showRaw) p.set('raw', '0');
    if (state.skipSteps !== 200) p.set('sk', String(state.skipSteps));
    if (state.logY) p.set('ly', '1');
    if (state.deltaMode !== 'off') {
      p.set('dm', state.deltaMode);
      if (state.deltaRefId) p.set('dr', state.deltaRefId);
    }
    if (state.cols !== 3) p.set('cols', String(state.cols));
    if (state.activeTab !== 'charts') p.set('tab', state.activeTab);
    if (state.globalXRange) {
      const a = state.globalXRange[0] != null ? state.globalXRange[0] : '';
      const b = state.globalXRange[1] != null ? state.globalXRange[1] : '';
      p.set('xr', `${a},${b}`);
    }
    if (state.inspectRunId) p.set('inspect', state.inspectRunId);
    const url = new URL(window.location.href);
    url.hash = p.toString();
    return url.toString();
  }

  function applyHashOrDefault() {
    const rawHash = window.location.hash.replace(/^#/, '');
    const rawQuery = window.location.search.replace(/^\?/, '');
    const qp = new URLSearchParams(rawQuery);
    if (qp.get('embed') === '1') {
      document.documentElement.dataset.embed = '1';
      state.cols = 2;
    }
    const raw = rawHash || rawQuery;
    if (!raw) {
      applyTrackScale('features', ['1B'], false);
      return;
    }
    const p = new URLSearchParams(raw);
    if (p.has('preset')) {
      applyPreset(p.get('preset'), false);
      return;
    }
    if (p.has('track') && TRACKS[p.get('track')]) {
      const scParam = p.get('scale') || p.get('sc');
      const scales = scParam ? scParam.split(',').filter(Boolean) : null;
      applyTrackScale(p.get('track'), scales, false);
      return;
    }
    if (p.has('run')) {
      const targetId = p.get('run');
      const run = runById.get(targetId);
      state.track = 'all';
      state.scales.clear();
      state.selectedIds.clear();
      if (run) {
        state.selectedIds.add(run.id);
        const base = mainBaselineByScale.get(run.scale);
        if (base && base.id !== run.id) state.selectedIds.add(base.id);
        state.inspectRunId = run.id;
      }
      return;
    }
    if (p.has('runs')) {
      state.track = 'all';
      state.scales.clear();
      state.selectedIds.clear();
      for (const id of p.get('runs').split(',')) {
        if (runById.has(id)) state.selectedIds.add(id);
      }
      return;
    }
    if (p.has('sel')) {
      state.track = TRACKS[p.get('track')] ? p.get('track') : 'all';
      state.scales.clear();
      state.selectedIds.clear();
      for (const idx of expandIdxList(p.get('sel'))) {
        if (manifest.runs[idx]) state.selectedIds.add(manifest.runs[idx].id);
      }
    } else {
      applyTrackScale('features', ['1B'], false);
    }

    if (p.has('q')) state.search = p.get('q');
    if (p.has('sc')) state.scales = new Set(p.get('sc').split(',').filter(Boolean));
    if (p.has('x')) state.xAxis = p.get('x');
    if (p.has('sa')) state.smoothAlgo = p.get('sa');
    if (p.has('sp')) state.smoothParam = Number(p.get('sp')) || 0;
    if (p.get('raw') === '0') state.showRaw = false;
    if (p.has('sk')) state.skipSteps = Number(p.get('sk')) || 0;
    if (p.get('ly') === '1') state.logY = true;
    if (p.has('dm')) state.deltaMode = p.get('dm');
    if (p.has('dr')) state.deltaRefId = p.get('dr');
    if (p.has('cols')) state.cols = Math.max(1, Math.min(4, Number(p.get('cols')) || 3));
    if (p.has('tab')) state.activeTab = p.get('tab');
    if (p.has('xr')) {
      const rawParts = p.get('xr').split(',');
      if (rawParts.length === 2) {
        const a = rawParts[0] !== '' && Number.isFinite(Number(rawParts[0])) ? Number(rawParts[0]) : null;
        const b = rawParts[1] !== '' && Number.isFinite(Number(rawParts[1])) ? Number(rawParts[1]) : null;
        if (a != null || b != null) state.globalXRange = [a, b];
      }
    }
    if (p.has('inspect') && runById.has(p.get('inspect'))) {
      state.inspectRunId = p.get('inspect');
    }
  }

  function applyTrackScale(trackId, explicitScales = null, triggerRender = true) {
    const cfg = TRACKS[trackId] || TRACKS.features;
    state.track = TRACKS[trackId] ? trackId : 'features';

    if (explicitScales !== null) {
      const valid = explicitScales.filter((s) => cfg.scales.includes(s));
      if (cfg.singleScale && !valid.length && cfg.defaultScale) {
        state.scales = new Set([cfg.defaultScale]);
      } else {
        state.scales = new Set(valid);
      }
    } else if (cfg.singleScale) {
      const carried = [...state.scales].filter((s) => cfg.scales.includes(s));
      state.scales = new Set([carried[0] || cfg.defaultScale]);
    } else {
      state.scales = new Set();
    }

    const runs = getTrackScaleRuns(state.track, state.scales);
    state.selectedIds = new Set(runs.map((r) => r.id));
    state.search = '';
    state.groupBy = 'none';
    state.xAxis = cfg.defaultXAxis;
    state.smoothAlgo = 'ema';
    const primaryScale = [...state.scales][0] || cfg.defaultScale;
    state.smoothParam = cfg.emaForScale(primaryScale);
    state.skipSteps = 200;
    state.globalXRange = null;
    state.cardOverrides.clear();
    state.deltaMode = 'off';
    state.deltaRefId = null;

    if (triggerRender) {
      syncControlsFromState();
      renderAll();
      ensureTracesForSelection();
    }
  }

  function applyPreset(presetId, triggerRender = true) {
    const mapped = PRESET_TO_TRACK[presetId] || PRESET_TO_TRACK.main_1b;
    applyTrackScale(mapped[0], mapped[1], triggerRender);
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Trace Loading Orchestration (Preview + Lossless Auto-Upgrade)
   * ═══════════════════════════════════════════════════════════════ */

  function updateStatusPill() {
    const pill = document.getElementById('exp-status-pill');
    const txt = document.getElementById('exp-status-text');
    const banner = document.getElementById('exp-preview-banner');
    if (!manifest) return;

    const sel = getSelectedRuns();
    let loaded = 0;
    let loading = 0;
    for (const r of sel) {
      if (provider.hasFullTrace(r.id)) loaded++;
      else if (provider.inflight.has(r.id)) loading++;
    }

    if (pill) pill.classList.toggle('is-loading', loading > 0);
    if (!sel.length) {
      if (txt) txt.textContent = `0/${manifest.total_runs} runs selected`;
      if (banner) banner.hidden = true;
    } else if (loaded === sel.length) {
      if (txt) txt.textContent = `${sel.length}/${manifest.total_runs} runs · 100% lossless`;
      if (banner) banner.hidden = true;
    } else if (loading > 0) {
      if (txt) txt.textContent = `Loading lossless (${loaded}/${sel.length})…`;
      if (banner) banner.hidden = true;
    } else {
      if (txt) txt.textContent = `${sel.length}/${manifest.total_runs} runs · preview (${loaded} lossless)`;
      if (banner) {
        banner.hidden = false;
        const msg = document.getElementById('exp-preview-msg');
        if (msg) {
          const remainBytes = sel.reduce((acc, r) => acc + (provider.hasFullTrace(r.id) ? 0 : r.bin_bytes), 0);
          msg.textContent = `Showing fast 256-pt preview for ${sel.length} selected runs (${loaded} already lossless). Zooming in or clicking the button upgrades to 100% per-step Float32 (+${(remainBytes / 1048576).toFixed(1)} MB).`;
        }
      }
    }
  }

  function scheduleChartRefresh() {
    if (pendingRenderTimer) return;
    pendingRenderTimer = requestAnimationFrame(() => {
      pendingRenderTimer = null;
      updateStatusPill();
      renderRunList();
      if (state.activeTab === 'charts') updateAllCharts();
      if (modalChart && state.modalMetricKey) renderModalChart();
    });
  }

  function getDeltaRefIdsNeeded(selRuns) {
    const refs = new Set();
    if (state.deltaMode === 'run' && state.deltaRefId && runById.has(state.deltaRefId)) {
      refs.add(state.deltaRefId);
    } else if (state.deltaMode === 'baseline') {
      for (const r of selRuns) {
        const base = mainBaselineByScale.get(r.scale);
        if (base) refs.add(base.id);
      }
    }
    return [...refs];
  }

  async function ensureTracesForSelection(forceAllFull = false) {
    const sel = getSelectedRuns();
    const extraRefs = getDeltaRefIdsNeeded(sel);
    const idsToConsider = [...new Set([...sel.map((r) => r.id), ...extraRefs])];
    if (!idsToConsider.length) {
      updateStatusPill();
      return;
    }

    // Ensure preview bundle is available quickly when > 0 runs aren't loaded yet
    const missingAny = idsToConsider.some((id) => !provider.hasFullTrace(id));
    if (missingAny && !provider.previewMap) {
      provider.ensurePreview().then(() => scheduleChartRefresh()).catch(() => {});
    }

    const shouldLoadFull = forceAllFull || idsToConsider.length <= FULL_RES_AUTO_LIMIT || Boolean(state.globalXRange);
    if (!shouldLoadFull) {
      updateStatusPill();
      return;
    }

    for (const id of idsToConsider) {
      if (!provider.hasFullTrace(id)) {
        provider
          .loadRunTrace(id, () => scheduleChartRefresh())
          .catch((err) => console.error('Trace load error', id, err));
      }
    }
    updateStatusPill();
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Series Construction for Any Metric (Dense / Val / Const / Delta / Group)
   * ═══════════════════════════════════════════════════════════════ */

  function buildRawSeriesForRun(run, metric) {
    const xScale = getXScale(run);
    if (xScale == null) return null; // e.g. FLOPs X-axis for runs without computed FLOPs

    const color = getRunColor(run);
    const label = shortRunLabel(run);

    if (metric.kind === 'const') {
      const val = run.constants[metric.key];
      if (val == null) return null;
      return {
        id: run.id,
        run,
        label,
        color,
        xScale,
        xSteps: new Uint32Array([1, run.steps]),
        rawY: new Float32Array([val, val]),
        smoothY: null,
        isVal: false,
        isConst: true,
        isPreview: false,
      };
    }

    if (metric.kind === 'val') {
      const vr = provider.getValidation(run.id);
      if (!vr) return null;
      const vals = vr.values[metric.val_idx];
      if (!vals) return null;
      return {
        id: run.id,
        run,
        label,
        color,
        xScale,
        xSteps: Uint32Array.from(vr.steps),
        rawY: Float32Array.from(vals),
        smoothY: null,
        isVal: true,
        isConst: false,
        isPreview: false,
      };
    }

    // Dense per-step metric
    const full = provider.getFullTrace(run.id);
    if (full && full.metrics[metric.key]) {
      const rawY = full.metrics[metric.key];
      const smoothY =
        state.smoothAlgo !== 'none'
          ? Charts.computeSmoothed(rawY, state.smoothAlgo, state.smoothParam, `${run.id}|${metric.key}`)
          : rawY;
      return {
        id: run.id,
        run,
        label,
        color,
        xScale,
        xSteps: null, // contiguous 1..N!
        rawY,
        smoothY,
        isVal: false,
        isConst: false,
        isPreview: false,
      };
    }

    const prev = provider.getPreviewTrace(run.id);
    if (prev && prev[metric.key]) {
      const { steps, values } = prev[metric.key];
      // Adjust EMA alpha roughly for preview density so preview visually resembles full EMA
      let smoothY = values;
      if (state.smoothAlgo === 'ema' && state.smoothParam > 0) {
        const ratio = Math.max(1, run.steps / steps.length);
        const effAlpha = Math.pow(state.smoothParam, ratio);
        smoothY = Charts.computeSmoothed(values, 'ema', effAlpha, `pv|${run.id}|${metric.key}`);
      } else if (state.smoothAlgo === 'rolling' && state.smoothParam > 1) {
        const ratio = Math.max(1, run.steps / steps.length);
        smoothY = Charts.computeSmoothed(values, 'rolling', Math.max(1, state.smoothParam / ratio), `pv|${run.id}|${metric.key}`);
      } else if (state.smoothAlgo === 'gaussian' && state.smoothParam > 0.25) {
        const ratio = Math.max(1, run.steps / steps.length);
        smoothY = Charts.computeSmoothed(values, 'gaussian', Math.max(0.5, state.smoothParam / ratio), `pv|${run.id}|${metric.key}`);
      }
      return {
        id: run.id,
        run,
        label,
        color,
        xScale,
        xSteps: steps,
        rawY: values,
        smoothY,
        isVal: false,
        isConst: false,
        isPreview: true,
      };
    }
    return null;
  }

  function buildMetricSeries(metric) {
    const sel = getSelectedRuns();
    let series = [];
    let anyPreview = false;

    // Prebuild delta reference series map if needed
    const refCache = new Map();
    const getRefForRun = (run) => {
      let refRun = null;
      if (state.deltaMode === 'run' && state.deltaRefId) {
        refRun = runById.get(state.deltaRefId) || null;
      } else if (state.deltaMode === 'baseline') {
        refRun = mainBaselineByScale.get(run.scale) || null;
      }
      if (!refRun) return null;
      if (!refCache.has(refRun.id)) {
        refCache.set(refRun.id, buildRawSeriesForRun(refRun, metric));
      }
      return refCache.get(refRun.id);
    };

    for (const run of sel) {
      let s = buildRawSeriesForRun(run, metric);
      if (!s) continue;
      if (s.isPreview) anyPreview = true;
      if (state.deltaMode !== 'off' && metric.kind !== 'const') {
        const refS = getRefForRun(run);
        if (refS) s = Charts.applyDeltaToSeries(s, refS);
      }
      series.push(s);
    }

    if (state.groupBy !== 'none' && series.length > 0) {
      const grouped = new Map();
      for (const s of series) {
        const gk = getGroupKey(s.run) || 'Other';
        if (!grouped.has(gk)) grouped.set(gk, []);
        grouped.get(gk).push(s);
      }
      const out = [];
      let gi = 0;
      for (const [gk, members] of grouped.entries()) {
        const gColor = getGroupColor(gi++);
        if (state.showMembers) {
          for (const m of members) {
            out.push({ ...m, color: gColor, isMember: true });
          }
        }
        const agg = Charts.computeGroupSeries(
          gk,
          gk,
          gColor,
          members,
          state.aggCentral,
          state.aggBand,
          metric.kind === 'val'
        );
        if (agg) out.push(agg);
      }
      series = out;
    }

    return { series, anyPreview };
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Floating Synchronized Tooltip
   * ═══════════════════════════════════════════════════════════════ */

  function hideTooltip() {
    const tip = document.getElementById('exp-tooltip');
    if (tip) tip.hidden = true;
    activeTooltipChart = null;
  }

  function snapEvalCursorX(chart, cursorX) {
    let bestX = cursorX;
    let bestDist = Infinity;
    for (const s of chart.series) {
      if (s.isMember || !s.isVal) continue;
      const ev = Charts.evalSeriesAtX(s, cursorX, false);
      if (!ev || !Number.isFinite(ev.x)) continue;
      const d = Math.abs(ev.x - cursorX);
      if (d < bestDist) {
        bestDist = d;
        bestX = ev.x;
      }
    }
    return bestX;
  }

  function showTooltipForChart(chart, metric, cursorX, clientX, clientY) {
    const tip = document.getElementById('exp-tooltip');
    if (!tip) return;
    activeTooltipChart = chart;

    const isValMetric = metric.kind === 'val';
    const effX = isValMetric ? snapEvalCursorX(chart, cursorX) : cursorX;

    const rows = [];
    for (const s of chart.series) {
      if (s.isMember) continue;
      const ev = Charts.evalSeriesAtX(s, effX, chart.smoothActive);
      if (!ev || !Number.isFinite(ev.y)) continue;
      rows.push({ s, ev });
    }
    if (!rows.length) {
      tip.hidden = true;
      return;
    }
    rows.sort((a, b) => a.ev.y - b.ev.y);

    const xLabelMap = { step: 'Step', tokens: 'Tokens', progress: 'Progress', flops: 'FLOPs' };
    const fmtHeaderX = (xv) =>
      state.xAxis === 'step'
        ? Math.round(xv).toLocaleString('en-US')
        : state.xAxis === 'tokens'
        ? `${xv.toFixed(3)}B`
        : state.xAxis === 'progress'
        ? `${xv.toFixed(2)}%`
        : xv.toExponential(3);

    const xFormatted = fmtHeaderX(effX);
    const maxRows = 12;
    const shown = rows.slice(0, maxRows);
    const deltaPrefix = state.deltaMode !== 'off' && metric.kind !== 'const' ? 'Δ ' : '';
    const tol = Math.max(1e-6, Math.abs(effX) * 1e-3);

    let html = `<div class="exp-tip-head"><span>${esc(deltaPrefix + metric.label)}</span><span>${xLabelMap[state.xAxis]}: ${esc(xFormatted)}</span></div>`;
    for (const { s, ev } of shown) {
      const valStr =
        state.deltaMode !== 'off' && metric.kind !== 'const'
          ? `${ev.y >= 0 ? '+' : ''}${Charts.formatVal(ev.y)}`
          : Charts.formatVal(ev.y);
      const isSmoothedRow = chart.smoothActive && !s.isVal && !s.isConst && !s.isGroup && Number.isFinite(ev.raw);
      const smoothTag = isSmoothedRow ? `<span class="exp-tip-tag">smoothed</span> ` : '';
      const rawHtml = isSmoothedRow
        ? ` <span class="exp-tip-raw">(raw ${Charts.formatVal(ev.raw)})</span>`
        : isValMetric && Math.abs(ev.x - effX) > tol
        ? ` <span class="exp-tip-raw">@${esc(Charts.formatAxisX(ev.x, state.xAxis))}</span>`
        : '';
      html += `<div class="exp-tip-row"><span class="exp-tip-name"><span class="exp-tip-dot" style="background:${s.color}"></span>${esc(s.label)}</span><span class="exp-tip-val">${smoothTag}${valStr}${rawHtml}</span></div>`;
    }
    if (rows.length > maxRows) {
      html += `<div class="exp-tip-more">+ ${rows.length - maxRows} more series</div>`;
    }

    tip.innerHTML = html;
    tip.hidden = false;

    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = clientX + 16;
    let top = clientY + 14;
    if (left + tw > window.innerWidth - 10) left = Math.max(10, clientX - tw - 16);
    if (top + th > window.innerHeight - 10) top = Math.max(10, clientY - th - 14);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  function broadcastHover(cursorX, sourceMetric, clientX, clientY, sourceChart) {
    const effX = sourceMetric.kind === 'val' ? snapEvalCursorX(sourceChart, cursorX) : cursorX;
    if (state.syncHover) {
      for (const entry of chartInstances.values()) {
        entry.chart.setState({ cursorX: effX });
      }
    } else {
      sourceChart.setState({ cursorX: effX });
    }
    if (modalChart && sourceChart === modalChart) {
      modalChart.setState({ cursorX: effX });
    }
    showTooltipForChart(sourceChart, sourceMetric, effX, clientX, clientY);
  }

  function broadcastLeave(sourceChart) {
    if (state.syncHover) {
      for (const entry of chartInstances.values()) {
        if (entry.chart.cursorX !== null) entry.chart.setState({ cursorX: null });
      }
    } else if (sourceChart.cursorX !== null) {
      sourceChart.setState({ cursorX: null });
    }
    if (modalChart && modalChart.cursorX !== null) modalChart.setState({ cursorX: null });
    if (activeTooltipChart === sourceChart) hideTooltip();
  }

  function setHoveredRun(runId) {
    if (state.hoveredRunId === runId) return;
    state.hoveredRunId = runId;
    for (const entry of chartInstances.values()) {
      entry.chart.setState({ hoveredRunId: runId });
    }
    if (modalChart) modalChart.setState({ hoveredRunId: runId });
    document.querySelectorAll('.exp-run-row').forEach((el) => {
      el.classList.toggle('is-hovered', el.dataset.runId === runId);
    });
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Sidebar Rendering
   * ═══════════════════════════════════════════════════════════════ */

  function renderRunList() {
    const container = document.getElementById('exp-run-list');
    const summaryEl = document.getElementById('exp-sel-summary');
    if (!container || !manifest) return;

    const filtered = getFilteredRuns();
    const selCount = state.selectedIds.size;
    const selInFiltered = filtered.reduce((n, r) => n + (state.selectedIds.has(r.id) ? 1 : 0), 0);
    if (summaryEl) {
      summaryEl.textContent =
        selCount === selInFiltered
          ? `${selInFiltered} / ${filtered.length}`
          : `${selCount} selected · ${filtered.length} shown`;
    }

    if (!filtered.length) {
      container.innerHTML = `<div style="padding:20px 12px;text-align:center;color:var(--exp-subtle)">No experiments match current filters.</div>`;
      return;
    }

    const renderRow = (run, isChild = false) => {
      const isSel = state.selectedIds.has(run.id);
      const isRef = state.deltaMode === 'run' && state.deltaRefId === run.id;
      const color = getRunColor(run);
      const roleTag =
        run.role === 'main_baseline'
          ? '<span class="exp-tag is-main">BASE</span>'
          : run.role === 'main_feature'
          ? '<span class="exp-tag is-feat">FEAT</span>'
          : '';
      const egTxt = run.eg_iid != null ? ` · EG ${run.eg_iid.toFixed(2)}×` : '';
      return `<div class="exp-run-row${isSel ? ' is-selected' : ''}${isChild ? ' is-child' : ''}${isRef ? ' is-delta-ref' : ''}" data-run-id="${esc(run.id)}">
        <button type="button" class="exp-eye-btn${isSel ? ' is-on' : ''}" data-act="toggle" title="${isSel ? 'Hide run' : 'Show run'}" aria-label="Toggle ${esc(run.id)}">${isSel ? '✓' : ''}</button>
        <span class="exp-color-dot" style="background:${color}" title="Click to customize curve color"><input type="color" value="${color}" data-act="color" aria-label="Color for ${esc(run.id)}"></span>
        <div class="exp-run-main" data-act="toggle" title="${esc(run.id)}">
          <div class="exp-run-name">${roleTag}<span class="exp-run-name-text">${esc(shortRunLabel(run))}</span></div>
          <div class="exp-run-sub">IID ${run.iid_loss.toFixed(4)} · OOD ${run.ood_loss.toFixed(4)}${egTxt}</div>
        </div>
        <div class="exp-run-actions">
          <button type="button" class="exp-mini-btn" data-act="solo" title="Solo (show only this run)">S</button>
          <button type="button" class="exp-mini-btn${isRef ? ' is-active' : ''}" data-act="delta" title="Pin as Δ reference run">Δ</button>
          <button type="button" class="exp-mini-btn" data-act="inspect" title="Inspect run details & 27 validation metrics">i</button>
        </div>
      </div>`;
    };

    if (state.groupBy === 'none') {
      container.innerHTML = filtered.map((r) => renderRow(r, false)).join('');
      return;
    }

    const groups = new Map();
    for (const r of filtered) {
      const k = getGroupKey(r) || 'Other';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }

    let html = '';
    let gi = 0;
    for (const [gk, list] of groups.entries()) {
      const gColor = getGroupColor(gi++);
      const collapsed = state.collapsedGroups.has(gk);
      const selInGrp = list.filter((r) => state.selectedIds.has(r.id)).length;
      const meanIid = list.reduce((a, r) => a + r.iid_loss, 0) / list.length;
      html += `<div class="exp-group-header" data-group-key="${esc(gk)}">
        <button type="button" class="exp-group-toggle" data-act="grp-collapse" title="Expand / collapse">${collapsed ? '▸' : '▾'}</button>
        <button type="button" class="exp-eye-btn${selInGrp === list.length ? ' is-on' : ''}" data-act="grp-toggle" title="Toggle all runs in group">${selInGrp === list.length ? '✓' : selInGrp > 0 ? '−' : ''}</button>
        <span class="exp-group-swatch" style="background:${gColor}"></span>
        <span class="exp-group-title" title="${esc(gk)}">${esc(gk)}</span>
        <span class="exp-group-meta">${selInGrp}/${list.length} · ${meanIid.toFixed(4)}</span>
      </div>`;
      if (!collapsed) {
        html += list.map((r) => renderRow(r, true)).join('');
      }
    }
    container.innerHTML = html;
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Charts Tab Rendering
   * ═══════════════════════════════════════════════════════════════ */

  function getVisibleMetrics() {
    const q = state.metricSearch.trim().toLowerCase();
    return manifest.metrics.filter((m) => {
      if (!q) return true;
      return m.key.toLowerCase().includes(q) || m.label.toLowerCase().includes(q) || m.section.toLowerCase().includes(q);
    });
  }

  function rebuildChartGrid() {
    const host = document.getElementById('exp-charts-view');
    if (!host) return;

    // Clean up existing chart instances
    for (const entry of chartInstances.values()) entry.chart.destroy();
    chartInstances.clear();

    const metrics = getVisibleMetrics();
    if (!metrics.length) {
      host.innerHTML = `<div class="exp-empty-state"><h3>No matching metrics</h3><p>Clear the metric filter box to view all ${manifest.total_metrics} metrics.</p></div>`;
      return;
    }

    const bySec = new Map();
    for (const sec of manifest.sections) bySec.set(sec.id, []);
    for (const m of metrics) {
      if (!bySec.has(m.section)) bySec.set(m.section, []);
      bySec.get(m.section).push(m);
    }

    host.innerHTML = '';
    host.style.setProperty('--exp-cols', String(state.cols));

    for (const sec of manifest.sections) {
      const list = bySec.get(sec.id);
      if (!list || !list.length) continue;

      // Auto-expand sections when searching metrics
      const isCollapsed = !state.metricSearch.trim() && state.collapsedSections.has(sec.id);

      const secEl = document.createElement('section');
      secEl.className = `exp-section${isCollapsed ? ' is-collapsed' : ''}`;
      secEl.dataset.secId = sec.id;

      const head = document.createElement('div');
      head.className = 'exp-section-head';
      head.innerHTML = `<span class="exp-section-title"><span class="exp-section-chev">▾</span>${esc(sec.label)} <span class="exp-tag">${list.length}</span></span>`;
      head.addEventListener('click', () => {
        const nowCollapsed = secEl.classList.toggle('is-collapsed');
        if (nowCollapsed) state.collapsedSections.add(sec.id);
        else {
          state.collapsedSections.delete(sec.id);
          // Re-render newly revealed charts
          for (const m of list) {
            const inst = chartInstances.get(m.key);
            if (inst) updateSingleChart(m, inst);
          }
        }
      });
      secEl.appendChild(head);

      const grid = document.createElement('div');
      grid.className = 'exp-chart-grid';

      for (const m of list) {
        const card = createChartCard(m);
        grid.appendChild(card);
      }

      secEl.appendChild(grid);
      host.appendChild(secEl);
    }

    updateAllCharts();
  }

  function parseRangePair(minStr, maxStr, label) {
    const s0 = String(minStr ?? '').trim();
    const s1 = String(maxStr ?? '').trim();
    if (!s0 && !s1) return { ok: true, range: null };
    const v0 = s0 !== '' ? Number(s0) : null;
    const v1 = s1 !== '' ? Number(s1) : null;
    if ((s0 !== '' && !Number.isFinite(v0)) || (s1 !== '' && !Number.isFinite(v1))) {
      showToast(`Invalid ${label} range`);
      return { ok: false, range: null };
    }
    if (v0 != null && v1 != null && v1 <= v0) {
      showToast(`${label} min must be less than ${label} max`);
      return { ok: false, range: null };
    }
    return { ok: true, range: [v0, v1] };
  }

  function formatRangeNum(v) {
    if (v == null || !Number.isFinite(v)) return '';
    const a = Math.abs(v);
    if (a === 0) return '0';
    if (a >= 1000) return String(Math.round(v));
    if (a >= 10) return String(Number(v.toFixed(2)));
    if (a >= 0.01) return String(Number(v.toFixed(4)));
    return v.toExponential(2);
  }

  function xAxisUnitLabel() {
    if (state.xAxis === 'tokens') return 'Tokens (B)';
    if (state.xAxis === 'progress') return 'Progress (%)';
    if (state.xAxis === 'flops') return 'FLOPs';
    return 'Step';
  }

  function getGlobalFullXSpan() {
    let x0 = Infinity;
    let x1 = -Infinity;
    for (const entry of chartInstances.values()) {
      if (entry.metric.kind === 'const') continue;
      const span = entry.chart.getFullXSpan();
      if (span && Number.isFinite(span[0]) && Number.isFinite(span[1])) {
        if (span[0] < x0) x0 = span[0];
        if (span[1] > x1) x1 = span[1];
      }
    }
    return Number.isFinite(x0) && Number.isFinite(x1) && x1 > x0 ? [x0, x1] : null;
  }

  function computeTailXRange(span, frac) {
    if (!span || !Number.isFinite(span[0]) || !Number.isFinite(span[1]) || span[1] <= span[0]) return null;
    const x0 = span[1] - (span[1] - span[0]) * frac;
    const x1 = span[1];
    const clean = (v) => (state.xAxis === 'step' ? Math.round(v) : Number(v.toPrecision(5)));
    return [clean(x0), clean(x1)];
  }

  function syncGlobalXInputs() {
    const unitEl = document.getElementById('exp-gx-unit');
    const minEl = document.getElementById('exp-gx-min');
    const maxEl = document.getElementById('exp-gx-max');
    if (unitEl) unitEl.textContent = xAxisUnitLabel();
    if (!minEl || !maxEl) return;
    const span = getGlobalFullXSpan();
    minEl.placeholder = span ? formatRangeNum(span[0]) : 'auto';
    maxEl.placeholder = span ? formatRangeNum(span[1]) : 'auto';
    minEl.value = state.globalXRange && state.globalXRange[0] != null ? formatRangeNum(state.globalXRange[0]) : '';
    maxEl.value = state.globalXRange && state.globalXRange[1] != null ? formatRangeNum(state.globalXRange[1]) : '';
  }

  function createChartCard(metric) {
    const card = document.createElement('article');
    card.className = 'exp-card';
    card.dataset.metricKey = metric.key;

    card.innerHTML = `
      <div class="exp-card-head">
        <div class="exp-card-title-wrap" title="${esc(metric.key)} — ${esc(metric.description)}">
          <span class="exp-card-title" data-role="title">${esc(metric.label)}</span>
        </div>
        <div class="exp-card-tools">
          <button type="button" class="exp-mini-btn" data-act="xycfg" title="Set X / Y range & log scale">XY</button>
          <button type="button" class="exp-mini-btn" data-act="reset" title="Reset zoom (or double-click chart)">↺</button>
          <button type="button" class="exp-mini-btn" data-act="png" title="Export PNG">PNG</button>
          <button type="button" class="exp-mini-btn" data-act="svg" title="Export SVG">SVG</button>
          <button type="button" class="exp-mini-btn" data-act="csv" title="Export visible CSV">CSV</button>
          <button type="button" class="exp-mini-btn" data-act="max" title="Maximize chart">⤢</button>
        </div>
      </div>
      <div class="exp-card-popover" data-role="popover" hidden>
        <div class="exp-pop-section-label">X range <span class="exp-pop-unit" data-role="xunit"></span></div>
        <div class="exp-range-inputs">
          <input type="number" step="any" data-field="xmin" placeholder="auto" aria-label="X min">
          <span class="exp-range-dash">–</span>
          <input type="number" step="any" data-field="xmax" placeholder="auto" aria-label="X max">
        </div>
        <div class="exp-quick-zoom">
          <button type="button" class="exp-qzoom-btn" data-qzoom="0.5">Last 50%</button>
          <button type="button" class="exp-qzoom-btn" data-qzoom="0.25">Last 25%</button>
          <button type="button" class="exp-qzoom-btn" data-qzoom="0.1">Last 10%</button>
        </div>
        <div class="exp-pop-section-label">Y range</div>
        <div class="exp-range-inputs">
          <input type="number" step="any" data-field="ymin" placeholder="auto" aria-label="Y min">
          <span class="exp-range-dash">–</span>
          <input type="number" step="any" data-field="ymax" placeholder="auto" aria-label="Y max">
        </div>
        <label class="exp-pop-row"><span>Log Y scale</span><input type="checkbox" data-field="logy"></label>
        <div class="exp-pop-row" style="margin-top:2px">
          <button type="button" class="exp-btn exp-btn-sm" data-act="pop-reset">Reset</button>
          <button type="button" class="exp-btn exp-btn-sm is-primary" data-act="pop-apply">Apply</button>
        </div>
      </div>
      <div class="exp-canvas-wrap"><canvas></canvas></div>
      <div class="exp-card-legend" data-role="legend"></div>
    `;

    const canvas = card.querySelector('canvas');
    const titleEl = card.querySelector('[data-role="title"]');
    const legendEl = card.querySelector('[data-role="legend"]');
    const popover = card.querySelector('[data-role="popover"]');

    const chart = new Charts.LineChart(canvas, {
      onHover: (cx, clientX, clientY, ch) => broadcastHover(cx, metric, clientX, clientY, ch),
      onLeave: (ch) => broadcastLeave(ch),
      onZoom: (nextX, nextY, isPan) => {
        if (state.syncX) {
          state.globalXRange = nextX;
          if (nextY) {
            const ov = state.cardOverrides.get(metric.key) || {};
            ov.yRange = nextY;
            state.cardOverrides.set(metric.key, ov);
          }
          updateAllCharts();
        } else {
          const ov = state.cardOverrides.get(metric.key) || {};
          ov.xRange = nextX;
          if (nextY) ov.yRange = nextY;
          state.cardOverrides.set(metric.key, ov);
          updateSingleChart(metric, chartInstances.get(metric.key));
        }
        syncGlobalXInputs();
        if (!isPan) ensureTracesForSelection();
      },
      onResetZoom: () => {
        if (state.syncX) {
          state.globalXRange = null;
          state.cardOverrides.delete(metric.key);
          updateAllCharts();
        } else {
          state.cardOverrides.delete(metric.key);
          updateSingleChart(metric, chartInstances.get(metric.key));
        }
        syncGlobalXInputs();
      },
    });

    const applyPopoverRanges = () => {
      const xr = parseRangePair(
        popover.querySelector('[data-field="xmin"]').value,
        popover.querySelector('[data-field="xmax"]').value,
        'X'
      );
      if (!xr.ok) return;
      const yr = parseRangePair(
        popover.querySelector('[data-field="ymin"]').value,
        popover.querySelector('[data-field="ymax"]').value,
        'Y'
      );
      if (!yr.ok) return;
      const logy = popover.querySelector('[data-field="logy"]').checked;
      const ov = state.cardOverrides.get(metric.key) || {};
      ov.yRange = yr.range;
      ov.logY = logy;
      if (state.syncX) {
        state.globalXRange = xr.range;
        delete ov.xRange;
      } else {
        ov.xRange = xr.range;
      }
      if (!ov.xRange && !ov.yRange && ov.logY === state.logY) {
        state.cardOverrides.delete(metric.key);
      } else {
        state.cardOverrides.set(metric.key, ov);
      }
      popover.hidden = true;
      if (state.syncX) updateAllCharts();
      else updateSingleChart(metric, chartInstances.get(metric.key));
      syncGlobalXInputs();
      if (xr.range) ensureTracesForSelection();
    };

    popover.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        applyPopoverRanges();
      }
    });

    card.addEventListener('click', (e) => {
      const qbtn = e.target.closest('[data-qzoom]');
      if (qbtn) {
        const frac = Number(qbtn.dataset.qzoom);
        const tail = computeTailXRange(chart.getFullXSpan(), frac);
        if (tail) {
          popover.querySelector('[data-field="xmin"]').value = formatRangeNum(tail[0]);
          popover.querySelector('[data-field="xmax"]').value = formatRangeNum(tail[1]);
          applyPopoverRanges();
        }
        return;
      }

      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'reset') {
        state.cardOverrides.delete(metric.key);
        if (state.syncX) state.globalXRange = null;
        updateAllCharts();
        syncGlobalXInputs();
      } else if (act === 'xycfg') {
        const wasHidden = popover.hidden;
        document.querySelectorAll('.exp-card-popover').forEach((p) => (p.hidden = true));
        if (wasHidden) {
          const ov = state.cardOverrides.get(metric.key) || {};
          const curX = state.syncX ? state.globalXRange : ov.xRange || null;
          const b = chart._bounds || {};
          const xunit = popover.querySelector('[data-role="xunit"]');
          if (xunit) xunit.textContent = xAxisUnitLabel();
          const xminIn = popover.querySelector('[data-field="xmin"]');
          const xmaxIn = popover.querySelector('[data-field="xmax"]');
          const yminIn = popover.querySelector('[data-field="ymin"]');
          const ymaxIn = popover.querySelector('[data-field="ymax"]');
          xminIn.placeholder = formatRangeNum(b.x0) || 'auto';
          xmaxIn.placeholder = formatRangeNum(b.x1) || 'auto';
          yminIn.placeholder = formatRangeNum(b.y0) || 'auto';
          ymaxIn.placeholder = formatRangeNum(b.y1) || 'auto';
          xminIn.value = curX && curX[0] != null ? formatRangeNum(curX[0]) : '';
          xmaxIn.value = curX && curX[1] != null ? formatRangeNum(curX[1]) : '';
          yminIn.value = ov.yRange && ov.yRange[0] != null ? formatRangeNum(ov.yRange[0]) : '';
          ymaxIn.value = ov.yRange && ov.yRange[1] != null ? formatRangeNum(ov.yRange[1]) : '';
          popover.querySelector('[data-field="logy"]').checked = ov.logY != null ? ov.logY : state.logY;
          popover.hidden = false;
          xminIn.focus();
        }
      } else if (act === 'pop-apply') {
        applyPopoverRanges();
      } else if (act === 'pop-reset') {
        state.cardOverrides.delete(metric.key);
        if (state.syncX) state.globalXRange = null;
        popover.hidden = true;
        updateAllCharts();
        syncGlobalXInputs();
      } else if (act === 'png') {
        chart.exportPNG(metric.label, `openladder_${metric.key.replace(/[^a-z0-9]+/gi, '_')}.png`);
      } else if (act === 'svg') {
        chart.exportSVG(metric.label, `openladder_${metric.key.replace(/[^a-z0-9]+/gi, '_')}.svg`);
      } else if (act === 'csv') {
        chart.exportCSV(`openladder_${metric.key.replace(/[^a-z0-9]+/gi, '_')}.csv`);
      } else if (act === 'max') {
        openChartModal(metric.key);
      }
    });

    chartInstances.set(metric.key, { chart, cardEl: card, titleEl, legendEl, metric });
    return card;
  }

  function updateSingleChart(metric, entry) {
    if (!entry) return;
    const secEl = entry.cardEl.closest('.exp-section');
    if (secEl && secEl.classList.contains('is-collapsed')) return;

    const { series } = buildMetricSeries(metric);
    const ov = state.cardOverrides.get(metric.key) || {};
    const xRange = state.syncX ? state.globalXRange : ov.xRange || null;
    const yRange = ov.yRange || null;
    const logY = ov.logY != null ? ov.logY : state.logY;
    const smoothActive = metric.kind === 'dense' && state.smoothAlgo !== 'none' && state.smoothParam > 0;

    const hasCustomRange = Boolean(
      (xRange && (xRange[0] != null || xRange[1] != null)) ||
      (yRange && (yRange[0] != null || yRange[1] != null))
    );
    entry.cardEl.querySelector('[data-act="xycfg"]')?.classList.toggle('is-active', hasCustomRange);
    entry.cardEl.querySelector('[data-act="reset"]')?.classList.toggle('is-active', hasCustomRange);

    if (entry.titleEl) {
      const isDelta = state.deltaMode !== 'off' && metric.kind !== 'const';
      entry.titleEl.textContent = isDelta ? `Δ ${metric.label}` : metric.label;
    }

    entry.chart.setState({
      series,
      xAxis: state.xAxis,
      xRange,
      yRange,
      logY,
      showRaw: state.showRaw,
      smoothActive,
      skipSteps: metric.kind === 'dense' ? state.skipSteps : 0,
      outlierClip: state.outlierClip,
      hoveredRunId: state.hoveredRunId,
      isDelta: state.deltaMode !== 'off' && metric.kind !== 'const',
    });

    // Compact legend
    const primary = series.filter((s) => !s.isMember);
    if (primary.length <= 16) {
      entry.legendEl.innerHTML = primary
        .map(
          (s) =>
            `<span class="exp-leg-item" data-leg-id="${esc(s.id)}" title="${esc(s.label)}"><span class="exp-leg-swatch" style="background:${s.color}"></span><span class="exp-leg-label">${esc(s.label)}</span></span>`
        )
        .join('');
    } else {
      entry.legendEl.innerHTML = `<span class="exp-card-sub">${primary.length} series shown · hover chart to inspect</span>`;
    }
  }

  function updateAllCharts() {
    for (const entry of chartInstances.values()) {
      updateSingleChart(entry.metric, entry);
    }
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Maximized Chart Modal
   * ═══════════════════════════════════════════════════════════════ */

  function openChartModal(metricKey) {
    const metric = manifest.metrics.find((m) => m.key === metricKey);
    if (!metric) return;
    state.modalMetricKey = metricKey;
    const backdrop = document.getElementById('exp-modal-backdrop');
    document.getElementById('exp-modal-title').textContent = `${metric.label}  (${metric.key})`;
    backdrop.hidden = false;

    const canvas = document.getElementById('exp-modal-canvas');
    if (modalChart) modalChart.destroy();
    modalChart = new Charts.LineChart(canvas, {
      wheelZoom: true,
      onHover: (cx, clientX, clientY, ch) => {
        const effX = metric.kind === 'val' ? snapEvalCursorX(ch, cx) : cx;
        ch.setState({ cursorX: effX });
        showTooltipForChart(ch, metric, effX, clientX, clientY);
      },
      onLeave: (ch) => {
        if (ch.cursorX !== null) ch.setState({ cursorX: null });
        hideTooltip();
      },
      onZoom: (nextX, nextY) => {
        if (state.syncX) {
          state.globalXRange = nextX;
          if (nextY) {
            const ov = state.cardOverrides.get(metric.key) || {};
            ov.yRange = nextY;
            state.cardOverrides.set(metric.key, ov);
          }
          updateAllCharts();
        } else {
          const ov = state.cardOverrides.get(metric.key) || {};
          ov.xRange = nextX;
          if (nextY) ov.yRange = nextY;
          state.cardOverrides.set(metric.key, ov);
        }
        renderModalChart();
        syncGlobalXInputs();
        ensureTracesForSelection();
      },
      onResetZoom: () => {
        state.cardOverrides.delete(metric.key);
        if (state.syncX) state.globalXRange = null;
        renderModalChart();
        updateAllCharts();
        syncGlobalXInputs();
      },
    });
    renderModalChart();
  }

  function syncModalRangeInputs() {
    if (!modalChart || !state.modalMetricKey) return;
    const ov = state.cardOverrides.get(state.modalMetricKey) || {};
    const curX = state.syncX ? state.globalXRange : ov.xRange || null;
    const curY = ov.yRange || null;
    const b = modalChart._bounds || {};
    const xminEl = document.getElementById('exp-modal-xmin');
    const xmaxEl = document.getElementById('exp-modal-xmax');
    const yminEl = document.getElementById('exp-modal-ymin');
    const ymaxEl = document.getElementById('exp-modal-ymax');
    if (!xminEl) return;
    xminEl.placeholder = formatRangeNum(b.x0) || 'auto';
    xmaxEl.placeholder = formatRangeNum(b.x1) || 'auto';
    yminEl.placeholder = formatRangeNum(b.y0) || 'auto';
    ymaxEl.placeholder = formatRangeNum(b.y1) || 'auto';
    xminEl.value = curX && curX[0] != null ? formatRangeNum(curX[0]) : '';
    xmaxEl.value = curX && curX[1] != null ? formatRangeNum(curX[1]) : '';
    yminEl.value = curY && curY[0] != null ? formatRangeNum(curY[0]) : '';
    ymaxEl.value = curY && curY[1] != null ? formatRangeNum(curY[1]) : '';
  }

  function applyModalRangeInputs() {
    if (!modalChart || !state.modalMetricKey) return;
    const xr = parseRangePair(
      document.getElementById('exp-modal-xmin')?.value,
      document.getElementById('exp-modal-xmax')?.value,
      'X'
    );
    if (!xr.ok) return;
    const yr = parseRangePair(
      document.getElementById('exp-modal-ymin')?.value,
      document.getElementById('exp-modal-ymax')?.value,
      'Y'
    );
    if (!yr.ok) return;
    const ov = state.cardOverrides.get(state.modalMetricKey) || {};
    ov.yRange = yr.range;
    if (state.syncX) {
      state.globalXRange = xr.range;
      delete ov.xRange;
    } else {
      ov.xRange = xr.range;
    }
    if (!ov.xRange && !ov.yRange && ov.logY == null) {
      state.cardOverrides.delete(state.modalMetricKey);
    } else {
      state.cardOverrides.set(state.modalMetricKey, ov);
    }
    renderModalChart();
    updateAllCharts();
    syncGlobalXInputs();
    if (xr.range) ensureTracesForSelection();
  }

  function renderModalChart() {
    if (!modalChart || !state.modalMetricKey) return;
    const metric = manifest.metrics.find((m) => m.key === state.modalMetricKey);
    if (!metric) return;
    const { series } = buildMetricSeries(metric);
    const ov = state.cardOverrides.get(metric.key) || {};
    const xRange = state.syncX ? state.globalXRange : ov.xRange || null;
    const smoothActive = metric.kind === 'dense' && state.smoothAlgo !== 'none' && state.smoothParam > 0;

    modalChart.setState({
      series,
      xAxis: state.xAxis,
      xRange,
      yRange: ov.yRange || null,
      logY: ov.logY != null ? ov.logY : state.logY,
      showRaw: state.showRaw,
      smoothActive,
      skipSteps: metric.kind === 'dense' ? state.skipSteps : 0,
      outlierClip: state.outlierClip,
      hoveredRunId: state.hoveredRunId,
      isDelta: state.deltaMode !== 'off' && metric.kind !== 'const',
    });
    syncModalRangeInputs();

    const leg = document.getElementById('exp-modal-legend');
    leg.innerHTML = series
      .filter((s) => !s.isMember)
      .map(
        (s) =>
          `<span class="exp-leg-item" data-leg-id="${esc(s.id)}"><span class="exp-leg-swatch" style="background:${s.color}"></span><span>${esc(s.label)}</span></span>`
      )
      .join('');
  }

  function closeChartModal() {
    document.getElementById('exp-modal-backdrop').hidden = true;
    state.modalMetricKey = null;
    if (modalChart) {
      modalChart.destroy();
      modalChart = null;
    }
    hideTooltip();
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Multi-Run Comparison Table View
   * ═══════════════════════════════════════════════════════════════ */

  function getTableColumns(rows) {
    const valKeys = provider.validation.keys;
    const valCol = (vk, label) => {
      const vi = valKeys.indexOf(vk);
      return {
        key: vk,
        label,
        lowerBetter: true,
        deltaCapable: true,
        get: (r) => {
          const vr = provider.getValidation(r.id);
          const arr = vr && vr.values[vi];
          return arr ? arr[arr.length - 1] : null;
        },
        fmt: (v) => (v == null ? '—' : v.toFixed(5)),
      };
    };

    if (state.tableColGroup === 'id_domains') {
      return [
        valCol('validation/id/average_loss', 'IID Avg'),
        ...['english', 'chinese', 'coding', 'math', 'stem'].map((d) => valCol(`validation/id/domain/${d}/loss`, `ID ${d.toUpperCase()}`)),
      ];
    }
    if (state.tableColGroup === 'ood_domains') {
      return [
        valCol('validation/ood/average_loss', 'OOD Avg'),
        ...['english', 'chinese', 'coding', 'math', 'stem'].map((d) => valCol(`validation/ood/domain/${d}/loss`, `OOD ${d.toUpperCase()}`)),
      ];
    }
    if (state.tableColGroup === 'id_sources') {
      return manifest.metrics
        .filter((m) => m.section === 'Validation · ID Sources')
        .map((m) => valCol(m.key, m.label.replace(/^IID · /, '')));
    }
    if (state.tableColGroup === 'ood_sources') {
      return manifest.metrics
        .filter((m) => m.section === 'Validation · OOD Sources')
        .map((m) => valCol(m.key, m.label.replace(/^OOD · /, '')));
    }

    const showStage1 = state.track === 'sweeps' || (Array.isArray(rows) && rows.some((r) => r.role === 'sweep'));
    return [
      { key: 'scale', label: 'Scale', isLeft: true, get: (r) => r.scale, fmt: (v) => v },
      { key: 'feature_label', label: 'Feature', isLeft: true, get: (r) => r.feature_label, fmt: (v) => v },
      { key: 'gbs', label: 'GBS', get: (r) => r.gbs, fmt: (v) => v },
      { key: 'lr', label: 'Peak LR', get: (r) => r.lr, fmt: (v) => v.toExponential(3) },
      { key: 'steps', label: 'Steps', get: (r) => r.steps, fmt: (v) => v.toLocaleString('en-US') },
      { key: 'tokens', label: 'Tokens (B)', get: (r) => r.tokens / 1e9, fmt: (v) => v.toFixed(2) },
      { key: 'iid_loss', label: 'Final IID', lowerBetter: true, deltaCapable: true, get: (r) => r.iid_loss, fmt: (v) => v.toFixed(5) },
      { key: 'ood_loss', label: 'Final OOD', lowerBetter: true, deltaCapable: true, get: (r) => r.ood_loss, fmt: (v) => v.toFixed(5) },
      ...(showStage1
        ? [{ key: 'used_stage1', label: 'Stage-1', get: (r) => r.used_stage1, fmt: (v) => (v == null ? '—' : v ? 'Yes' : 'No') }]
        : []),
      { key: 'lm_loss_last100', label: 'Train LM (last 100)', lowerBetter: true, deltaCapable: true, get: (r) => r.lm_loss_last100, fmt: (v) => v.toFixed(5) },
      { key: 'grad_norm_max', label: 'Max Grad Norm', get: (r) => r.grad_norm_max, fmt: (v) => v.toFixed(3) },
      { key: 'eg_iid', label: 'EG IID', higherBetter: true, get: (r) => r.eg_iid, fmt: (v) => (v == null ? '—' : `${v.toFixed(3)}×`) },
      { key: 'eg_ood', label: 'EG OOD', higherBetter: true, get: (r) => r.eg_ood, fmt: (v) => (v == null ? '—' : `${v.toFixed(3)}×`) },
      { key: 'dclm_core', label: 'DCLM Core', higherBetter: true, get: (r) => r.dclm_core, fmt: (v) => (v == null ? '—' : (v * 100).toFixed(2)) },
    ];
  }

  function renderTableView() {
    const host = document.getElementById('exp-table-container');
    if (!host) return;
    const rows = state.tableScope === 'selected' ? getSelectedRuns() : getFilteredRuns();
    const cols = getTableColumns(rows);

    if (!rows.length) {
      host.innerHTML = `<div class="exp-empty-state"><h3>No runs in current scope</h3><p>Select runs in the sidebar or switch scope to "All filtered runs".</p></div>`;
      return;
    }

    const sortColObj = cols.find((c) => c.key === state.tableSortCol);
    const sorted = [...rows].sort((a, b) => {
      if (state.tableSortCol === 'id') return state.tableSortAsc ? a.id.localeCompare(b.id) : b.id.localeCompare(a.id);
      if (!sortColObj) return a.idx - b.idx;
      const va = sortColObj.get(a);
      const vb = sortColObj.get(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      const cmp = typeof va === 'string' ? va.localeCompare(vb) : Number(va) - Number(vb);
      return state.tableSortAsc ? cmp : -cmp;
    });

    // Compute best values per numeric column
    const bestByCol = new Map();
    for (const c of cols) {
      if (!c.lowerBetter && !c.higherBetter) continue;
      let best = c.lowerBetter ? Infinity : -Infinity;
      for (const r of sorted) {
        const v = c.get(r);
        if (v == null || !Number.isFinite(v)) continue;
        if (c.lowerBetter ? v < best : v > best) best = v;
      }
      if (Number.isFinite(best)) bestByCol.set(c.key, best);
    }

    const arrow = (k) => (state.tableSortCol === k ? (state.tableSortAsc ? ' ▲' : ' ▼') : '');
    let html = `<div class="exp-table-wrap"><table class="exp-table"><thead><tr><th data-sort="id">Experiment${arrow('id')}</th>`;
    for (const c of cols) {
      html += `<th class="${c.isLeft ? 'is-left' : ''}" data-sort="${esc(c.key)}">${esc(c.label)}${arrow(c.key)}</th>`;
    }
    html += `</tr></thead><tbody>`;

    for (const r of sorted) {
      const color = getRunColor(r);
      const base = mainBaselineByScale.get(r.scale);
      html += `<tr><td><button type="button" class="exp-table-run-link" data-inspect-id="${esc(r.id)}"><span class="exp-leg-swatch" style="background:${color}"></span>${esc(r.id)}</button></td>`;
      for (const c of cols) {
        const v = c.get(r);
        let text = v == null ? '—' : c.fmt(v);
        let cls = c.isLeft ? 'is-left' : '';
        if (state.tableDelta && c.deltaCapable && v != null && base && base.id !== r.id) {
          const bv = c.get(base);
          if (bv != null) {
            const d = v - bv;
            text = `${d >= 0 ? '+' : ''}${d.toFixed(5)}`;
            cls += d < 0 ? ' is-neg' : d > 0 ? ' is-pos' : '';
          }
        } else if (v != null && bestByCol.has(c.key) && Math.abs(v - bestByCol.get(c.key)) < 1e-12) {
          cls += ' is-best';
        }
        html += `<td class="${cls.trim()}">${esc(text)}</td>`;
      }
      html += `</tr>`;
    }
    html += `</tbody></table></div>`;
    host.innerHTML = html;
  }

  function exportTableCSV() {
    const rows = state.tableScope === 'selected' ? getSelectedRuns() : getFilteredRuns();
    const cols = getTableColumns(rows);
    const header = ['experiment', ...cols.map((c) => c.key)].join(',');
    const lines = [header];
    for (const r of rows) {
      lines.push([`"${r.id}"`, ...cols.map((c) => {
        const v = c.get(r);
        return v == null ? '' : typeof v === 'string' ? `"${v.replace(/"/g, '""')}"` : v;
      })].join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.download = `openladder_table_${state.tableColGroup}.csv`;
    a.href = url;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Sweep & Scatter View
   * ═══════════════════════════════════════════════════════════════ */

  const SCATTER_FIELDS = {
    lr: { label: 'Peak Learning Rate', get: (r) => r.lr },
    gbs: { label: 'Global Batch Size (GBS)', get: (r) => r.gbs },
    tokens: { label: 'Consumed Tokens (B)', get: (r) => r.tokens / 1e9 },
    steps: { label: 'Training Steps', get: (r) => r.steps },
    flops: { label: 'Training FLOPs (main runs)', get: (r) => r.flops },
    iid_loss: { label: 'Final IID Validation Loss', get: (r) => r.iid_loss },
    ood_loss: { label: 'Final OOD Validation Loss', get: (r) => r.ood_loss },
    lm_loss_last100: { label: 'Train LM Loss (last 100 steps)', get: (r) => r.lm_loss_last100 },
    grad_norm_max: { label: 'Max Grad Norm', get: (r) => r.grad_norm_max },
    eg_iid: { label: 'Efficiency Gain (IID)', get: (r) => r.eg_iid },
    eg_ood: { label: 'Efficiency Gain (OOD)', get: (r) => r.eg_ood },
    dclm_core: { label: 'DCLM Core Score', get: (r) => r.dclm_core },
  };

  function renderScatterView() {
    const canvas = document.getElementById('exp-scatter-canvas');
    const legEl = document.getElementById('exp-scatter-legend');
    if (!canvas) return;

    if (!scatterChart) {
      scatterChart = new Charts.ScatterChart(canvas, {
        onHover: (pt, cx, cy) => {
          const tip = document.getElementById('exp-tooltip');
          const r = pt.run;
          tip.innerHTML = `<div class="exp-tip-head"><span>${esc(shortRunLabel(r))}</span><span>${esc(r.scale)}</span></div>
            <div class="exp-tip-row"><span>${esc(SCATTER_FIELDS[state.scatterX].label)}</span><span class="exp-tip-val">${Charts.formatVal(pt.x)}</span></div>
            <div class="exp-tip-row"><span>${esc(SCATTER_FIELDS[state.scatterY].label)}</span><span class="exp-tip-val">${Charts.formatVal(pt.y)}</span></div>
            <div class="exp-tip-row"><span>Final IID / OOD</span><span class="exp-tip-val">${r.iid_loss.toFixed(5)} / ${r.ood_loss.toFixed(5)}</span></div>
            <div class="exp-tip-more">Click dot to open Run Inspector</div>`;
          tip.hidden = false;
          let left = cx + 16;
          let top = cy + 14;
          if (left + tip.offsetWidth > window.innerWidth - 10) left = cx - tip.offsetWidth - 16;
          if (top + tip.offsetHeight > window.innerHeight - 10) top = cy - tip.offsetHeight - 14;
          tip.style.left = `${left}px`;
          tip.style.top = `${top}px`;
        },
        onLeave: () => hideTooltip(),
        onSelect: (pt) => openInspector(pt.run.id),
      });
    }

    const runs = state.scatterScope === 'selected' ? getSelectedRuns() : getFilteredRuns();
    const xDef = SCATTER_FIELDS[state.scatterX];
    const yDef = SCATTER_FIELDS[state.scatterY];

    const colorMap = new Map();
    const keyOf = (r) => {
      if (state.scatterColor === 'scale') return r.scale;
      if (state.scatterColor === 'feature') return r.feature_label;
      if (state.scatterColor === 'gbs') return `BS ${r.gbs}`;
      if (state.scatterColor === 'role') return r.role;
      return r.scale;
    };

    const pts = [];
    for (const r of runs) {
      const xv = xDef.get(r);
      const yv = yDef.get(r);
      if (xv == null || yv == null) continue;
      const ck = keyOf(r);
      if (!colorMap.has(ck)) colorMap.set(ck, PALETTE[colorMap.size % PALETTE.length]);
      pts.push({ x: xv, y: yv, color: colorMap.get(ck), run: r });
    }

    scatterChart.setData({
      points: pts,
      xLabel: xDef.label,
      yLabel: yDef.label,
      logX: state.scatterLogX,
      logY: state.scatterLogY,
    });

    if (legEl) {
      legEl.innerHTML = [...colorMap.entries()]
        .map(([k, col]) => `<span class="exp-leg-item"><span class="exp-leg-swatch" style="background:${col}"></span>${esc(k)}</span>`)
        .join('');
    }
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Run Inspector Drawer
   * ═══════════════════════════════════════════════════════════════ */

  function openInspector(runId) {
    const run = runById.get(runId);
    if (!run) return;
    state.inspectRunId = runId;

    const backdrop = document.getElementById('exp-drawer-backdrop');
    const drawer = document.getElementById('exp-drawer');
    document.getElementById('exp-drawer-title').textContent = run.id;
    document.getElementById('exp-drawer-sub').innerHTML = `${esc(run.scale)} · ${esc(run.feature_label)} · BS ${run.gbs} · Peak LR ${run.lr_str} · ${run.steps.toLocaleString('en-US')} steps (${(run.tokens / 1e9).toFixed(2)}B tokens)`
      + (run.run_anchor ? ` · <a href="experiments.html#${esc(run.run_anchor)}" style="color:var(--exp-accent)">Ledger entry ↗</a>` : '');

    const body = document.getElementById('exp-drawer-body');
    const vr = provider.getValidation(run.id);
    const valKeys = provider.validation.keys;

    let html = `<div style="display:flex;gap:6px;flex-wrap:wrap">
      <button type="button" class="exp-btn exp-btn-sm is-primary" id="exp-insp-select">${state.selectedIds.has(run.id) ? 'Selected in workspace' : '+ Add to charts'}</button>
      <button type="button" class="exp-btn exp-btn-sm" id="exp-insp-compare">Compare vs. ${esc(run.scale)} Baseline</button>
      <button type="button" class="exp-btn exp-btn-sm" id="exp-insp-csv">Download Full Per-Step CSV</button>
      <button type="button" class="exp-btn exp-btn-sm" id="exp-insp-json">Download Validation JSON</button>
    </div>`;

    html += `<div class="exp-kpi-grid">
      <div class="exp-kpi"><div class="exp-kpi-label">Final IID Loss</div><div class="exp-kpi-val">${run.iid_loss.toFixed(6)}</div></div>
      <div class="exp-kpi"><div class="exp-kpi-label">Final OOD Loss</div><div class="exp-kpi-val">${run.ood_loss.toFixed(6)}</div></div>
      <div class="exp-kpi"><div class="exp-kpi-label">Train LM (last 100)</div><div class="exp-kpi-val">${run.lm_loss_last100.toFixed(5)}</div></div>
      <div class="exp-kpi"><div class="exp-kpi-label">Max / P99 Grad Norm</div><div class="exp-kpi-val">${run.grad_norm_max.toFixed(2)} / ${run.grad_norm_p99.toFixed(2)}</div></div>
      <div class="exp-kpi"><div class="exp-kpi-label">EG (IID / OOD)</div><div class="exp-kpi-val">${run.eg_iid != null ? `${run.eg_iid.toFixed(3)}× / ${run.eg_ood.toFixed(3)}×` : '—'}</div></div>
      <div class="exp-kpi"><div class="exp-kpi-label">Training FLOPs</div><div class="exp-kpi-val">${run.flops != null ? run.flops.toExponential(2) : '—'}</div></div>
    </div>`;

    // Validation trajectory across 4 checkpoints
    if (vr) {
      html += `<div><h3>Validation Trajectory (27 metrics × 4 checkpoints)</h3>
        <div class="exp-table-wrap" style="max-height:340px"><table class="exp-table"><thead><tr><th>Metric</th>${vr.steps
          .map((s, idx) => `<th>${(idx + 1) * 25}%<br><span style="font-weight:400;font-size:10px">step ${s}</span></th>`)
          .join('')}<th>Δ 25→100%</th></tr></thead><tbody>`;
      for (let i = 0; i < valKeys.length; i++) {
        const arr = vr.values[i];
        if (!arr) continue;
        const mInfo = manifest.metrics.find((m) => m.key === valKeys[i]);
        const delta = arr[arr.length - 1] - arr[0];
        html += `<tr><td class="is-left" title="${esc(valKeys[i])}">${esc(mInfo ? mInfo.label : valKeys[i])}</td>${arr
          .map((v) => `<td>${v.toFixed(5)}</td>`)
          .join('')}<td class="${delta < 0 ? 'is-neg' : 'is-pos'}">${delta >= 0 ? '+' : ''}${delta.toFixed(5)}</td></tr>`;
      }
      html += `</tbody></table></div></div>`;
    }

    // DCLM Core if present
    if (run.benchmark && run.benchmark.tasks) {
      html += `<div><h3>DCLM Core Benchmark (Score: ${(run.benchmark.DCLM_Core_v2 * 100).toFixed(2)}, step ${run.benchmark.checkpoint_step})</h3>
        <div class="exp-table-wrap" style="max-height:240px"><table class="exp-table"><thead><tr><th>Task</th><th>Shots</th><th>Acc %</th><th>Centered</th></tr></thead><tbody>`;
      for (const [task, info] of Object.entries(run.benchmark.tasks)) {
        html += `<tr><td class="is-left">${esc(task)}</td><td>${info.fewshot}</td><td>${info.accuracy_percent.toFixed(2)}</td><td>${info.centered_accuracy.toFixed(4)}</td></tr>`;
      }
      html += `</tbody></table></div></div>`;
    }

    // Constants & Hyperparameters
    html += `<div><h3>Constants &amp; Logged Run Metadata</h3><pre>${esc(
      JSON.stringify(
        {
          id: run.id,
          scale: run.scale,
          active_params: run.active_label,
          gbs: run.gbs,
          peak_lr: run.lr,
          steps: run.steps,
          consumed_tokens: run.tokens,
          tracks: run.tracks,
          ...(run.used_stage1 != null ? { used_stage1: run.used_stage1 } : {}),
          constants: run.constants,
          trace_file_kb: +(run.bin_bytes / 1024).toFixed(1),
        },
        null,
        2
      )
    )}</pre></div>`;

    if (run.hyperparameters) {
      html += `<div><h3>Saved Hyperparameters (from runs.json)</h3><pre>${esc(JSON.stringify(run.hyperparameters, null, 2))}</pre></div>`;
    }

    body.innerHTML = html;

    document.getElementById('exp-insp-select').addEventListener('click', () => {
      state.selectedIds.add(run.id);
      renderAll();
      ensureTracesForSelection();
      showToast(`Added ${shortRunLabel(run)} to workspace`);
    });

    document.getElementById('exp-insp-compare').addEventListener('click', () => {
      state.selectedIds.clear();
      state.selectedIds.add(run.id);
      const base = mainBaselineByScale.get(run.scale);
      if (base) state.selectedIds.add(base.id);
      state.groupBy = 'none';
      closeInspector();
      syncControlsFromState();
      renderAll();
      ensureTracesForSelection();
    });

    document.getElementById('exp-insp-csv').addEventListener('click', async () => {
      showToast('Loading lossless trace for CSV export…');
      const tr = await provider.loadRunTrace(run.id);
      const keys = Object.keys(tr.metrics);
      const lines = [['step', 'tokens_B', ...keys].join(',')];
      const tokPerStep = (run.gbs * manifest.sequence_length) / 1e9;
      for (let i = 0; i < tr.nSteps; i++) {
        const row = [i + 1, ((i + 1) * tokPerStep).toFixed(6)];
        for (const k of keys) row.push(tr.metrics[k][i]);
        lines.push(row.join(','));
      }
      const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.download = `${run.id}_lossless.csv`;
      a.href = url;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    document.getElementById('exp-insp-json').addEventListener('click', () => {
      const payload = { run, validation: vr };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.download = `${run.id}_summary.json`;
      a.href = url;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    backdrop.hidden = false;
    drawer.hidden = false;
  }

  function closeInspector() {
    document.getElementById('exp-drawer-backdrop').hidden = true;
    document.getElementById('exp-drawer').hidden = true;
    state.inspectRunId = null;
  }

  /* ═══════════════════════════════════════════════════════════════
   *  UI Wiring & Controls Sync
   * ═══════════════════════════════════════════════════════════════ */

  function syncControlsFromState() {
    document.documentElement.dataset.theme = state.theme;
    const themeBtn = document.getElementById('exp-theme-btn');
    if (themeBtn) themeBtn.textContent = state.theme === 'dark' ? '☀ Light' : '☾ Dark';

    document.querySelectorAll('[data-track]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.track === state.track);
    });

    const trackCfg = TRACKS[state.track] || TRACKS.all;
    document.querySelectorAll('[data-scale-chip]').forEach((c) => {
      const sc = c.dataset.scaleChip;
      const supported = trackCfg.scales.includes(sc);
      c.disabled = !supported;
      c.classList.toggle('is-active', supported && state.scales.has(sc));
      c.title = supported ? `Show ${sc} runs` : `No ${trackCfg.label.toLowerCase()} runs at ${sc}`;
    });

    const searchEl = document.getElementById('exp-search');
    if (searchEl) searchEl.value = state.search;

    // Ribbon controls
    document.querySelectorAll('[data-view-tab]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.viewTab === state.activeTab);
    });
    document.getElementById('exp-charts-view').hidden = state.activeTab !== 'charts';
    document.getElementById('exp-table-view').hidden = state.activeTab !== 'table';
    document.getElementById('exp-scatter-view').hidden = state.activeTab !== 'scatter';
    document.getElementById('exp-chart-controls').style.display = state.activeTab === 'charts' ? 'flex' : 'none';

    document.getElementById('exp-xaxis').value = state.xAxis;
    document.getElementById('exp-smooth-algo').value = state.smoothAlgo;
    const slider = document.getElementById('exp-smooth-slider');
    const numIn = document.getElementById('exp-smooth-num');
    if (state.smoothAlgo === 'ema') {
      slider.min = '0';
      slider.max = '0.995';
      slider.step = '0.005';
      numIn.step = '0.01';
    } else if (state.smoothAlgo === 'rolling') {
      slider.min = '1';
      slider.max = '500';
      slider.step = '1';
      numIn.step = '5';
    } else {
      slider.min = '0.5';
      slider.max = '80';
      slider.step = '0.5';
      numIn.step = '1';
    }
    slider.value = String(state.smoothParam);
    numIn.value = String(state.smoothParam);
    slider.disabled = state.smoothAlgo === 'none';
    numIn.disabled = state.smoothAlgo === 'none';

    const syncCheckPill = (id, checked) => {
      const inp = document.getElementById(id);
      if (!inp) return;
      inp.checked = checked;
      inp.closest('.exp-check-pill')?.classList.toggle('is-on', checked);
    };
    syncCheckPill('exp-show-raw', state.showRaw);
    syncCheckPill('exp-logy', state.logY);
    syncCheckPill('exp-clip', state.outlierClip);
    syncCheckPill('exp-sync-x', state.syncX);
    syncCheckPill('exp-sync-hover', state.syncHover);
    syncCheckPill('exp-show-members', state.showMembers);

    document.getElementById('exp-skip-steps').value = String(state.skipSteps);
    document.getElementById('exp-delta-mode').value = state.deltaMode;
    document.getElementById('exp-cols').value = String(state.cols);

    const grpCtrl = document.getElementById('exp-group-agg-controls');
    if (grpCtrl) grpCtrl.hidden = state.groupBy === 'none';
    const aggCent = document.getElementById('exp-agg-central');
    if (aggCent) aggCent.value = state.aggCentral;
    const aggBand = document.getElementById('exp-agg-band');
    if (aggBand) aggBand.value = state.aggBand;
  }

  function renderAll() {
    renderRunList();
    updateStatusPill();
    if (state.activeTab === 'charts') {
      document.getElementById('exp-charts-view').style.setProperty('--exp-cols', String(state.cols));
      updateAllCharts();
    } else if (state.activeTab === 'table') {
      renderTableView();
    } else if (state.activeTab === 'scatter') {
      renderScatterView();
    }
  }

  function bindAllEvents() {
    // Theme toggle (optional)
    document.getElementById('exp-theme-btn')?.addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      localStorage.setItem('ol_exp_theme', state.theme);
      syncControlsFromState();
      renderAll();
    });

    // Sidebar toggle
    document.getElementById('exp-sidebar-toggle').addEventListener('click', () => {
      state.sidebarOpen = !state.sidebarOpen;
      document.getElementById('exp-sidebar').classList.toggle('is-collapsed', !state.sidebarOpen);
      setTimeout(() => renderAll(), 40);
    });

    // Sidebar resize handle
    const resizer = document.getElementById('exp-resizer');
    const sidebar = document.getElementById('exp-sidebar');
    resizer.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      resizer.setPointerCapture(e.pointerId);
      resizer.classList.add('is-dragging');
      const startX = e.clientX;
      const startW = sidebar.getBoundingClientRect().width;
      const onMove = (ev) => {
        const w = Math.max(250, Math.min(560, startW + (ev.clientX - startX)));
        sidebar.style.width = `${w}px`;
      };
      const onUp = () => {
        resizer.classList.remove('is-dragging');
        resizer.removeEventListener('pointermove', onMove);
        resizer.removeEventListener('pointerup', onUp);
        renderAll();
      };
      resizer.addEventListener('pointermove', onMove);
      resizer.addEventListener('pointerup', onUp);
    });

    // Share link (optional)
    document.getElementById('exp-share-btn')?.addEventListener('click', () => {
      const url = buildShareUrl();
      history.replaceState(null, '', url);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(() => showToast('Shareable workspace URL copied!'));
      } else {
        showToast('Workspace URL updated in address bar');
      }
    });

    // Global Reset Zoom (optional)
    document.getElementById('exp-reset-zoom-btn')?.addEventListener('click', () => {
      state.globalXRange = null;
      state.cardOverrides.clear();
      updateAllCharts();
      showToast('Zoom reset');
    });

    // Preview upgrade banner button
    document.getElementById('exp-load-full-btn').addEventListener('click', () => {
      ensureTracesForSelection(true);
    });

    // Search
    document.getElementById('exp-search')?.addEventListener('input', (e) => {
      state.search = e.target.value;
      renderRunList();
      if (state.activeTab === 'table' && state.tableScope === 'filtered') renderTableView();
      if (state.activeTab === 'scatter' && state.scatterScope === 'filtered') renderScatterView();
    });

    // Topbar Track & Scale orthogonal selectors
    document.getElementById('exp-tracks')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-track]');
      if (!btn) return;
      applyTrackScale(btn.dataset.track, null, true);
    });

    document.getElementById('exp-scale-chips')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-scale-chip]');
      if (!btn || btn.disabled) return;
      const sc = btn.dataset.scaleChip;
      const cfg = TRACKS[state.track] || TRACKS.all;
      if (cfg.singleScale && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        applyTrackScale(state.track, [sc], true);
      } else {
        const next = new Set(state.scales);
        if (next.has(sc)) next.delete(sc);
        else next.add(sc);
        if (cfg.singleScale && !next.size) next.add(sc);
        applyTrackScale(state.track, [...next], true);
      }
    });

    // Bulk selection buttons
    document.getElementById('exp-sel-all').addEventListener('click', () => {
      for (const r of getFilteredRuns()) state.selectedIds.add(r.id);
      renderAll();
      ensureTracesForSelection();
    });
    document.getElementById('exp-sel-none').addEventListener('click', () => {
      for (const r of getFilteredRuns()) state.selectedIds.delete(r.id);
      renderAll();
    });
    document.getElementById('exp-sel-inv').addEventListener('click', () => {
      for (const r of getFilteredRuns()) {
        if (state.selectedIds.has(r.id)) state.selectedIds.delete(r.id);
        else state.selectedIds.add(r.id);
      }
      renderAll();
      ensureTracesForSelection();
    });

    // Run list delegation (toggle, color, solo, delta, inspect, hover, group actions)
    const runList = document.getElementById('exp-run-list');
    runList.addEventListener('click', (e) => {
      const grpHead = e.target.closest('.exp-group-header');
      if (grpHead) {
        const gk = grpHead.dataset.groupKey;
        const actEl = e.target.closest('[data-act]');
        const act = actEl ? actEl.dataset.act : 'grp-collapse';
        if (act === 'grp-toggle') {
          const members = getFilteredRuns().filter((r) => (getGroupKey(r) || 'Other') === gk);
          const allOn = members.every((r) => state.selectedIds.has(r.id));
          for (const r of members) {
            if (allOn) state.selectedIds.delete(r.id);
            else state.selectedIds.add(r.id);
          }
          renderAll();
          ensureTracesForSelection();
        } else {
          if (state.collapsedGroups.has(gk)) state.collapsedGroups.delete(gk);
          else state.collapsedGroups.add(gk);
          renderRunList();
        }
        return;
      }

      const row = e.target.closest('.exp-run-row');
      if (!row) return;
      const runId = row.dataset.runId;
      const actEl = e.target.closest('[data-act]');
      if (!actEl) return;
      const act = actEl.dataset.act;

      if (act === 'toggle') {
        if (state.selectedIds.has(runId)) state.selectedIds.delete(runId);
        else state.selectedIds.add(runId);
        renderAll();
        ensureTracesForSelection();
      } else if (act === 'solo') {
        if (state.selectedIds.size === 1 && state.selectedIds.has(runId) && state.soloBackup) {
          state.selectedIds = new Set(state.soloBackup);
          state.soloBackup = null;
        } else {
          state.soloBackup = new Set(state.selectedIds);
          state.selectedIds = new Set([runId]);
        }
        renderAll();
        ensureTracesForSelection();
      } else if (act === 'delta') {
        if (state.deltaMode === 'run' && state.deltaRefId === runId) {
          state.deltaMode = 'off';
          state.deltaRefId = null;
        } else {
          state.deltaMode = 'run';
          state.deltaRefId = runId;
          showToast(`Delta reference pinned: ${shortRunLabel(runById.get(runId))}`);
        }
        syncControlsFromState();
        renderAll();
        ensureTracesForSelection();
      } else if (act === 'inspect') {
        openInspector(runId);
      }
    });

    runList.addEventListener('input', (e) => {
      if (e.target.dataset.act === 'color') {
        const row = e.target.closest('.exp-run-row');
        if (!row) return;
        state.customColors.set(row.dataset.runId, e.target.value);
        e.target.parentElement.style.background = e.target.value;
        updateAllCharts();
      }
    });

    runList.addEventListener('pointerover', (e) => {
      const row = e.target.closest('.exp-run-row');
      setHoveredRun(row ? row.dataset.runId : null);
    });
    runList.addEventListener('pointerleave', () => setHoveredRun(null));

    // Chart legend hover spotlight
    document.getElementById('exp-charts-view').addEventListener('pointerover', (e) => {
      const item = e.target.closest('[data-leg-id]');
      if (item) setHoveredRun(item.dataset.legId);
    });
    document.getElementById('exp-charts-view').addEventListener('pointerout', (e) => {
      if (e.target.closest('[data-leg-id]')) setHoveredRun(null);
    });

    // View tabs
    document.querySelectorAll('[data-view-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.dataset.viewTab;
        syncControlsFromState();
        renderAll();
      });
    });

    // Metric filter
    document.getElementById('exp-metric-search').addEventListener('input', (e) => {
      state.metricSearch = e.target.value;
      rebuildChartGrid();
    });

    // X-axis
    document.getElementById('exp-xaxis').addEventListener('change', (e) => {
      state.xAxis = e.target.value;
      state.globalXRange = null;
      state.cardOverrides.clear();
      updateAllCharts();
    });

    // Smoothing
    document.getElementById('exp-smooth-algo').addEventListener('change', (e) => {
      state.smoothAlgo = e.target.value;
      if (state.smoothAlgo === 'ema' && state.smoothParam > 1) state.smoothParam = 0.92;
      else if (state.smoothAlgo === 'rolling' && state.smoothParam <= 1) state.smoothParam = 50;
      else if (state.smoothAlgo === 'gaussian' && state.smoothParam <= 1) state.smoothParam = 15;
      syncControlsFromState();
      updateAllCharts();
    });

    const onSmoothChange = (val) => {
      const num = Number(val);
      if (!Number.isFinite(num)) return;
      state.smoothParam = num;
      document.getElementById('exp-smooth-slider').value = String(num);
      document.getElementById('exp-smooth-num').value = String(num);
      updateAllCharts();
      if (modalChart) renderModalChart();
    };
    document.getElementById('exp-smooth-slider').addEventListener('input', (e) => onSmoothChange(e.target.value));
    document.getElementById('exp-smooth-num').addEventListener('change', (e) => onSmoothChange(e.target.value));

    document.getElementById('exp-show-raw').addEventListener('change', (e) => {
      state.showRaw = e.target.checked;
      syncControlsFromState();
      updateAllCharts();
    });

    document.getElementById('exp-skip-steps').addEventListener('change', (e) => {
      state.skipSteps = Number(e.target.value) || 0;
      updateAllCharts();
    });

    document.getElementById('exp-logy').addEventListener('change', (e) => {
      state.logY = e.target.checked;
      syncControlsFromState();
      updateAllCharts();
    });

    document.getElementById('exp-clip').addEventListener('change', (e) => {
      state.outlierClip = e.target.checked;
      syncControlsFromState();
      updateAllCharts();
    });

    document.getElementById('exp-delta-mode').addEventListener('change', (e) => {
      state.deltaMode = e.target.value;
      if (state.deltaMode === 'run' && !state.deltaRefId) {
        const first = getSelectedRuns()[0];
        state.deltaRefId = first ? first.id : manifest.runs[0].id;
      }
      state.cardOverrides.clear();
      syncControlsFromState();
      renderAll();
      ensureTracesForSelection();
    });

    document.getElementById('exp-sync-x').addEventListener('change', (e) => {
      state.syncX = e.target.checked;
      syncControlsFromState();
      updateAllCharts();
    });

    document.getElementById('exp-sync-hover').addEventListener('change', (e) => {
      state.syncHover = e.target.checked;
      syncControlsFromState();
    });

    document.getElementById('exp-cols').addEventListener('change', (e) => {
      state.cols = Number(e.target.value) || 3;
      document.getElementById('exp-charts-view').style.setProperty('--exp-cols', String(state.cols));
      setTimeout(() => updateAllCharts(), 30);
    });

    document.getElementById('exp-agg-central')?.addEventListener('change', (e) => {
      state.aggCentral = e.target.value;
      updateAllCharts();
    });
    document.getElementById('exp-agg-band')?.addEventListener('change', (e) => {
      state.aggBand = e.target.value;
      updateAllCharts();
    });
    document.getElementById('exp-show-members')?.addEventListener('change', (e) => {
      state.showMembers = e.target.checked;
      syncControlsFromState();
      updateAllCharts();
    });

    // Options popover toggle
    const moreBtn = document.getElementById('exp-more-btn');
    const morePop = document.getElementById('exp-more-pop');
    if (moreBtn && morePop) {
      const closeMore = () => {
        morePop.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
      };
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextOpen = morePop.hidden;
        if (nextOpen) syncGlobalXInputs();
        morePop.hidden = !nextOpen;
        moreBtn.setAttribute('aria-expanded', String(nextOpen));
      });
      morePop.addEventListener('click', (e) => e.stopPropagation());
      document.addEventListener('click', () => {
        if (!morePop.hidden) closeMore();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !morePop.hidden) closeMore();
      });

      const applyGlobalX = () => {
        const xr = parseRangePair(
          document.getElementById('exp-gx-min')?.value,
          document.getElementById('exp-gx-max')?.value,
          'X'
        );
        if (!xr.ok) return;
        state.globalXRange = xr.range;
        if (xr.range && !state.syncX) {
          state.syncX = true;
          syncControlsFromState();
        }
        updateAllCharts();
        if (modalChart) renderModalChart();
        syncGlobalXInputs();
        if (xr.range) ensureTracesForSelection();
      };

      document.getElementById('exp-gx-apply')?.addEventListener('click', applyGlobalX);
      document.getElementById('exp-gx-reset')?.addEventListener('click', () => {
        state.globalXRange = null;
        state.cardOverrides.clear();
        updateAllCharts();
        if (modalChart) renderModalChart();
        syncGlobalXInputs();
      });
      morePop.addEventListener('click', (e) => {
        const qbtn = e.target.closest('[data-global-qzoom]');
        if (!qbtn) return;
        const tail = computeTailXRange(getGlobalFullXSpan(), Number(qbtn.dataset.globalQzoom));
        if (tail) {
          document.getElementById('exp-gx-min').value = formatRangeNum(tail[0]);
          document.getElementById('exp-gx-max').value = formatRangeNum(tail[1]);
          applyGlobalX();
        }
      });
      for (const id of ['exp-gx-min', 'exp-gx-max']) {
        document.getElementById(id)?.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            applyGlobalX();
          }
        });
      }
    }

    document.getElementById('exp-toggle-sections').addEventListener('click', () => {
      const anyCollapsed = manifest.sections.some((s) => state.collapsedSections.has(s.id));
      state.collapsedSections.clear();
      if (!anyCollapsed) {
        for (const s of manifest.sections) state.collapsedSections.add(s.id);
      }
      rebuildChartGrid();
    });

    // Table view controls
    document.getElementById('exp-table-scope').addEventListener('change', (e) => {
      state.tableScope = e.target.value;
      renderTableView();
    });
    document.getElementById('exp-table-cols').addEventListener('change', (e) => {
      state.tableColGroup = e.target.value;
      renderTableView();
    });
    document.getElementById('exp-table-delta').addEventListener('change', (e) => {
      state.tableDelta = e.target.checked;
      renderTableView();
    });
    document.getElementById('exp-table-csv').addEventListener('click', exportTableCSV);
    document.getElementById('exp-table-container').addEventListener('click', (e) => {
      const th = e.target.closest('th[data-sort]');
      if (th) {
        const k = th.dataset.sort;
        if (state.tableSortCol === k) state.tableSortAsc = !state.tableSortAsc;
        else {
          state.tableSortCol = k;
          state.tableSortAsc = true;
        }
        renderTableView();
        return;
      }
      const btn = e.target.closest('[data-inspect-id]');
      if (btn) openInspector(btn.dataset.inspectId);
    });

    // Scatter controls
    document.getElementById('exp-scatter-scope').addEventListener('change', (e) => {
      state.scatterScope = e.target.value;
      renderScatterView();
    });
    document.getElementById('exp-scatter-x').addEventListener('change', (e) => {
      state.scatterX = e.target.value;
      renderScatterView();
    });
    document.getElementById('exp-scatter-y').addEventListener('change', (e) => {
      state.scatterY = e.target.value;
      renderScatterView();
    });
    document.getElementById('exp-scatter-color').addEventListener('change', (e) => {
      state.scatterColor = e.target.value;
      renderScatterView();
    });
    document.getElementById('exp-scatter-logx').addEventListener('change', (e) => {
      state.scatterLogX = e.target.checked;
      renderScatterView();
    });
    document.getElementById('exp-scatter-logy').addEventListener('change', (e) => {
      state.scatterLogY = e.target.checked;
      renderScatterView();
    });

    // Drawer & Modal close handlers
    document.getElementById('exp-drawer-close').addEventListener('click', closeInspector);
    document.getElementById('exp-drawer-backdrop').addEventListener('click', closeInspector);
    document.getElementById('exp-modal-close').addEventListener('click', closeChartModal);
    document.getElementById('exp-modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'exp-modal-backdrop') closeChartModal();
    });
    document.getElementById('exp-modal-png').addEventListener('click', () => {
      if (!modalChart || !state.modalMetricKey) return;
      const m = manifest.metrics.find((x) => x.key === state.modalMetricKey);
      modalChart.exportPNG(m.label, `openladder_${m.key.replace(/[^a-z0-9]+/gi, '_')}.png`);
    });
    document.getElementById('exp-modal-svg').addEventListener('click', () => {
      if (!modalChart || !state.modalMetricKey) return;
      const m = manifest.metrics.find((x) => x.key === state.modalMetricKey);
      modalChart.exportSVG(m.label, `openladder_${m.key.replace(/[^a-z0-9]+/gi, '_')}.svg`);
    });
    document.getElementById('exp-modal-csv').addEventListener('click', () => {
      if (!modalChart || !state.modalMetricKey) return;
      const m = manifest.metrics.find((x) => x.key === state.modalMetricKey);
      modalChart.exportCSV(`openladder_${m.key.replace(/[^a-z0-9]+/gi, '_')}.csv`);
    });
    document.getElementById('exp-modal-apply')?.addEventListener('click', applyModalRangeInputs);
    document.getElementById('exp-modal-reset').addEventListener('click', () => {
      if (!state.modalMetricKey) return;
      state.cardOverrides.delete(state.modalMetricKey);
      if (state.syncX) state.globalXRange = null;
      renderModalChart();
      updateAllCharts();
      syncGlobalXInputs();
    });
    document.querySelectorAll('[data-modal-qzoom]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!modalChart) return;
        const tail = computeTailXRange(modalChart.getFullXSpan(), Number(btn.dataset.modalQzoom));
        if (tail) {
          document.getElementById('exp-modal-xmin').value = formatRangeNum(tail[0]);
          document.getElementById('exp-modal-xmax').value = formatRangeNum(tail[1]);
          applyModalRangeInputs();
        }
      });
    });
    for (const id of ['exp-modal-xmin', 'exp-modal-xmax', 'exp-modal-ymin', 'exp-modal-ymax']) {
      document.getElementById(id)?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          applyModalRangeInputs();
        }
      });
    }

    // Close popovers on outside click + keyboard shortcuts
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.exp-card-popover') && !e.target.closest('[data-act="xycfg"]')) {
        document.querySelectorAll('.exp-card-popover').forEach((p) => (p.hidden = true));
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!document.getElementById('exp-modal-backdrop').hidden) closeChartModal();
        else if (!document.getElementById('exp-drawer').hidden) closeInspector();
        document.querySelectorAll('.exp-card-popover').forEach((p) => (p.hidden = true));
      } else if ((e.key === 'r' || e.key === 'R') && !e.target.closest('input, select, textarea')) {
        state.globalXRange = null;
        state.cardOverrides.clear();
        updateAllCharts();
        if (modalChart) renderModalChart();
        syncGlobalXInputs();
      }
    });
  }

  /* ═══════════════════════════════════════════════════════════════
   *  Bootstrap
   * ═══════════════════════════════════════════════════════════════ */

  async function boot() {
    document.documentElement.dataset.theme = state.theme;

    if (window.location.protocol === 'file:') {
      const host = document.getElementById('exp-charts-view');
      if (host) {
        host.innerHTML = `<div class="exp-empty-state"><h3>Serve over HTTP to load binary experiment traces</h3><p>Browser security blocks <code>fetch()</code> requests from <code>file://</code>. Run <code>python -m http.server 8000</code> in the repository root and visit <code>http://localhost:8000/explorer.html</code>.</p></div>`;
      }
      return;
    }

    try {
      manifest = await provider.init();
    } catch (err) {
      const host = document.getElementById('exp-charts-view');
      if (host) {
        host.innerHTML = `<div class="exp-empty-state"><h3>Could not load explorer dataset</h3><p>${esc(err.message)}</p></div>`;
      }
      return;
    }

    for (const r of manifest.runs) {
      runById.set(r.id, r);
      if (r.role === 'main_baseline') mainBaselineByScale.set(r.scale, r);
    }

    // Initialize default collapsed sections
    for (const s of manifest.sections) {
      if (!s.default_open) state.collapsedSections.add(s.id);
    }

    // Populate topbar scale chips
    const scaleBar = document.getElementById('exp-scale-chips');
    if (scaleBar) {
      scaleBar.innerHTML = manifest.scales
        .map((s) => `<button type="button" class="exp-chip" data-scale-chip="${esc(s)}">${esc(s)}</button>`)
        .join('');
    }

    // Populate scatter axis options
    const scatterOpts = Object.entries(SCATTER_FIELDS)
      .map(([k, v]) => `<option value="${esc(k)}">${esc(v.label)}</option>`)
      .join('');
    document.getElementById('exp-scatter-x').innerHTML = scatterOpts;
    document.getElementById('exp-scatter-y').innerHTML = scatterOpts;
    document.getElementById('exp-scatter-x').value = state.scatterX;
    document.getElementById('exp-scatter-y').value = state.scatterY;

    applyHashOrDefault();
    bindAllEvents();
    syncControlsFromState();
    rebuildChartGrid();
    renderAll();
    ensureTracesForSelection();

    if (state.inspectRunId) {
      openInspector(state.inspectRunId);
    }
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
