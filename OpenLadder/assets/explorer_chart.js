/* OpenLadder Explorer — High-performance zero-dependency Canvas 2D charting engine.
 * Supports heterogeneous X axes (Step / Tokens / Progress % / FLOPs), prefix-exact EMA / Rolling / Gaussian smoothing,
 * M4 pixel-bucket min-max decimation, group aggregation bands, synchronized crosshairs, box zoom, pan, PNG/SVG/CSV export.
 */
(function (global) {
  'use strict';

  const SMOOTH_CACHE = new Map();
  const MAX_CACHE_ENTRIES = 600;

  function cacheSet(key, val) {
    if (SMOOTH_CACHE.size >= MAX_CACHE_ENTRIES) {
      const firstKey = SMOOTH_CACHE.keys().next().value;
      SMOOTH_CACHE.delete(firstKey);
    }
    SMOOTH_CACHE.set(key, val);
  }

  /**
   * Compute full-prefix smoothed Float32Array (never computed only on zoom slice, preventing left-edge bias).
   * @param {Float32Array} src
   * @param {'ema'|'rolling'|'gaussian'|'none'} algo
   * @param {number} param  EMA alpha in [0, 0.999], Rolling window size, or Gaussian sigma
   * @param {string} cacheId
   */
  function computeSmoothed(src, algo, param, cacheId) {
    if (!src || src.length <= 1 || algo === 'none') return src;
    if (algo === 'ema' && (!param || param <= 0)) return src;
    if (algo === 'rolling' && (!param || param <= 1)) return src;
    if (algo === 'gaussian' && (!param || param <= 0.25)) return src;

    const key = cacheId ? `${cacheId}|${algo}|${param}` : null;
    if (key && SMOOTH_CACHE.has(key)) return SMOOTH_CACHE.get(key);

    const n = src.length;
    const out = new Float32Array(n);

    if (algo === 'ema') {
      const w = Math.min(0.999, Math.max(0, param));
      const oneMinusW = 1 - w;
      let acc = 0;
      let wPow = 1;
      for (let i = 0; i < n; i++) {
        const v = src[i];
        acc = acc * w + oneMinusW * v;
        wPow *= w;
        const denom = 1 - wPow;
        out[i] = denom > 1e-12 ? acc / denom : v;
      }
    } else if (algo === 'rolling') {
      const win = Math.max(1, Math.min(n, Math.round(param)));
      let sum = 0;
      for (let i = 0; i < n; i++) {
        sum += src[i];
        if (i >= win) sum -= src[i - win];
        const count = i < win ? i + 1 : win;
        out[i] = sum / count;
      }
    } else if (algo === 'gaussian') {
      const sigma = Math.max(0.5, Math.min(120, param));
      const radius = Math.min(250, Math.ceil(sigma * 3));
      const kernel = new Float32Array(radius * 2 + 1);
      const inv2s2 = 1 / (2 * sigma * sigma);
      for (let k = -radius; k <= radius; k++) {
        kernel[k + radius] = Math.exp(-k * k * inv2s2);
      }
      for (let i = 0; i < n; i++) {
        const j0 = Math.max(0, i - radius);
        const j1 = Math.min(n - 1, i + radius);
        let num = 0;
        let den = 0;
        for (let j = j0; j <= j1; j++) {
          const wt = kernel[j - i + radius];
          num += src[j] * wt;
          den += wt;
        }
        out[i] = den > 0 ? num / den : src[i];
      }
    } else {
      out.set(src);
    }

    if (key) cacheSet(key, out);
    return out;
  }

  /** Binary search: first index i where arr[i] >= target */
  function lowerBound(arr, target) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Evaluate a series (dense or sparse) at an arbitrary X value (in current X-axis units). */
  function evalSeriesAtX(s, targetX, useSmooth) {
    const ys = useSmooth && s.smoothY ? s.smoothY : s.rawY;
    const n = ys.length;
    if (n === 0) return null;

    if (!s.xSteps) {
      const stepF = targetX / s.xScale;
      if (stepF < 1 - 1e-6 || stepF > n + 1e-6) return null;
      const clamped = Math.max(1, Math.min(n, stepF));
      const idx = clamped - 1;
      const i0 = Math.floor(idx);
      const i1 = Math.min(n - 1, i0 + 1);
      const t = idx - i0;
      const y = i0 === i1 ? ys[i0] : ys[i0] + (ys[i1] - ys[i0]) * t;
      const raw = i0 === i1 ? s.rawY[i0] : s.rawY[i0] + (s.rawY[i1] - s.rawY[i0]) * t;
      const snapI = Math.round(idx);
      return {
        x: (snapI + 1) * s.xScale,
        step: snapI + 1,
        y,
        raw,
        exactY: ys[snapI],
        exactRaw: s.rawY[snapI],
      };
    }

    const xs = s.xSteps;
    const xScale = s.xScale;
    const x0 = xs[0] * xScale;
    const xLast = xs[n - 1] * xScale;
    if (n === 1) {
      return { x: x0, step: xs[0], y: ys[0], raw: s.rawY[0], exactY: ys[0], exactRaw: s.rawY[0] };
    }
    if (targetX < x0 - 1e-9 || targetX > xLast + 1e-9) {
      // Allow nearest snap for sparse validation points within reasonable tolerance
      if (!s.isVal) return null;
    }
    const targetStep = targetX / xScale;
    let hi = lowerBound(xs, targetStep);
    if (hi <= 0) {
      return { x: x0, step: xs[0], y: ys[0], raw: s.rawY[0], exactY: ys[0], exactRaw: s.rawY[0] };
    }
    if (hi >= n) {
      return { x: xLast, step: xs[n - 1], y: ys[n - 1], raw: s.rawY[n - 1], exactY: ys[n - 1], exactRaw: s.rawY[n - 1] };
    }
    const lo = hi - 1;
    const sLo = xs[lo];
    const sHi = xs[hi];
    const t = sHi > sLo ? (targetStep - sLo) / (sHi - sLo) : 0;
    const nearest = Math.abs(targetStep - sLo) <= Math.abs(sHi - targetStep) ? lo : hi;
    return {
      x: s.isVal ? xs[nearest] * xScale : targetX,
      step: xs[nearest],
      y: s.isVal ? ys[nearest] : ys[lo] + (ys[hi] - ys[lo]) * t,
      raw: s.isVal ? s.rawY[nearest] : s.rawY[lo] + (s.rawY[hi] - s.rawY[lo]) * t,
      exactY: ys[nearest],
      exactRaw: s.rawY[nearest],
    };
  }

  /** Apply Delta vs Reference Series cleanly across heterogeneous X grids. */
  function applyDeltaToSeries(series, refSeries) {
    if (!refSeries) return series;
    const n = series.rawY.length;
    const outRaw = new Float32Array(n);
    const outSmooth = series.smoothY ? new Float32Array(n) : null;
    for (let i = 0; i < n; i++) {
      const step = series.xSteps ? series.xSteps[i] : i + 1;
      const x = step * series.xScale;
      const refEval = evalSeriesAtX(refSeries, x, true);
      if (refEval && Number.isFinite(refEval.y)) {
        outRaw[i] = series.rawY[i] - refEval.raw;
        if (outSmooth) outSmooth[i] = series.smoothY[i] - refEval.y;
      } else {
        outRaw[i] = NaN;
        if (outSmooth) outSmooth[i] = NaN;
      }
    }
    return {
      ...series,
      rawY: outRaw,
      smoothY: outSmooth,
    };
  }

  /** Compute group aggregation (central line + uncertainty band) across member series. */
  function computeGroupSeries(groupId, groupLabel, color, members, aggCentral, aggBand, isVal) {
    if (!members.length) return null;
    let xMin = Infinity;
    let xMax = -Infinity;
    for (const s of members) {
      const n = s.rawY.length;
      if (!n) continue;
      const a = (s.xSteps ? s.xSteps[0] : 1) * s.xScale;
      const b = (s.xSteps ? s.xSteps[n - 1] : n) * s.xScale;
      if (a < xMin) xMin = a;
      if (b > xMax) xMax = b;
    }
    if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || xMax < xMin) return null;

    let gridX;
    if (isVal) {
      // Collect sorted unique X checkpoints (merging close ones within 0.5% of span)
      const allX = [];
      for (const s of members) {
        if (!s.xSteps) continue;
        for (let i = 0; i < s.xSteps.length; i++) allX.push(s.xSteps[i] * s.xScale);
      }
      allX.sort((a, b) => a - b);
      const eps = Math.max(1e-9, (xMax - xMin) * 0.008);
      const merged = [];
      for (const x of allX) {
        if (!merged.length || x - merged[merged.length - 1] > eps) merged.push(x);
      }
      gridX = Float64Array.from(merged);
    } else {
      const bins = 300;
      gridX = new Float64Array(bins);
      const span = xMax - xMin;
      for (let i = 0; i < bins; i++) {
        gridX[i] = span > 0 ? xMin + (span * i) / (bins - 1) : xMin;
      }
    }

    const m = gridX.length;
    const ys = new Float32Array(m);
    const bandLo = new Float32Array(m);
    const bandHi = new Float32Array(m);
    const vals = [];

    for (let bi = 0; bi < m; bi++) {
      const gx = gridX[bi];
      vals.length = 0;
      for (const s of members) {
        const ev = evalSeriesAtX(s, gx, true);
        if (ev && Number.isFinite(ev.y)) {
          if (isVal && Math.abs(ev.x - gx) > Math.max(1e-9, (xMax - xMin) * 0.05)) continue;
          vals.push(ev.y);
        }
      }
      if (!vals.length) {
        ys[bi] = NaN;
        bandLo[bi] = NaN;
        bandHi[bi] = NaN;
        continue;
      }
      vals.sort((a, b) => a - b);
      const k = vals.length;
      let mean = 0;
      for (let j = 0; j < k; j++) mean += vals[j];
      mean /= k;

      const median = k % 2 ? vals[(k - 1) >> 1] : 0.5 * (vals[(k >> 1) - 1] + vals[k >> 1]);
      if (aggCentral === 'median') ys[bi] = median;
      else if (aggCentral === 'min') ys[bi] = vals[0];
      else if (aggCentral === 'max') ys[bi] = vals[k - 1];
      else ys[bi] = mean;

      if (aggBand === 'minmax') {
        bandLo[bi] = vals[0];
        bandHi[bi] = vals[k - 1];
      } else if (aggBand === 'std') {
        let vsum = 0;
        for (let j = 0; j < k; j++) {
          const d = vals[j] - mean;
          vsum += d * d;
        }
        const sd = k > 1 ? Math.sqrt(vsum / k) : 0;
        bandLo[bi] = mean - sd;
        bandHi[bi] = mean + sd;
      } else if (aggBand === 'iqr') {
        bandLo[bi] = vals[Math.floor(0.25 * (k - 1))];
        bandHi[bi] = vals[Math.ceil(0.75 * (k - 1))];
      } else {
        bandLo[bi] = NaN;
        bandHi[bi] = NaN;
      }
    }

    return {
      id: `group:${groupId}`,
      label: `${groupLabel} (n=${members.length})`,
      color,
      xScale: 1,
      xSteps: gridX,
      rawY: ys,
      smoothY: ys,
      bandLo: aggBand === 'none' ? null : bandLo,
      bandHi: aggBand === 'none' ? null : bandHi,
      isVal,
      isGroup: true,
      groupCount: members.length,
    };
  }

  /** Clean number formatters for axes & tooltips */
  function formatVal(v) {
    if (v == null || !Number.isFinite(v)) return '—';
    const av = Math.abs(v);
    if (av === 0) return '0';
    if (av < 1e-4 || av >= 1e6) return v.toExponential(3);
    if (av < 0.01) return v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    if (av < 10) return v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
    if (av < 1000) return v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    return v.toLocaleString('en-US', { maximumFractionDigits: 1 });
  }

  function formatTickY(v) {
    if (!Number.isFinite(v)) return '';
    const av = Math.abs(v);
    if (av === 0) return '0';
    if (av < 1e-3 || av >= 1e5) return v.toExponential(1);
    if (av < 0.1) return Number(v.toPrecision(3)).toString();
    if (av < 10) return Number(v.toFixed(3)).toString();
    if (av < 100) return Number(v.toFixed(2)).toString();
    return Number(v.toFixed(0)).toString();
  }

  function formatAxisX(v, xAxis) {
    if (!Number.isFinite(v)) return '';
    if (xAxis === 'tokens') {
      if (Math.abs(v) >= 10) return `${v.toFixed(1).replace(/\.0$/, '')}B`;
      return `${v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}B`;
    }
    if (xAxis === 'progress') {
      return `${Math.round(v * 10) / 10}%`;
    }
    if (xAxis === 'flops') {
      return v === 0 ? '0' : v.toExponential(1);
    }
    // step
    if (Math.abs(v) >= 1000) {
      const k = v / 1000;
      return `${Number(k.toFixed(k < 10 ? 1 : 0))}k`;
    }
    return String(Math.round(v));
  }

  function niceTicks(min, max, maxTicks, isLog) {
    if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
    if (isLog) {
      if (min <= 0 || max <= 0) return [];
      const e0 = Math.floor(Math.log10(min));
      const e1 = Math.ceil(Math.log10(max));
      const ticks = [];
      const mults = e1 - e0 <= 2 ? [1, 2, 5] : [1];
      for (let e = e0; e <= e1; e++) {
        const base = Math.pow(10, e);
        for (const m of mults) {
          const val = base * m;
          if (val >= min * 0.999 && val <= max * 1.001) ticks.push(val);
        }
      }
      if (ticks.length < 2) return [min, max];
      return ticks;
    }
    const span = max - min;
    if (span <= 0) return [min];
    const rough = span / Math.max(2, maxTicks);
    const pow10 = Math.pow(10, Math.floor(Math.log10(rough)));
    const norm = rough / pow10;
    let step;
    if (norm <= 1.2) step = 1 * pow10;
    else if (norm <= 2.4) step = 2 * pow10;
    else if (norm <= 3.5) step = 2.5 * pow10;
    else if (norm <= 6.5) step = 5 * pow10;
    else step = 10 * pow10;

    const start = Math.ceil(min / step - 1e-9) * step;
    const ticks = [];
    for (let v = start; v <= max + step * 1e-6; v += step) {
      ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
      if (ticks.length > 20) break;
    }
    return ticks;
  }

  function themeColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      bg: cs.getPropertyValue('--exp-chart-bg').trim() || '#ffffff',
      grid: cs.getPropertyValue('--exp-grid').trim() || '#ebebeb',
      axis: cs.getPropertyValue('--exp-axis').trim() || '#909090',
      ink: cs.getPropertyValue('--exp-ink').trim() || '#0f0f0f',
      muted: cs.getPropertyValue('--exp-muted').trim() || '#606060',
      crosshair: cs.getPropertyValue('--exp-crosshair').trim() || '#606060',
      accent: cs.getPropertyValue('--exp-accent').trim() || '#2d68ff',
      mono: cs.getPropertyValue('--exp-mono').trim() || 'monospace',
    };
  }

  /**
   * Interactive high-density Canvas 2D Time-Series Chart.
   */
  class LineChart {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = opts || {};
      this.series = [];
      this.xAxis = 'step';
      this.xRange = null; // [min, max] or null for auto
      this.yRange = null; // [min, max] or null for auto
      this.logY = false;
      this.showRaw = true;
      this.smoothActive = false;
      this.skipSteps = 0;
      this.outlierClip = true;
      this.hoveredRunId = null;
      this.cursorX = null;
      this.isDelta = false;
      this.wheelZoom = Boolean(opts && opts.wheelZoom);

      this._plot = { left: 54, right: 12, top: 10, bottom: 26, w: 300, h: 180 };
      this._bounds = { x0: 0, x1: 1, y0: 0, y1: 1 };
      this._drag = null;
      this._raf = 0;
      this._bindEvents();
      this._observeResize();
    }

    setState(patch) {
      Object.assign(this, patch);
      if (
        'series' in patch ||
        'xRange' in patch ||
        'yRange' in patch ||
        'logY' in patch ||
        'skipSteps' in patch ||
        'outlierClip' in patch ||
        'smoothActive' in patch ||
        'xAxis' in patch
      ) {
        this._computeBounds();
      }
      this.scheduleRender();
    }

    scheduleRender() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = 0;
        this.render();
      });
    }

    _observeResize() {
      if ('ResizeObserver' in window) {
        this._ro = new ResizeObserver(() => this.scheduleRender());
        this._ro.observe(this.canvas.parentElement || this.canvas);
      }
    }

    destroy() {
      if (this._ro) this._ro.disconnect();
      if (this._raf) cancelAnimationFrame(this._raf);
    }

    _computeBounds() {
      let dataX0 = Infinity;
      let dataX1 = -Infinity;
      let rawX0 = Infinity;
      let rawX1 = -Infinity;

      for (const s of this.series) {
        const n = s.rawY.length;
        if (!n) continue;
        const rx0 = (s.xSteps ? s.xSteps[0] : 1) * s.xScale;
        const rx1 = (s.xSteps ? s.xSteps[n - 1] : n) * s.xScale;
        if (rx0 < rawX0) rawX0 = rx0;
        if (rx1 > rawX1) rawX1 = rx1;
        const sx0 = !s.isVal && !s.isConst ? Math.min(0, rx0) : rx0;
        const sx1 = rx1;
        if (sx0 < dataX0) dataX0 = sx0;
        if (sx1 > dataX1) dataX1 = sx1;
      }

      if (!Number.isFinite(dataX0) || !Number.isFinite(dataX1)) {
        dataX0 = 0;
        dataX1 = 1;
        rawX0 = 0;
        rawX1 = 1;
      } else if (dataX0 === dataX1) {
        dataX0 -= 1;
        dataX1 += 1;
      }
      this._dataX = [dataX0, dataX1];
      this._fullX = [dataX0, dataX1];

      const hasXMin = this.xRange && this.xRange[0] != null && Number.isFinite(this.xRange[0]);
      const hasXMax = this.xRange && this.xRange[1] != null && Number.isFinite(this.xRange[1]);
      const hasCustomX = hasXMin || hasXMax;
      let x0 = hasXMin ? this.xRange[0] : hasXMax ? Math.min(0, rawX0) : dataX0;
      let x1 = hasXMax ? this.xRange[1] : dataX1;
      if (x1 <= x0) {
        if (hasXMin && !hasXMax) x1 = x0 + Math.max(1, Math.abs(x0) * 0.1);
        else if (!hasXMin && hasXMax) x0 = x1 - Math.max(1, Math.abs(x1) * 0.1);
        else {
          x0 = dataX0;
          x1 = dataX1;
        }
      }

      const hasYMin = this.yRange && this.yRange[0] != null && Number.isFinite(this.yRange[0]) && (!this.logY || this.yRange[0] > 0);
      const hasYMax = this.yRange && this.yRange[1] != null && Number.isFinite(this.yRange[1]) && (!this.logY || this.yRange[1] > 0);
      let y0 = Infinity;
      let y1 = -Infinity;

      if (hasYMin && hasYMax && this.yRange[1] > this.yRange[0]) {
        y0 = this.yRange[0];
        y1 = this.yRange[1];
      } else {
        const samplePool = [];
        for (const s of this.series) {
          const ys = this.smoothActive && s.smoothY ? s.smoothY : s.rawY;
          const n = ys.length;
          if (!n) continue;
          let i0 = 0;
          let i1 = n - 1;
          if (!s.xSteps) {
            const minStep = !s.isVal && !s.isConst && !hasCustomX ? this.skipSteps + 1 : 1;
            i0 = Math.max(minStep - 1, Math.floor(x0 / s.xScale) - 1);
            i1 = Math.min(n - 1, Math.ceil(x1 / s.xScale));
          } else {
            i0 = Math.max(0, lowerBound(s.xSteps, x0 / s.xScale) - 1);
            i1 = Math.min(n - 1, lowerBound(s.xSteps, x1 / s.xScale));
          }
          if (i0 > i1) continue;
          const count = i1 - i0 + 1;
          const stride = Math.max(1, Math.floor(count / 400));
          for (let i = i0; i <= i1; i += stride) {
            const v = ys[i];
            if (Number.isFinite(v) && (!this.logY || v > 0)) {
              if (v < y0) y0 = v;
              if (v > y1) y1 = v;
              if (this.outlierClip && !s.isVal && !s.isConst && !s.isGroup) samplePool.push(v);
            }
            if (s.bandLo && Number.isFinite(s.bandLo[i]) && (!this.logY || s.bandLo[i] > 0)) {
              if (s.bandLo[i] < y0) y0 = s.bandLo[i];
            }
            if (s.bandHi && Number.isFinite(s.bandHi[i]) && (!this.logY || s.bandHi[i] > 0)) {
              if (s.bandHi[i] > y1) y1 = s.bandHi[i];
            }
          }
          // Always include last visible point
          const vlast = ys[i1];
          if (Number.isFinite(vlast) && (!this.logY || vlast > 0)) {
            if (vlast < y0) y0 = vlast;
            if (vlast > y1) y1 = vlast;
          }
        }

        // Gentle outlier guard (only trims extreme top/bottom spikes when raw span >> p01..p99)
        if (this.outlierClip && samplePool.length >= 40) {
          samplePool.sort((a, b) => a - b);
          const pLow = samplePool[Math.floor(samplePool.length * 0.005)];
          const pHigh = samplePool[Math.floor(samplePool.length * 0.995)];
          const coreSpan = Math.max(1e-12, pHigh - pLow);
          if (y1 - pHigh > coreSpan * 1.4) y1 = pHigh + coreSpan * 0.12;
          if (pLow - y0 > coreSpan * 1.4) y0 = pLow - coreSpan * 0.12;
        }

        if (!Number.isFinite(y0) || !Number.isFinite(y1)) {
          y0 = this.logY ? 0.01 : 0;
          y1 = 1;
        } else if (y0 === y1) {
          const pad = Math.abs(y0) * 0.1 || 0.5;
          y0 -= pad;
          y1 += pad;
        } else if (this.logY) {
          y0 = Math.max(1e-12, y0 * 0.85);
          y1 = y1 * 1.15;
        } else {
          const pad = (y1 - y0) * 0.06;
          y0 -= pad;
          y1 += pad;
        }

        if (hasYMin) y0 = this.yRange[0];
        if (hasYMax) y1 = this.yRange[1];
        if (y1 <= y0) {
          const span = Math.max(Math.abs(hasYMin ? y0 : y1) * 0.15, 0.5);
          if (hasYMin && !hasYMax) y1 = y0 + span;
          else if (!hasYMin && hasYMax) y0 = y1 - span;
        }
      }

      if (this.logY) {
        y0 = Math.max(1e-12, y0);
        y1 = Math.max(y0 * 1.05, y1);
      }

      this._bounds = { x0, x1, y0, y1 };
    }

    getFullXSpan() {
      return this._fullX || this._dataX || [this._bounds.x0, this._bounds.x1];
    }

    _xToPx(x) {
      const { left, w } = this._plot;
      const { x0, x1 } = this._bounds;
      return left + ((x - x0) / (x1 - x0)) * w;
    }

    _pxToX(px) {
      const { left, w } = this._plot;
      const { x0, x1 } = this._bounds;
      return x0 + ((px - left) / w) * (x1 - x0);
    }

    _yToPx(y) {
      const { top, h } = this._plot;
      const { y0, y1 } = this._bounds;
      if (this.logY) {
        if (y <= 0) return top + h + 40;
        const ly0 = Math.log10(y0);
        const ly1 = Math.log10(y1);
        return top + h - ((Math.log10(y) - ly0) / (ly1 - ly0)) * h;
      }
      return top + h - ((y - y0) / (y1 - y0)) * h;
    }

    _pxToY(py) {
      const { top, h } = this._plot;
      const { y0, y1 } = this._bounds;
      const frac = 1 - (py - top) / h;
      if (this.logY) {
        const ly0 = Math.log10(y0);
        const ly1 = Math.log10(y1);
        return Math.pow(10, ly0 + frac * (ly1 - ly0));
      }
      return y0 + frac * (y1 - y0);
    }

    render() {
      const parent = this.canvas.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      const cw = Math.max(120, Math.floor(rect.width));
      const ch = Math.max(120, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      if (this.canvas.width !== Math.floor(cw * dpr) || this.canvas.height !== Math.floor(ch * dpr)) {
        this.canvas.width = Math.floor(cw * dpr);
        this.canvas.height = Math.floor(ch * dpr);
      }

      const ctx = this.ctx;
      ctx.save();
      ctx.scale(dpr, dpr);
      this._drawToContext(ctx, cw, ch, { showCrosshair: true, showDrag: true });
      ctx.restore();
    }

    _drawToContext(ctx, cw, ch, flags) {
      const colors = themeColors();
      this._computeBounds();

      const yTicks = niceTicks(this._bounds.y0, this._bounds.y1, 5, this.logY);
      const yLabels = yTicks.map(formatTickY);
      ctx.font = `10.5px ${colors.mono}`;
      let maxLabelW = 36;
      for (const lbl of yLabels) {
        const w = ctx.measureText(lbl).width;
        if (w > maxLabelW) maxLabelW = w;
      }
      const left = Math.min(72, Math.ceil(maxLabelW + 12));
      const right = 12;
      const top = flags.title ? 28 : 10;
      const bottom = 24;
      const plotW = Math.max(40, cw - left - right);
      const plotH = Math.max(40, ch - top - bottom);
      this._plot = { left, right, top, bottom, w: plotW, h: plotH };

      // Background
      ctx.fillStyle = colors.bg;
      ctx.fillRect(0, 0, cw, ch);

      if (flags.title) {
        ctx.fillStyle = colors.ink;
        ctx.font = `600 13px -apple-system, BlinkMacSystemFont, Inter, sans-serif`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(flags.title, left, 8);
      }

      // Empty state
      if (!this.series.length) {
        ctx.fillStyle = colors.muted;
        ctx.font = `12px -apple-system, BlinkMacSystemFont, Inter, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('No visible series for this metric', left + plotW / 2, top + plotH / 2);
        return;
      }

      // Grid lines & axis ticks
      const xTicks = niceTicks(this._bounds.x0, this._bounds.x1, Math.max(3, Math.floor(plotW / 76)), false);
      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const yv of yTicks) {
        const py = Math.round(this._yToPx(yv)) + 0.5;
        if (py >= top && py <= top + plotH) {
          ctx.moveTo(left, py);
          ctx.lineTo(left + plotW, py);
        }
      }
      for (const xv of xTicks) {
        const px = Math.round(this._xToPx(xv)) + 0.5;
        if (px >= left && px <= left + plotW) {
          ctx.moveTo(px, top);
          ctx.lineTo(px, top + plotH);
        }
      }
      ctx.stroke();

      // Zero baseline for delta mode
      if (this.isDelta && this._bounds.y0 < 0 && this._bounds.y1 > 0) {
        const py0 = Math.round(this._yToPx(0)) + 0.5;
        ctx.save();
        ctx.strokeStyle = colors.axis;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(left, py0);
        ctx.lineTo(left + plotW, py0);
        ctx.stroke();
        ctx.restore();
      }

      // Plot frame border (bottom & left)
      ctx.strokeStyle = colors.grid;
      ctx.beginPath();
      ctx.moveTo(left + 0.5, top);
      ctx.lineTo(left + 0.5, top + plotH + 0.5);
      ctx.lineTo(left + plotW, top + plotH + 0.5);
      ctx.stroke();

      // Y tick labels
      ctx.fillStyle = colors.axis;
      ctx.font = `10.5px ${colors.mono}`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let i = 0; i < yTicks.length; i++) {
        const py = this._yToPx(yTicks[i]);
        if (py >= top - 4 && py <= top + plotH + 4) {
          ctx.fillText(yLabels[i], left - 6, py);
        }
      }

      // X tick labels
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const xv of xTicks) {
        const px = this._xToPx(xv);
        if (px >= left - 4 && px <= left + plotW + 4) {
          ctx.fillText(formatAxisX(xv, this.xAxis), px, top + plotH + 5);
        }
      }

      // Clip inside plot area for curves & bands
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, top, plotW, plotH);
      ctx.clip();

      const hasHover = Boolean(this.hoveredRunId);

      // Pass 1: Shaded group bands
      for (const s of this.series) {
        if (!s.bandLo || !s.bandHi || !s.xSteps) continue;
        const dimmed = hasHover && s.id !== this.hoveredRunId;
        this._drawBand(ctx, s, dimmed ? 0.05 : 0.16);
      }

      // Pass 2: Raw ghost curves (when smoothing is active & showRaw is on)
      if (this.smoothActive && this.showRaw) {
        for (const s of this.series) {
          if (s.isVal || s.isConst || s.isGroup || !s.smoothY) continue;
          const dimmed = hasHover && s.id !== this.hoveredRunId;
          const alpha = dimmed ? 0.06 : s.id === this.hoveredRunId ? 0.35 : 0.22;
          this._drawSeriesPath(ctx, s, s.rawY, 1.0, alpha, false);
        }
      }

      // Pass 3: Main curves (non-hovered first, then hovered on top!)
      const ordered = hasHover
        ? [...this.series.filter((s) => s.id !== this.hoveredRunId), ...this.series.filter((s) => s.id === this.hoveredRunId)]
        : this.series;

      for (const s of ordered) {
        const ys = this.smoothActive && s.smoothY ? s.smoothY : s.rawY;
        const isHi = hasHover && s.id === this.hoveredRunId;
        const dimmed = hasHover && !isHi;
        const width = isHi ? 2.5 : s.isGroup ? 2.1 : s.isMember ? 1.0 : 1.65;
        const alpha = dimmed ? 0.16 : s.isMember ? 0.4 : 0.96;
        this._drawSeriesPath(ctx, s, ys, width, alpha, Boolean(s.isVal));
      }

      // Crosshair & active hover dots (auto-snap crosshair to nearest eval checkpoint on sparse val charts)
      if (flags.showCrosshair && this.cursorX != null) {
        const isValChart = this.series.some((s) => s.isVal);
        let drawX = this.cursorX;
        const evalPoints = [];
        let bestDist = Infinity;
        for (const s of this.series) {
          if (s.isMember) continue;
          const ev = evalSeriesAtX(s, this.cursorX, this.smoothActive);
          if (!ev || !Number.isFinite(ev.y)) continue;
          evalPoints.push({ s, ev });
          if (isValChart) {
            const dist = Math.abs(ev.x - this.cursorX);
            if (dist < bestDist) {
              bestDist = dist;
              drawX = ev.x;
            }
          }
        }
        if (drawX >= this._bounds.x0 && drawX <= this._bounds.x1) {
          const cx = Math.round(this._xToPx(drawX)) + 0.5;
          ctx.save();
          ctx.strokeStyle = colors.crosshair;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(cx, top);
          ctx.lineTo(cx, top + plotH);
          ctx.stroke();
          ctx.setLineDash([]);

          for (const { s, ev } of evalPoints) {
            const px = this._xToPx(ev.x);
            const py = this._yToPx(ev.y);
            if (px < left - 4 || px > left + plotW + 4 || py < top - 4 || py > top + plotH + 4) continue;
            ctx.fillStyle = s.color;
            ctx.beginPath();
            const rad = isValChart ? (s.id === this.hoveredRunId ? 5.0 : 4.0) : s.id === this.hoveredRunId ? 4.2 : 3.0;
            ctx.arc(px, py, rad, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = colors.bg;
            ctx.lineWidth = 1.4;
            ctx.stroke();
          }
          ctx.restore();
        }
      }

      // Drag selection rectangle + live X/Y readout badge
      if (flags.showDrag && this._drag && this._drag.mode === 'zoom') {
        const { xA, yA, xB, yB } = this._drag;
        const dx = Math.abs(xB - xA);
        const dy = Math.abs(yB - yA);
        const isBox = dx > 10 && dy >= 22;
        const rx = Math.max(left, Math.min(xA, xB));
        const rw = Math.min(left + plotW, Math.max(xA, xB)) - rx;
        const ry = isBox ? Math.max(top, Math.min(yA, yB)) : top;
        const rh = isBox ? Math.min(top + plotH, Math.max(yA, yB)) - ry : plotH;
        ctx.fillStyle = 'rgba(45, 104, 255, 0.14)';
        ctx.strokeStyle = 'rgba(45, 104, 255, 0.72)';
        ctx.lineWidth = 1;
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx + 0.5, ry + 0.5, Math.max(0, rw - 1), Math.max(0, rh - 1));

        if (dx > 6) {
          const xv0 = this._pxToX(rx);
          const xv1 = this._pxToX(rx + rw);
          let label = `X ${formatAxisX(xv0, this.xAxis)}–${formatAxisX(xv1, this.xAxis)}`;
          if (isBox) {
            const yv1 = this._pxToY(ry);
            const yv0 = this._pxToY(ry + rh);
            label += ` · Y ${formatVal(yv0)}–${formatVal(yv1)}`;
          }
          ctx.font = `10.5px ${colors.mono}`;
          const tw = ctx.measureText(label).width + 10;
          const th = 18;
          const bx = Math.max(left + 4, Math.min(left + plotW - tw - 4, rx + 4));
          const by = Math.max(top + 4, Math.min(top + plotH - th - 4, ry + 4));
          ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
          ctx.fillRect(bx, by, tw, th);
          ctx.fillStyle = '#f8fafc';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, bx + 5, by + th / 2);
        }
      }

      ctx.restore();
    }

    _drawBand(ctx, s, alpha) {
      const xs = s.xSteps;
      const lo = s.bandLo;
      const hi = s.bandHi;
      const n = xs.length;
      if (n < 2) return;

      ctx.save();
      ctx.fillStyle = s.color;
      ctx.globalAlpha = alpha;

      let segStart = -1;
      const flushSeg = (a, b) => {
        if (b - a < 1) return;
        ctx.beginPath();
        for (let i = a; i <= b; i++) {
          const px = this._xToPx(xs[i] * s.xScale);
          const py = this._yToPx(hi[i]);
          if (i === a) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        for (let i = b; i >= a; i--) {
          const px = this._xToPx(xs[i] * s.xScale);
          const py = this._yToPx(lo[i]);
          ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fill();
      };

      for (let i = 0; i < n; i++) {
        const valid = Number.isFinite(lo[i]) && Number.isFinite(hi[i]) && (!this.logY || (lo[i] > 0 && hi[i] > 0));
        if (valid) {
          if (segStart < 0) segStart = i;
        } else if (segStart >= 0) {
          flushSeg(segStart, i - 1);
          segStart = -1;
        }
      }
      if (segStart >= 0) flushSeg(segStart, n - 1);
      ctx.restore();
    }

    /** M4 pixel-bucket min-max decimation for ultra-fast, zero-aliasing rendering */
    _drawSeriesPath(ctx, s, ys, lineWidth, alpha, withMarkers) {
      const n = ys.length;
      if (!n) return;
      const { x0, x1 } = this._bounds;
      const { left, w } = this._plot;

      let i0 = 0;
      let i1 = n - 1;
      if (!s.xSteps) {
        i0 = Math.max(0, Math.floor(x0 / s.xScale) - 1);
        i1 = Math.min(n - 1, Math.ceil(x1 / s.xScale) + 1);
      } else {
        i0 = Math.max(0, lowerBound(s.xSteps, x0 / s.xScale) - 1);
        i1 = Math.min(n - 1, lowerBound(s.xSteps, x1 / s.xScale) + 1);
      }
      if (i0 > i1) return;

      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.globalAlpha = alpha;
      ctx.beginPath();

      const count = i1 - i0 + 1;
      const maxDirect = Math.ceil(w * 2.2);

      if (count <= maxDirect) {
        let penDown = false;
        for (let i = i0; i <= i1; i++) {
          const y = ys[i];
          if (!Number.isFinite(y) || (this.logY && y <= 0)) {
            penDown = false;
            continue;
          }
          const x = (s.xSteps ? s.xSteps[i] : i + 1) * s.xScale;
          const px = this._xToPx(x);
          const py = this._yToPx(y);
          if (!penDown) {
            ctx.moveTo(px, py);
            penDown = true;
          } else {
            ctx.lineTo(px, py);
          }
        }
      } else {
        // M4 per-pixel bucket (first, min, max, last)
        const buckets = Math.max(1, Math.floor(w));
        const pxScale = buckets / (x1 - x0);
        let curBucket = -999999;
        let bFirstY = 0;
        let bMinY = 0;
        let bMaxY = 0;
        let bLastY = 0;
        let bFirstPx = 0;
        let bMinPx = 0;
        let bMaxPx = 0;
        let bLastPx = 0;
        let bHas = false;
        let penDown = false;

        const flushBucket = () => {
          if (!bHas) return;
          const pts =
            bMinPx <= bMaxPx
              ? [
                  [bFirstPx, bFirstY],
                  [bMinPx, bMinY],
                  [bMaxPx, bMaxY],
                  [bLastPx, bLastY],
                ]
              : [
                  [bFirstPx, bFirstY],
                  [bMaxPx, bMaxY],
                  [bMinPx, bMinY],
                  [bLastPx, bLastY],
                ];
          for (let p = 0; p < 4; p++) {
            const px = pts[p][0];
            const py = this._yToPx(pts[p][1]);
            if (!penDown) {
              ctx.moveTo(px, py);
              penDown = true;
            } else {
              ctx.lineTo(px, py);
            }
          }
          bHas = false;
        };

        for (let i = i0; i <= i1; i++) {
          const y = ys[i];
          if (!Number.isFinite(y) || (this.logY && y <= 0)) {
            flushBucket();
            penDown = false;
            continue;
          }
          const x = (s.xSteps ? s.xSteps[i] : i + 1) * s.xScale;
          const b = Math.floor((x - x0) * pxScale);
          const px = left + ((x - x0) / (x1 - x0)) * w;
          if (b !== curBucket) {
            flushBucket();
            curBucket = b;
            bFirstY = bMinY = bMaxY = bLastY = y;
            bFirstPx = bMinPx = bMaxPx = bLastPx = px;
            bHas = true;
          } else {
            bLastY = y;
            bLastPx = px;
            if (y < bMinY) {
              bMinY = y;
              bMinPx = px;
            }
            if (y > bMaxY) {
              bMaxY = y;
              bMaxPx = px;
            }
          }
        }
        flushBucket();
      }
      ctx.stroke();

      if (withMarkers && count <= 64) {
        ctx.fillStyle = s.color;
        for (let i = i0; i <= i1; i++) {
          const y = ys[i];
          if (!Number.isFinite(y) || (this.logY && y <= 0)) continue;
          const x = (s.xSteps ? s.xSteps[i] : i + 1) * s.xScale;
          const px = this._xToPx(x);
          const py = this._yToPx(y);
          ctx.beginPath();
          ctx.arc(px, py, 2.8, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    _localPos(e) {
      const rect = this.canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    _bindEvents() {
      const el = this.canvas;

      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !this.series.length) return;
        const pos = this._localPos(e);
        const { left, top, w, h } = this._plot;
        if (pos.x < left || pos.x > left + w || pos.y < top || pos.y > top + h) return;
        el.setPointerCapture(e.pointerId);
        this._drag = {
          mode: e.shiftKey ? 'pan' : 'zoom',
          xA: pos.x,
          yA: pos.y,
          xB: pos.x,
          yB: pos.y,
          origBounds: { ...this._bounds },
        };
      });

      el.addEventListener('pointermove', (e) => {
        const pos = this._localPos(e);
        const { left, top, w, h } = this._plot;

        if (this._drag) {
          this._drag.xB = pos.x;
          this._drag.yB = pos.y;
          if (this._drag.mode === 'pan') {
            const dxPx = pos.x - this._drag.xA;
            const b = this._drag.origBounds;
            const dxVal = -(dxPx / w) * (b.x1 - b.x0);
            const nextX = [b.x0 + dxVal, b.x1 + dxVal];
            let nextY = this.yRange;
            if (this.yRange && !this.logY) {
              const dyPx = pos.y - this._drag.yA;
              const dyVal = (dyPx / h) * (b.y1 - b.y0);
              nextY = [b.y0 + dyVal, b.y1 + dyVal];
            }
            if (this.opts.onZoom) this.opts.onZoom(nextX, nextY, true);
          } else {
            this.scheduleRender();
          }
          return;
        }

        if (pos.x >= left && pos.x <= left + w && pos.y >= top && pos.y <= top + h && this.series.length) {
          const cx = this._pxToX(pos.x);
          if (this.opts.onHover) this.opts.onHover(cx, e.clientX, e.clientY, this);
        } else {
          if (this.opts.onLeave) this.opts.onLeave(this);
        }
      });

      const finishDrag = (e) => {
        if (!this._drag) return;
        const d = this._drag;
        this._drag = null;
        try {
          el.releasePointerCapture(e.pointerId);
        } catch {}

        if (d.mode === 'zoom') {
          const dx = Math.abs(d.xB - d.xA);
          const dy = Math.abs(d.yB - d.yA);
          if (dx > 6) {
            const xMin = this._pxToX(Math.min(d.xA, d.xB));
            const xMax = this._pxToX(Math.max(d.xA, d.xB));
            let yRange = null;
            if (dx > 10 && dy >= 22) {
              const yMax = this._pxToY(Math.min(d.yA, d.yB));
              const yMin = this._pxToY(Math.max(d.yA, d.yB));
              if (Number.isFinite(yMin) && Number.isFinite(yMax) && yMax > yMin) {
                yRange = [yMin, yMax];
              }
            }
            if (xMax > xMin && this.opts.onZoom) {
              this.opts.onZoom([xMin, xMax], yRange, false);
            }
          }
        }
        this.scheduleRender();
      };

      el.addEventListener('pointerup', finishDrag);
      el.addEventListener('pointercancel', finishDrag);
      el.addEventListener('pointerleave', () => {
        if (!this._drag && this.opts.onLeave) this.opts.onLeave(this);
      });

      el.addEventListener('dblclick', () => {
        if (this.opts.onResetZoom) this.opts.onResetZoom();
      });

      el.addEventListener(
        'wheel',
        (e) => {
          if (!this.wheelZoom && !e.ctrlKey && !e.metaKey) return;
          if (!this.series.length) return;
          e.preventDefault();
          const pos = this._localPos(e);
          const { left, w } = this._plot;
          const frac = Math.max(0, Math.min(1, (pos.x - left) / w));
          const { x0, x1 } = this._bounds;
          const anchor = x0 + frac * (x1 - x0);
          const factor = e.deltaY > 0 ? 1.22 : 1 / 1.22;
          const newSpan = Math.max(1e-9, (x1 - x0) * factor);
          const nx0 = anchor - frac * newSpan;
          const nx1 = anchor + (1 - frac) * newSpan;
          if (this.opts.onZoom) this.opts.onZoom([nx0, nx1], this.yRange, false);
        },
        { passive: false }
      );
    }

    /** Export crisp 2x PNG */
    exportPNG(title, filename) {
      const w = 1040;
      const h = 580;
      const off = document.createElement('canvas');
      off.width = w * 2;
      off.height = h * 2;
      const ctx = off.getContext('2d');
      ctx.scale(2, 2);

      const savedPlot = { ...this._plot };
      const savedBounds = { ...this._bounds };
      const legendH = Math.min(120, Math.ceil(this.series.length / 4) * 18 + 16);
      this._drawToContext(ctx, w, h - legendH, { title, showCrosshair: false, showDrag: false });

      const colors = themeColors();
      ctx.fillStyle = colors.bg;
      ctx.fillRect(0, h - legendH, w, legendH);
      ctx.font = `11px -apple-system, BlinkMacSystemFont, Inter, sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const colW = (w - 40) / 4;
      this.series.slice(0, 24).forEach((s, idx) => {
        const col = idx % 4;
        const row = Math.floor(idx / 4);
        const lx = 20 + col * colW;
        const ly = h - legendH + 14 + row * 18;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.arc(lx + 4, ly, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = colors.ink;
        const txt = s.label.length > 34 ? s.label.slice(0, 32) + '…' : s.label;
        ctx.fillText(txt, lx + 13, ly);
      });

      this._plot = savedPlot;
      this._bounds = savedBounds;

      const a = document.createElement('a');
      a.download = filename;
      a.href = off.toDataURL('image/png');
      a.click();
    }

    /** Export standalone vector SVG */
    exportSVG(title, filename) {
      const colors = themeColors();
      const w = 960;
      const h = 480;
      this._computeBounds();
      const left = 64;
      const right = 18;
      const top = 34;
      const bottom = 30;
      const plotW = w - left - right;
      const plotH = h - top - bottom;
      const savedPlot = { ...this._plot };
      this._plot = { left, right, top, bottom, w: plotW, h: plotH };

      const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const parts = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
        `<rect width="${w}" height="${h}" fill="${colors.bg}"/>`,
        `<text x="${left}" y="20" font-family="Inter,sans-serif" font-size="13" font-weight="600" fill="${colors.ink}">${esc(title)}</text>`,
      ];

      const yTicks = niceTicks(this._bounds.y0, this._bounds.y1, 5, this.logY);
      const xTicks = niceTicks(this._bounds.x0, this._bounds.x1, 7, false);
      for (const yv of yTicks) {
        const py = this._yToPx(yv);
        if (py >= top && py <= top + plotH) {
          parts.push(`<line x1="${left}" y1="${py.toFixed(1)}" x2="${left + plotW}" y2="${py.toFixed(1)}" stroke="${colors.grid}" stroke-width="1"/>`);
          parts.push(`<text x="${left - 6}" y="${(py + 3).toFixed(1)}" text-anchor="end" font-family="monospace" font-size="10.5" fill="${colors.axis}">${esc(formatTickY(yv))}</text>`);
        }
      }
      for (const xv of xTicks) {
        const px = this._xToPx(xv);
        if (px >= left && px <= left + plotW) {
          parts.push(`<line x1="${px.toFixed(1)}" y1="${top}" x2="${px.toFixed(1)}" y2="${top + plotH}" stroke="${colors.grid}" stroke-width="1"/>`);
          parts.push(`<text x="${px.toFixed(1)}" y="${top + plotH + 16}" text-anchor="middle" font-family="monospace" font-size="10.5" fill="${colors.axis}">${esc(formatAxisX(xv, this.xAxis))}</text>`);
        }
      }

      parts.push(`<defs><clipPath id="cp"><rect x="${left}" y="${top}" width="${plotW}" height="${plotH}"/></clipPath></defs>`);
      parts.push(`<g clip-path="url(#cp)">`);

      for (const s of this.series) {
        const ys = this.smoothActive && s.smoothY ? s.smoothY : s.rawY;
        const n = ys.length;
        if (!n) continue;
        const stride = Math.max(1, Math.floor(n / 900));
        const d = [];
        let cmd = 'M';
        for (let i = 0; i < n; i += stride) {
          const y = ys[i];
          if (!Number.isFinite(y) || (this.logY && y <= 0)) {
            cmd = 'M';
            continue;
          }
          const x = (s.xSteps ? s.xSteps[i] : i + 1) * s.xScale;
          if (x < this._bounds.x0 || x > this._bounds.x1) continue;
          d.push(`${cmd}${this._xToPx(x).toFixed(1)},${this._yToPx(y).toFixed(1)}`);
          cmd = 'L';
        }
        if (d.length) {
          parts.push(`<path d="${d.join(' ')}" fill="none" stroke="${s.color}" stroke-width="1.6"/>`);
        }
      }
      parts.push('</g></svg>');
      this._plot = savedPlot;

      const blob = new Blob([parts.join('\n')], { type: 'image/svg+xml' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.download = filename;
      a.href = url;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    /** Export visible data within current X range as CSV */
    exportCSV(filename) {
      const { x0, x1 } = this._bounds;
      const rows = [`run,x_${this.xAxis},step,value,raw_value`];
      for (const s of this.series) {
        const ys = this.smoothActive && s.smoothY ? s.smoothY : s.rawY;
        const n = ys.length;
        for (let i = 0; i < n; i++) {
          const step = s.xSteps ? s.xSteps[i] : i + 1;
          const x = step * s.xScale;
          if (x < x0 || x > x1) continue;
          if (!Number.isFinite(ys[i])) continue;
          rows.push(`"${s.label.replace(/"/g, '""')}",${x},${step},${ys[i]},${s.rawY[i]}`);
        }
      }
      const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.download = filename;
      a.href = url;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  /**
   * Interactive Canvas 2D Scatter Plot for Sweep & Scaling Explorer tab.
   */
  class ScatterChart {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = opts || {};
      this.points = [];
      this.xLabel = '';
      this.yLabel = '';
      this.logX = false;
      this.logY = false;
      this.hoveredIdx = -1;
      this._plot = { left: 68, right: 24, top: 20, bottom: 42, w: 400, h: 300 };
      this._bounds = { x0: 0, x1: 1, y0: 0, y1: 1 };
      this._screenPts = [];
      this._bind();
      if ('ResizeObserver' in window) {
        this._ro = new ResizeObserver(() => this.render());
        this._ro.observe(canvas.parentElement || canvas);
      }
    }

    setData(cfg) {
      Object.assign(this, cfg);
      this.render();
    }

    _xToPx(x) {
      const { left, w } = this._plot;
      const { x0, x1 } = this._bounds;
      if (this.logX) {
        return left + ((Math.log10(x) - Math.log10(x0)) / (Math.log10(x1) - Math.log10(x0))) * w;
      }
      return left + ((x - x0) / (x1 - x0)) * w;
    }

    _yToPx(y) {
      const { top, h } = this._plot;
      const { y0, y1 } = this._bounds;
      if (this.logY) {
        return top + h - ((Math.log10(y) - Math.log10(y0)) / (Math.log10(y1) - Math.log10(y0))) * h;
      }
      return top + h - ((y - y0) / (y1 - y0)) * h;
    }

    render() {
      const parent = this.canvas.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      const cw = Math.max(200, Math.floor(rect.width));
      const ch = Math.max(200, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (this.canvas.width !== Math.floor(cw * dpr) || this.canvas.height !== Math.floor(ch * dpr)) {
        this.canvas.width = Math.floor(cw * dpr);
        this.canvas.height = Math.floor(ch * dpr);
      }

      const ctx = this.ctx;
      const colors = themeColors();
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = colors.bg;
      ctx.fillRect(0, 0, cw, ch);

      const pts = this.points.filter(
        (p) => Number.isFinite(p.x) && Number.isFinite(p.y) && (!this.logX || p.x > 0) && (!this.logY || p.y > 0)
      );
      const left = 68;
      const right = 24;
      const top = 18;
      const bottom = 44;
      const plotW = Math.max(60, cw - left - right);
      const plotH = Math.max(60, ch - top - bottom);
      this._plot = { left, right, top, bottom, w: plotW, h: plotH };

      if (!pts.length) {
        ctx.fillStyle = colors.muted;
        ctx.font = '13px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('No finite points for current axis selection', left + plotW / 2, top + plotH / 2);
        ctx.restore();
        this._screenPts = [];
        return;
      }

      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of pts) {
        if (p.x < x0) x0 = p.x;
        if (p.x > x1) x1 = p.x;
        if (p.y < y0) y0 = p.y;
        if (p.y > y1) y1 = p.y;
      }
      if (this.logX) {
        x0 = x0 * 0.85;
        x1 = x1 * 1.15;
      } else {
        const px = (x1 - x0) * 0.08 || Math.abs(x0) * 0.1 || 1;
        x0 -= px;
        x1 += px;
      }
      if (this.logY) {
        y0 = y0 * 0.92;
        y1 = y1 * 1.08;
      } else {
        const py = (y1 - y0) * 0.08 || Math.abs(y0) * 0.1 || 1;
        y0 -= py;
        y1 += py;
      }
      this._bounds = { x0, x1, y0, y1 };

      const xTicks = niceTicks(x0, x1, 7, this.logX);
      const yTicks = niceTicks(y0, y1, 6, this.logY);

      ctx.strokeStyle = colors.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const xv of xTicks) {
        const px = Math.round(this._xToPx(xv)) + 0.5;
        ctx.moveTo(px, top);
        ctx.lineTo(px, top + plotH);
      }
      for (const yv of yTicks) {
        const py = Math.round(this._yToPx(yv)) + 0.5;
        ctx.moveTo(left, py);
        ctx.lineTo(left + plotW, py);
      }
      ctx.stroke();

      ctx.fillStyle = colors.axis;
      ctx.font = `11px ${colors.mono}`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (const yv of yTicks) {
        ctx.fillText(formatTickY(yv), left - 8, this._yToPx(yv));
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const xv of xTicks) {
        ctx.fillText(formatTickY(xv), this._xToPx(xv), top + plotH + 7);
      }

      // Axis titles
      ctx.fillStyle = colors.muted;
      ctx.font = '12px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText(this.xLabel, left + plotW / 2, top + plotH + 25);
      ctx.save();
      ctx.translate(16, top + plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(this.yLabel, 0, 0);
      ctx.restore();

      // Points
      this._screenPts = pts.map((p) => ({
        px: this._xToPx(p.x),
        py: this._yToPx(p.y),
        p,
      }));

      for (let i = 0; i < this._screenPts.length; i++) {
        const sp = this._screenPts[i];
        const isHi = i === this.hoveredIdx;
        ctx.fillStyle = sp.p.color;
        ctx.globalAlpha = isHi ? 1 : 0.85;
        ctx.beginPath();
        ctx.arc(sp.px, sp.py, isHi ? 7.5 : 5.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = isHi ? colors.ink : colors.bg;
        ctx.lineWidth = isHi ? 2 : 1.2;
        ctx.stroke();
      }
      ctx.restore();
    }

    _bind() {
      this.canvas.addEventListener('pointermove', (e) => {
        const rect = this.canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        let best = -1;
        let bestD2 = 16 * 16;
        for (let i = 0; i < this._screenPts.length; i++) {
          const sp = this._screenPts[i];
          const d2 = (sp.px - mx) ** 2 + (sp.py - my) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            best = i;
          }
        }
        if (best !== this.hoveredIdx) {
          this.hoveredIdx = best;
          this.render();
        }
        if (best >= 0 && this.opts.onHover) {
          this.opts.onHover(this._screenPts[best].p, e.clientX, e.clientY);
        } else if (best < 0 && this.opts.onLeave) {
          this.opts.onLeave();
        }
      });

      this.canvas.addEventListener('pointerleave', () => {
        if (this.hoveredIdx !== -1) {
          this.hoveredIdx = -1;
          this.render();
        }
        if (this.opts.onLeave) this.opts.onLeave();
      });

      this.canvas.addEventListener('click', () => {
        if (this.hoveredIdx >= 0 && this.opts.onSelect) {
          this.opts.onSelect(this._screenPts[this.hoveredIdx].p);
        }
      });
    }
  }

  global.OpenLadderCharts = {
    computeSmoothed,
    evalSeriesAtX,
    applyDeltaToSeries,
    computeGroupSeries,
    formatVal,
    formatAxisX,
    LineChart,
    ScatterChart,
  };
})(window);
