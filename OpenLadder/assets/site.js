/* The site is buildless and works from both HTTP and a local file. */
const isZh = document.documentElement.lang === 'zh-CN';

// Update the actual link so opening it in a new tab also preserves the anchor.
const languageSwitch = document.getElementById('language-switch');
if (languageSwitch) {
  const syncAnchor = () => { languageSwitch.hash = location.hash; };
  syncAnchor();
  window.addEventListener('hashchange', syncAnchor);
}

function renderLatex(root) {
  if (typeof renderMathInElement !== 'function' || !root) return;
  renderMathInElement(root, {
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '\\[', right: '\\]', display: true },
      { left: '\\(', right: '\\)', display: false }
    ],
    throwOnError: false
  });
}

(function initMath() {
  renderLatex(document.body);
  window.addEventListener('load', () => renderLatex(document.body));
})();

document.querySelectorAll('.hero-ladder-stage').forEach(function initHeroLadder(stage) {
  const configEl = document.getElementById('hero-ladder-config');
  if (!configEl) return;

  const config = JSON.parse(configEl.textContent);
  const rungMap = new Map((config.rungs || []).map(r => [r.scale, { ...r }]));
  const featureMap = new Map((config.features || []).map(f => [f.key, { ...f }]));
  const rungs = [...stage.querySelectorAll('[data-rung-scale]')];
  const rungBars = [...stage.querySelectorAll('[data-rung-bar-scale]')];
  const clouds = [...stage.querySelectorAll('[data-feature-key]')];
  const cloudsWrap = stage.querySelector('.hl-clouds');
  const cloudPreview = stage.querySelector('.hl-cloud-preview');
  const cloudPreviewImg = stage.querySelector('.hl-cloud-preview-img');
  const axisLine = stage.querySelector('.hl-axis-line');
  const axisArrow = stage.querySelector('.hl-axis-arrow');
  const axisTitle = stage.querySelector('.hl-axis-title');
  const axisGuides = [...stage.querySelectorAll('[data-guide-scale]')];
  const axisTickLines = [...stage.querySelectorAll('[data-tickline-scale]')];
  const axisTicks = [...stage.querySelectorAll('[data-tick-scale]')];
  const axisDots = [...stage.querySelectorAll('[data-dot-scale]')];
  const scaleTabsWrap = stage.querySelector('.hl-scale-tabs');
  const featureTabsWrap = stage.querySelector('.hl-feature-tabs');
  const panelScaleTabs = [...stage.querySelectorAll('[data-panel-scale]')];
  const panelFeatureTabs = [...stage.querySelectorAll('[data-panel-feature]')];
  const detailPane = stage.querySelector('.hl-detail-pane');
  const chartImg = stage.querySelector('.hl-chart-img');
  const chartLink = stage.querySelector('.hl-chart-link');
  const closeBtn = stage.querySelector('.hl-close-btn');
  const connectorSvg = stage.querySelector('.hl-connector-svg');
  const connectorWedge = stage.querySelector('.hl-connector-wedge');
  const connectorLeft = stage.querySelector('.hl-connector-left');
  const connectorRight = stage.querySelector('.hl-connector-right');
  const connectorDot = stage.querySelector('.hl-connector-dot');

  let activeMode = 'overview'; // 'overview' | 'scale' | 'feature'
  let activeKey = null;
  let animRafId = null;
  let opener = null;
  detailPane.inert = true;
  const params = new URLSearchParams(window.location.search);
  const isEditMode = params.get('edit') === '1';

  function featureAlt(feat) {
    return isZh
      ? `${feat.label} 在各规模上的 IID 和 OOD Efficiency Gain`
      : `${feat.label} IID and OOD Efficiency Gain across 1B, 2.5B, and 5B`;
  }

  function scaleAlt(info) {
    return isZh
      ? `${info.scale} 各方法相对于 baseline 的 Efficiency Gain`
      : `${info.scale} feature Efficiency Gain relative to baseline`;
  }

  function updateGuides() {
    const stageRect = stage.getBoundingClientRect();
    if (!stageRect.width || !stageRect.height) return;
    const axisY = stageRect.height - 54;
    let minX = Infinity;
    let maxX = -Infinity;

    rungs.forEach(rungEl => {
      const scale = rungEl.dataset.rungScale;
      const guide = stage.querySelector(`[data-guide-scale="${CSS.escape(scale)}"]`);
      const tickLine = stage.querySelector(`[data-tickline-scale="${CSS.escape(scale)}"]`);
      const dot = stage.querySelector(`[data-dot-scale="${CSS.escape(scale)}"]`);
      const tick = stage.querySelector(`[data-tick-scale="${CSS.escape(scale)}"]`);
      const anchor = rungEl.querySelector('.hl-rung-anchor-bot') || rungEl;
      if (!anchor) return;
      const aRect = anchor.getBoundingClientRect();
      const x = aRect.left + aRect.width / 2 - stageRect.left;
      const yTop = aRect.top + aRect.height / 2 - stageRect.top + 4;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;

      if (guide && axisY > yTop + 4) {
        guide.setAttribute('x1', x.toFixed(1));
        guide.setAttribute('x2', x.toFixed(1));
        guide.setAttribute('y1', (axisY - 2).toFixed(1));
        guide.setAttribute('y2', yTop.toFixed(1));
      }
      if (tickLine) {
        tickLine.setAttribute('x1', x.toFixed(1));
        tickLine.setAttribute('x2', x.toFixed(1));
        tickLine.setAttribute('y1', axisY.toFixed(1));
        tickLine.setAttribute('y2', (axisY + 4.8).toFixed(1));
      }
      if (dot) {
        dot.setAttribute('cx', x.toFixed(1));
        dot.setAttribute('cy', axisY.toFixed(1));
      }
      if (tick) {
        tick.setAttribute('x', x.toFixed(1));
        tick.setAttribute('y', (axisY + 18.0).toFixed(1));
      }
    });

    if (Number.isFinite(minX) && Number.isFinite(maxX)) {
      const scaleFactor = stageRect.width / 900;
      const x1 = Math.max(18, minX - 54 * scaleFactor);
      const x2 = Math.min(stageRect.width - 26, maxX + 52 * scaleFactor);
      const arrowTip = x2 + 9;
      if (axisLine) {
        axisLine.setAttribute('x1', x1.toFixed(1));
        axisLine.setAttribute('y1', axisY.toFixed(1));
        axisLine.setAttribute('x2', x2.toFixed(1));
        axisLine.setAttribute('y2', axisY.toFixed(1));
      }
      if (axisArrow) {
        axisArrow.setAttribute(
          'points',
          `${arrowTip.toFixed(1)},${axisY.toFixed(1)} ${x2.toFixed(1)},${(axisY - 4).toFixed(1)} ${x2.toFixed(1)},${(axisY + 4).toFixed(1)}`
        );
      }
      if (axisTitle) {
        axisTitle.setAttribute('x', ((x1 + x2) / 2).toFixed(1));
        axisTitle.setAttribute('y', (axisY + 37.5).toFixed(1));
      }
    }
  }

  function updateConnectors() {
    if (activeMode !== 'scale' || !activeKey || stage.dataset.state !== 'expanded' || !connectorSvg) return;
    const rungEl = stage.querySelector(`[data-rung-scale="${CSS.escape(activeKey)}"]`);
    if (!rungEl || !detailPane) return;
    const anchor = rungEl.querySelector('.hl-rung-anchor-top') || rungEl;
    const stageRect = stage.getBoundingClientRect();
    const aRect = anchor.getBoundingClientRect();
    const paneRect = detailPane.getBoundingClientRect();

    const ox = aRect.left + aRect.width / 2 - stageRect.left;
    const oy = aRect.top + aRect.height / 2 - stageRect.top - 2;
    const ty = paneRect.bottom - stageRect.top;
    if (oy <= ty + 4) return;

    const tx1 = paneRect.left - stageRect.left + 14;
    const tx2 = paneRect.right - stageRect.left - 14;

    if (connectorLeft) {
      connectorLeft.setAttribute('x1', ox.toFixed(1));
      connectorLeft.setAttribute('y1', oy.toFixed(1));
      connectorLeft.setAttribute('x2', tx1.toFixed(1));
      connectorLeft.setAttribute('y2', ty.toFixed(1));
    }
    if (connectorRight) {
      connectorRight.setAttribute('x1', ox.toFixed(1));
      connectorRight.setAttribute('y1', oy.toFixed(1));
      connectorRight.setAttribute('x2', tx2.toFixed(1));
      connectorRight.setAttribute('y2', ty.toFixed(1));
    }
    if (connectorDot) {
      connectorDot.setAttribute('cx', ox.toFixed(1));
      connectorDot.setAttribute('cy', oy.toFixed(1));
    }
    if (connectorWedge) {
      connectorWedge.setAttribute(
        'points',
        `${ox.toFixed(1)},${oy.toFixed(1)} ${tx1.toFixed(1)},${ty.toFixed(1)} ${tx2.toFixed(1)},${ty.toFixed(1)}`
      );
    }
  }

  function trackGeometryForTransition(durationMs) {
    if (animRafId) window.cancelAnimationFrame(animRafId);
    const start = performance.now();
    function step(now) {
      updateGuides();
      updateConnectors();
      if (now - start < durationMs) {
        animRafId = window.requestAnimationFrame(step);
      } else {
        animRafId = null;
      }
    }
    animRafId = window.requestAnimationFrame(step);
  }

  function setRungHighlight(scale) {
    rungs.forEach(g => {
      const isSel = g.dataset.rungScale === scale;
      g.classList.toggle('is-active', isSel);
      if (g.classList.contains('hl-rung-enabled')) {
        g.setAttribute('aria-pressed', String(isSel && activeMode === 'scale'));
      }
    });
    rungBars.forEach(g => g.classList.toggle('is-active', g.dataset.rungBarScale === scale));
    axisGuides.forEach(el => el.classList.toggle('is-active', el.dataset.guideScale === scale));
    axisTickLines.forEach(el => el.classList.toggle('is-active', el.dataset.ticklineScale === scale));
    axisTicks.forEach(el => el.classList.toggle('is-active', el.dataset.tickScale === scale));
    axisDots.forEach(el => el.classList.toggle('is-active', el.dataset.dotScale === scale));
  }

  function hideHoverPreview() {
    if (cloudsWrap) {
      cloudsWrap.classList.remove('has-hover', 'is-dimmed');
    }
    clouds.forEach(c => c.classList.remove('is-hovered'));
    if (activeMode !== 'scale') setRungHighlight(null);
    if (cloudPreview) {
      cloudPreview.classList.remove('is-visible', 'is-scale-preview');
      cloudPreview.setAttribute('aria-hidden', 'true');
    }
  }

  function getScaleLabelTop(stageRect) {
    const pills = stage.querySelectorAll('.hl-rung-pill');
    let minTop = Infinity;
    pills.forEach(el => {
      const top = el.getBoundingClientRect().top - stageRect.top;
      if (Number.isFinite(top) && top > 0 && top < minTop) minTop = top;
    });
    return Number.isFinite(minTop) ? minTop : stageRect.height - 140;
  }

  function showCloudPreview(btn) {
    if (!cloudPreview || !cloudPreviewImg || stage.dataset.state === 'expanded') return;
    const feat = featureMap.get(btn.dataset.featureKey);
    if (!feat || !feat.chart) return;

    if (cloudsWrap) {
      cloudsWrap.classList.remove('is-dimmed');
      cloudsWrap.classList.add('has-hover');
    }
    clouds.forEach(c => c.classList.toggle('is-hovered', c === btn));
    setRungHighlight(null);

    const sameSrc = cloudPreviewImg.getAttribute('src') === feat.chart;
    if (!sameSrc) {
      cloudPreviewImg.src = feat.chart;
    }
    cloudPreviewImg.alt = featureAlt(feat);
    cloudPreview.classList.remove('is-scale-preview');

    const stageRect = stage.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const topPad = 8;
    const bottomPad = 12;
    const gap = 10;
    const padX = 30;
    const padY = 24;
    const btnTop = btnRect.top - stageRect.top;
    const btnBottom = btnRect.bottom - stageRect.top;
    const spaceBelow = stageRect.height - bottomPad - (btnBottom + gap);
    const spaceAbove = (btnTop - gap) - topPad;
    const placeAbove = spaceBelow < 150 && spaceAbove > spaceBelow;
    const availH = Math.max(120, placeAbove ? spaceAbove : spaceBelow);
    const maxImgH = Math.max(92, availH - padY);
    const aspectHW = (sameSrc && cloudPreviewImg.complete && cloudPreviewImg.naturalWidth > 0)
      ? (cloudPreviewImg.naturalHeight / cloudPreviewImg.naturalWidth)
      : (305.025312 / 855.708125);
    const maxWByHeight = Math.floor(maxImgH / aspectHW) + padX;
    const cardW = Math.max(240, Math.min(740, stageRect.width - 24, maxWByHeight));
    const estH = (cardW - padX) * aspectHW + padY;
    const cloudCenterX = btnRect.left + btnRect.width / 2 - stageRect.left;
    const left = Math.max(12, Math.min(stageRect.width - cardW - 12, cloudCenterX - cardW / 2));
    const top = placeAbove
      ? Math.max(topPad, btnTop - gap - estH)
      : btnBottom + gap;

    cloudPreview.style.width = `${cardW.toFixed(1)}px`;
    cloudPreview.style.setProperty('--hl-preview-max-img-h', `${maxImgH.toFixed(1)}px`);
    cloudPreview.style.left = `${left.toFixed(1)}px`;
    cloudPreview.style.top = `${top.toFixed(1)}px`;
    cloudPreview.classList.add('is-visible');
    cloudPreview.setAttribute('aria-hidden', 'false');
  }

  function showRungPreview(rungEl) {
    if (!cloudPreview || !cloudPreviewImg || stage.dataset.state === 'expanded') return;
    const scale = rungEl.dataset.rungScale;
    const info = rungMap.get(scale);
    if (!info || !info.enabled || !info.chart) return;

    if (cloudsWrap) {
      cloudsWrap.classList.remove('has-hover');
      cloudsWrap.classList.add('is-dimmed');
    }
    clouds.forEach(c => c.classList.remove('is-hovered'));
    setRungHighlight(scale);

    const sameSrc = cloudPreviewImg.getAttribute('src') === info.chart;
    if (!sameSrc) {
      cloudPreviewImg.src = info.chart;
    }
    cloudPreviewImg.alt = scaleAlt(info);
    cloudPreview.classList.add('is-scale-preview');

    const stageRect = stage.getBoundingClientRect();
    const rRect = rungEl.getBoundingClientRect();
    const topPad = 6;
    const bottomGap = 14;
    const padX = 30;
    const padY = 22;
    const labelTop = getScaleLabelTop(stageRect);
    const maxCardH = Math.max(120, labelTop - topPad - bottomGap);
    const maxImgH = Math.max(96, maxCardH - padY);
    const fallbackAspect = (scale === '1B' || scale === '2.5B' || scale === '5B')
      ? (362 / 640)
      : (232 / 640);
    const aspectHW = (sameSrc && cloudPreviewImg.complete && cloudPreviewImg.naturalWidth > 0)
      ? (cloudPreviewImg.naturalHeight / cloudPreviewImg.naturalWidth)
      : fallbackAspect;
    const maxWByHeight = Math.floor(maxImgH / aspectHW) + padX;
    const cardW = Math.max(240, Math.min(680, stageRect.width - 24, maxWByHeight));
    const estH = (cardW - padX) * aspectHW + padY;
    const rungCenterX = rRect.left + rRect.width / 2 - stageRect.left;
    const left = Math.max(12, Math.min(stageRect.width - cardW - 12, rungCenterX - cardW / 2));
    const maxTop = Math.max(topPad, labelTop - estH - bottomGap);
    const top = Math.max(topPad, Math.min(maxTop, rRect.top - stageRect.top - estH - 10));

    cloudPreview.style.width = `${cardW.toFixed(1)}px`;
    cloudPreview.style.setProperty('--hl-preview-max-img-h', `${maxImgH.toFixed(1)}px`);
    cloudPreview.style.left = `${left.toFixed(1)}px`;
    cloudPreview.style.top = `${top.toFixed(1)}px`;
    cloudPreview.classList.add('is-visible');
    cloudPreview.setAttribute('aria-hidden', 'false');
  }

  function syncSelection(mode, key, trigger, restoreFocus = true) {
    hideHoverPreview();
    const prevExpanded = stage.dataset.state === 'expanded';
    const expanded = Boolean(mode && mode !== 'overview' && key);
    activeMode = expanded ? mode : 'overview';
    activeKey = expanded ? key : null;

    stage.dataset.state = expanded ? 'expanded' : 'overview';
    stage.dataset.mode = activeMode;
    if (trigger) opener = trigger;
    if (expanded) {
      detailPane.inert = false;
      detailPane.setAttribute('aria-hidden', 'false');
    } else if (cloudsWrap) {
      cloudsWrap.inert = false;
      cloudsWrap.setAttribute('aria-hidden', 'false');
    }

    const activeScale = activeMode === 'scale' ? activeKey : null;
    const activeFeature = activeMode === 'feature' ? activeKey : null;

    if (scaleTabsWrap) scaleTabsWrap.classList.toggle('hidden', activeMode !== 'scale');
    if (featureTabsWrap) featureTabsWrap.classList.toggle('hidden', activeMode !== 'feature');

    rungs.forEach(g => {
      const isSel = g.dataset.rungScale === activeScale;
      g.classList.toggle('is-active', isSel);
      if (g.classList.contains('hl-rung-enabled')) {
        g.setAttribute('aria-pressed', String(isSel));
      }
    });
    rungBars.forEach(g => g.classList.toggle('is-active', g.dataset.rungBarScale === activeScale));
    axisGuides.forEach(el => el.classList.toggle('is-active', el.dataset.guideScale === activeScale));
    axisTickLines.forEach(el => el.classList.toggle('is-active', el.dataset.ticklineScale === activeScale));
    axisTicks.forEach(el => el.classList.toggle('is-active', el.dataset.tickScale === activeScale));
    axisDots.forEach(el => el.classList.toggle('is-active', el.dataset.dotScale === activeScale));
    panelScaleTabs.forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.panelScale === activeScale));
    });
    clouds.forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.featureKey === activeFeature));
    });
    panelFeatureTabs.forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.panelFeature === activeFeature));
    });

    if (activeMode === 'scale') {
      const info = rungMap.get(activeScale);
      if (info && info.chart) {
        chartImg.src = info.chart;
        chartImg.alt = scaleAlt(info);
        chartLink.href = info.chart;
      }
    } else if (activeMode === 'feature') {
      const feat = featureMap.get(activeFeature);
      if (feat && feat.chart) {
        chartImg.src = feat.chart;
        chartImg.alt = featureAlt(feat);
        chartLink.href = feat.chart;
      }
    }

    if (expanded) {
      if (trigger) {
        const selectedTab = detailPane.querySelector('[aria-pressed="true"]');
        (selectedTab || closeBtn)?.focus({ preventScroll: true });
        if (window.matchMedia('(max-width: 600px)').matches) {
          const reveal = () => {
            if (activeMode !== mode || activeKey !== key || !stage.getClientRects().length) return;
            const rect = detailPane.getBoundingClientRect();
            if (rect.top < 56 || rect.bottom > window.innerHeight) {
              detailPane.scrollIntoView({ block: 'center' });
            }
          };
          if (chartImg.complete) window.requestAnimationFrame(reveal);
          else chartImg.addEventListener('load', reveal, { once: true });
        }
      }
      if (cloudsWrap) {
        cloudsWrap.inert = true;
        cloudsWrap.setAttribute('aria-hidden', 'true');
      }
    } else {
      if (restoreFocus) opener?.focus({ preventScroll: true });
      opener = null;
      hideHoverPreview();
      detailPane.inert = true;
      detailPane.setAttribute('aria-hidden', 'true');
    }

    if (prevExpanded !== expanded) {
      trackGeometryForTransition(480);
    } else {
      updateGuides();
      updateConnectors();
    }
  }

  function toggleScale(scale, trigger) {
    const info = rungMap.get(scale);
    if (!info || !info.enabled || !info.chart) return;
    if (activeMode === 'scale' && activeKey === scale) {
      syncSelection('overview', null);
    } else {
      syncSelection('scale', scale, trigger);
    }
  }

  function openFeature(featureKey, trigger) {
    const feat = featureMap.get(featureKey);
    if (!feat || !feat.chart) return;
    syncSelection('feature', featureKey, trigger);
  }

  rungs.forEach(g => {
    const scale = g.dataset.rungScale;
    const info = rungMap.get(scale);
    if (!info || !info.enabled) return;
    g.addEventListener('pointerenter', e => {
      if (e.pointerType !== 'mouse') return;
      showRungPreview(g);
    });
    g.addEventListener('pointerleave', e => {
      if (e.pointerType !== 'mouse') return;
      hideHoverPreview();
    });
    g.addEventListener('focus', () => {
      if (g.matches(':focus-visible')) showRungPreview(g);
    });
    g.addEventListener('blur', () => hideHoverPreview());
    g.addEventListener('click', e => {
      e.stopPropagation();
      toggleScale(scale, g);
    });
    g.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleScale(scale, g);
      }
    });
  });

  clouds.forEach(btn => {
    btn.addEventListener('pointerenter', e => {
      if (e.pointerType !== 'mouse') return;
      showCloudPreview(btn);
    });
    btn.addEventListener('pointerleave', e => {
      if (e.pointerType !== 'mouse') return;
      hideHoverPreview();
    });
    btn.addEventListener('focus', () => {
      if (btn.matches(':focus-visible')) showCloudPreview(btn);
    });
    btn.addEventListener('blur', () => hideHoverPreview());
    btn.addEventListener('click', e => {
      e.stopPropagation();
      openFeature(btn.dataset.featureKey, btn);
    });
  });

  panelScaleTabs.forEach(btn => {
    btn.addEventListener('click', () => {
      const scale = btn.dataset.panelScale;
      const info = rungMap.get(scale);
      if (info && info.enabled && info.chart) syncSelection('scale', scale);
    });
  });

  panelFeatureTabs.forEach(btn => {
    btn.addEventListener('click', () => {
      openFeature(btn.dataset.panelFeature);
    });
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', () => syncSelection('overview', null));
  }
  const editBar = stage.querySelector('.hl-edit-bar');
  document.addEventListener('click', e => {
    if (stage.dataset.state !== 'expanded') return;
    if (detailPane.contains(e.target)) return;
    if (editBar && editBar.contains(e.target)) return;
    syncSelection('overview', null, null, false);
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (stage.dataset.state === 'expanded') {
      syncSelection('overview', null);
    } else if (stage.contains(document.activeElement)) {
      hideHoverPreview();
    }
  });
  // Recompute geometry when a previously hidden gallery becomes visible, too.
  const refreshLayout = () => {
    updateGuides();
    updateConnectors();
  };
  if ('ResizeObserver' in window) new ResizeObserver(refreshLayout).observe(stage);
  else window.addEventListener('resize', refreshLayout);
  stage.addEventListener('transitionend', refreshLayout);

  if (isEditMode) {
    const editBar = stage.querySelector('.hl-edit-bar');
    const uploadWrap = stage.querySelector('.hl-upload-control');
    const uploadInput = stage.querySelector('.hl-chart-upload');
    const exportBtn = stage.querySelector('.hl-export-json');

    if (editBar) editBar.classList.remove('hidden');
    if (uploadWrap) uploadWrap.classList.remove('hidden');

    if (uploadInput) {
      uploadInput.addEventListener('change', () => {
        const file = uploadInput.files && uploadInput.files[0];
        if (!file || !activeKey) return;
        const url = URL.createObjectURL(file);
        const target = activeMode === 'feature' ? featureMap.get(activeKey) : rungMap.get(activeKey);
        if (target) {
          target.chart = url;
          chartImg.src = url;
          chartLink.href = url;
        }
      });
    }

    if (exportBtn) {
      exportBtn.addEventListener('click', () => {
        const payload = JSON.stringify(config, null, 2);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(payload).then(() => {
            exportBtn.textContent = isZh ? '已复制！' : 'Copied!';
            window.setTimeout(() => { exportBtn.textContent = isZh ? '复制配置 JSON' : 'Copy config JSON'; }, 1400);
          });
        }
      });
    }
  }

  window.requestAnimationFrame(updateGuides);
  window.addEventListener('load', updateGuides);
});

(function initArchExplorer() {
  const root = document.getElementById('diagram-arch');
  const dataEl = document.getElementById('arch-explorer-data');
  const grid = document.getElementById('arch-layer-grid');
  if (!root || !dataEl || !grid) return;

  const scales = JSON.parse(dataEl.textContent);
  const byScale = new Map(scales.map(s => [s.scale, s]));
  const buttons = [...document.querySelectorAll('[data-arch-scale]')];
  const chartBars = [...root.querySelectorAll('[data-arch-bar]')];
  const replayBtn = document.getElementById('arch-replay-btn');
  const badgeEl = document.getElementById('arch-scale-badge');
  const layerCountEl = document.getElementById('arch-layer-count');
  const layersValEl = document.getElementById('arch-val-layers');
  const hiddenValEl = document.getElementById('arch-val-hidden');
  const expertFfnValEl = document.getElementById('arch-val-expert-ffn');
  const maxLayers = Math.max(...scales.map(s => s.layers));

  let prevLayers = 0;
  let playTimer = null;
  let hasAutoPlayed = false;

  function stopAutoPlay() {
    if (playTimer) {
      clearTimeout(playTimer);
      playTimer = null;
    }
  }

  function renderScale(scale, animate = false) {
    const info = byScale.get(scale);
    if (!info) return;
    buttons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.archScale === scale)));
    chartBars.forEach(g => g.classList.toggle('is-active', g.dataset.archBar === scale));
    if (badgeEl) badgeEl.textContent = info.scale;
    if (layerCountEl) layerCountEl.textContent = `${info.layers} ${isZh ? '层' : 'layers'}`;
    if (layersValEl) layersValEl.textContent = String(info.layers);
    if (hiddenValEl) hiddenValEl.textContent = String(info.hidden_size);
    if (expertFfnValEl) expertFfnValEl.textContent = String(info.expert_ffn);
    const repeatEl = document.getElementById('arch-sssl-repeat');
    if (repeatEl) repeatEl.textContent = `×${info.layers / 4}`;

    const totalBlocks = maxLayers / 4;
    const activeBlocks = info.layers / 4;
    const prevBlocks = prevLayers / 4;
    const blocks = [];
    for (let b = 0; b < totalBlocks; b++) {
      const start = b * 4;
      const end = start + 4;
      const isActive = b < activeBlocks;
      const isFirst = b === 0;
      const isZoomed = b === activeBlocks - 1;
      let pill;
      if (isActive) {
        const isNew = animate && b >= prevBlocks;
        const delay = isNew ? ` style="animation-delay:${(b - prevBlocks) * 20}ms"` : '';
        const bcls = `arch-sssl-pill${isFirst ? ' is-dense-blk' : ''}${isZoomed ? ' is-zoomed' : ''}${isNew ? ' is-new' : ''}`;
        const labelHtml = isFirst
          ? '<span class="sssl-d">S</span><span>S</span><span>S</span><span class="sssl-l">L</span>'
          : '<span>S</span><span>S</span><span>S</span><span class="sssl-l">L</span>';
        const title = isZh ? (isFirst
          ? `第 ${start + 1}–${end} 层：第 1 层 Dense FFN (S)，第 2–4 层 MoE (S, S, L)`
          : `第 ${start + 1}–${end} 层：MoE FFN，SSSL Attention（3× sliding window 512 + 1× full）`
        ) : isFirst
          ? `Layers ${start + 1}–${end}: Layer 1 Dense FFN (S), Layers 2–4 MoE (S, S, L)`
          : `Layers ${start + 1}–${end}: MoE FFN, SSSL attention (3× Sliding 512 + 1× Full)`;
        pill = `<span class="${bcls}"${delay} title="${title}">${labelHtml}</span>`;
      } else {
        pill = '<span class="arch-sssl-pill is-ghost" aria-hidden="true"><span>S</span><span>S</span><span>S</span><span>L</span></span>';
      }
      blocks.push(
        `<div class="arch-sssl-row${isActive ? '' : ' is-ghost'}">` +
        `<span class="arch-sssl-idx">L${start + 1}–${end}</span>` +
        pill +
        `</div>`
      );
    }
    grid.innerHTML = blocks.join('');
    prevLayers = info.layers;

    const rowFromTop = totalBlocks - activeBlocks;
    const y1 = rowFromTop * 22 + 2;
    const y2 = rowFromTop * 22 + 17;
    const zPoly = document.getElementById('arch-zoom-poly');
    const zTop = document.getElementById('arch-zoom-top');
    const zBot = document.getElementById('arch-zoom-bot');
    if (zPoly) zPoly.setAttribute('points', `0,${y1} 34,4 34,114 0,${y2}`);
    if (zTop) { zTop.setAttribute('y1', y1); }
    if (zBot) { zBot.setAttribute('y1', y2); }

    const hEl = document.getElementById('arch-svg-h');
    const attnEl = document.getElementById('arch-svg-attn');
    if (hEl) hEl.textContent = info.hidden_size;
    if (attnEl) attnEl.textContent = `${info.heads} Q / ${info.kv_heads} KV heads · head dim ${info.head_dim}`;
  }

  function playSequence() {
    stopAutoPlay();
    prevLayers = 0;
    let idx = 0;
    function step() {
      renderScale(scales[idx].scale, true);
      idx += 1;
      if (idx < scales.length) {
        playTimer = setTimeout(step, 900);
      } else {
        playTimer = null;
      }
    }
    step();
  }

  buttons.forEach(btn => btn.addEventListener('click', () => {
    stopAutoPlay();
    hasAutoPlayed = true;
    renderScale(btn.dataset.archScale, true);
  }));

  chartBars.forEach(bar => {
    bar.addEventListener('click', () => {
      stopAutoPlay();
      hasAutoPlayed = true;
      renderScale(bar.dataset.archBar, true);
    });
    bar.addEventListener('pointerenter', e => {
      if (e.pointerType !== 'mouse') return;
      stopAutoPlay();
      hasAutoPlayed = true;
      renderScale(bar.dataset.archBar, false);
    });
    bar.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        stopAutoPlay();
        hasAutoPlayed = true;
        renderScale(bar.dataset.archBar, true);
      }
    });
  });

  if (replayBtn) {
    replayBtn.addEventListener('click', () => {
      hasAutoPlayed = true;
      playSequence();
    });
  }

  const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReduced) {
    renderScale(scales[scales.length - 1].scale, false);
  } else if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
      if (hasAutoPlayed) return;
      if (entries.some(e => e.isIntersecting)) {
        hasAutoPlayed = true;
        observer.disconnect();
        playSequence();
      }
    }, { threshold: 0.35 });
    observer.observe(root);
  } else {
    playSequence();
  }
})();

(function initDataDiagram() {
  const root = document.getElementById('diagram-data');
  if (!root) return;
  const segs = [...root.querySelectorAll('.mix-seg')];
  const legs = [...root.querySelectorAll('.mix-leg-item')];
  const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (!prefersReduced) {
    root.classList.add('is-mix-ready');
    const trigger = () => requestAnimationFrame(() => {
      root.classList.add('is-mix-animated');
      setTimeout(() => root.classList.remove('is-mix-ready', 'is-mix-animated'), 1200);
    });
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting)) {
          observer.disconnect();
          trigger();
        }
      }, { threshold: 0.25 });
      observer.observe(root);
    } else {
      trigger();
    }
  }

  function highlightDomain(domain) {
    segs.forEach(el => {
      const match = !domain || el.dataset.domain === domain;
      el.classList.toggle('is-dim', !match);
      el.classList.toggle('is-hi', Boolean(domain && match));
    });
    legs.forEach(el => {
      const match = !domain || el.dataset.domain === domain;
      el.classList.toggle('is-dim', !match);
      el.classList.toggle('is-hi', Boolean(domain && match));
    });
  }

  [...segs, ...legs].forEach(el => {
    el.addEventListener('mouseenter', () => highlightDomain(el.dataset.domain));
    el.addEventListener('mouseleave', () => highlightDomain(null));
  });
})();

(function initScalingPipeline() {
  const root = document.getElementById('diagram-scaling');
  if (!root) return;
  const items = [...root.querySelectorAll('[data-pipe-idx]')];
  const stepBtns = [...root.querySelectorAll('[data-pipe-step]')];
  const panels = [...root.querySelectorAll('[data-pipe-panel]')];
  const stage = document.getElementById('pipe-stage');
  const statusEl = document.getElementById('pipe-step-status');
  const replayBtn = document.getElementById('pipe-replay-btn');
  const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let timers = [];
  let hasPlayed = false;

  const stepLabels = isZh ? {
    '1': '阶段 1 · 规模内拟合二次曲面',
    '2': '阶段 2 · 跨规模拟合 power law',
    '3': '阶段 3 · Batch size 取整'
  } : {
    '1': 'Stage 1 - Quadratic Surfaces',
    '2': 'Stage 2 - Power-Law Fits',
    '3': 'Stage 3 - Rounded Baselines'
  };

  function clearTimers() {
    timers.forEach(t => clearTimeout(t));
    timers = [];
  }

  function activateStep(stepStr) {
    stepBtns.forEach(btn => {
      const on = btn.dataset.pipeStep === stepStr;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', String(on));
    });
    panels.forEach(panel => {
      const on = panel.dataset.pipePanel === stepStr;
      panel.hidden = !on;
      panel.classList.toggle('is-active', on);
    });
    if (stage) stage.dataset.activeStep = stepStr;
    if (statusEl) statusEl.textContent = stepLabels[stepStr] || `Stage ${stepStr} of 3`;
  }

  function revealAllSteps() {
    root.classList.remove('is-pipe-ready');
    items.forEach(el => el.classList.add('is-shown'));
  }

  function playSteps() {
    clearTimers();
    root.classList.add('is-pipe-ready');
    items.forEach(el => el.classList.remove('is-shown'));
    void root.offsetWidth;

    // Phase 1: Step 1 card + Figure 1 quadratic surfaces
    timers.push(setTimeout(() => {
      if (items[0]) items[0].classList.add('is-shown');
      activateStep('1');
    }, 80));

    // Phase 2: Arrow 1->2 + Step 2 card + Figure 2 power laws
    timers.push(setTimeout(() => {
      if (items[1]) items[1].classList.add('is-shown');
    }, 2150));
    timers.push(setTimeout(() => {
      if (items[2]) items[2].classList.add('is-shown');
      activateStep('2');
    }, 2350));

    // Phase 3: Arrow 2->3 + Step 3 card + final rounded 6-scale baselines
    timers.push(setTimeout(() => {
      if (items[3]) items[3].classList.add('is-shown');
    }, 4550));
    timers.push(setTimeout(() => {
      if (items[4]) items[4].classList.add('is-shown');
      activateStep('3');
    }, 4750));
  }

  stepBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      hasPlayed = true;
      clearTimers();
      revealAllSteps();
      activateStep(btn.dataset.pipeStep);
    });
  });

  if (replayBtn) {
    replayBtn.addEventListener('click', () => {
      hasPlayed = true;
      playSteps();
    });
  }

  // Deep-link support for #figure-2 (Step 1) and #figure-3 (Step 2)
  function syncFromHash() {
    if (window.location.hash === '#figure-2') {
      hasPlayed = true;
      clearTimers();
      revealAllSteps();
      activateStep('1');
    } else if (window.location.hash === '#figure-3') {
      hasPlayed = true;
      clearTimers();
      revealAllSteps();
      activateStep('2');
    }
  }
  window.addEventListener('hashchange', syncFromHash);
  if (window.location.hash === '#figure-2' || window.location.hash === '#figure-3') {
    syncFromHash();
    return;
  }

  if (!prefersReduced) {
    root.classList.add('is-pipe-ready');
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(entries => {
        if (hasPlayed) return;
        if (entries.some(e => e.isIntersecting)) {
          hasPlayed = true;
          observer.disconnect();
          playSteps();
        }
      }, { threshold: 0.2 });
      observer.observe(root);
    } else {
      hasPlayed = true;
      playSteps();
    }
  } else {
    revealAllSteps();
    activateStep('1');
  }
})();

(function initEgDiagram() {
  const root = document.getElementById('diagram-eg');
  const svg = document.getElementById('eg-geo-svg');
  if (!root || !svg) return;

  const btns = [...root.querySelectorAll('[data-eg-btn]')];
  const statusEl = document.getElementById('eg-step-status');
  const replayBtn = document.getElementById('eg-replay-btn');
  const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let timers = [];
  let userPaused = false;
  let inView = false;

  const labels = isZh ? {
    '1': '第 1/4 步 · 拟合 baseline power law',
    '2': '第 2/4 步 · 标出新方法实验点',
    '3': '第 3/4 步 · 等 loss 投影',
    '4': '第 4/4 步 · 计算 Efficiency Gain (EG)'
  } : {
    '1': 'Step 1 of 4 · Baseline Power-Law Fit',
    '2': 'Step 2 of 4 · Plot Feature Run',
    '3': 'Step 3 of 4 · Equal-Loss Projection',
    '4': 'Step 4 of 4 · Efficiency Gain (EG)'
  };

  function clearTimers() {
    timers.forEach(t => clearTimeout(t));
    timers = [];
  }

  function setStep(stepStr) {
    svg.dataset.egStep = stepStr;
    btns.forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.egBtn === stepStr)));
    if (statusEl) statusEl.textContent = labels[stepStr] || `Step ${stepStr} of 4`;
  }

  function playCycle() {
    clearTimers();
    svg.dataset.egStep = '0';
    void svg.getBoundingClientRect();
    const schedule = [
      ['1', 120],
      ['2', 1200],
      ['3', 2250],
      ['4', 3300]
    ];
    if (statusEl) statusEl.textContent = labels['1'];
    btns.forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.egBtn === '1')));
    schedule.forEach(([s, ms]) => {
      timers.push(setTimeout(() => setStep(s), ms));
    });
    // Hold completed diagram cleanly, then loop while visible and not paused
    timers.push(setTimeout(() => {
      if (!userPaused && inView && !document.hidden) {
        playCycle();
      }
    }, 6100));
  }

  btns.forEach(btn => {
    btn.addEventListener('click', () => {
      userPaused = true;
      clearTimers();
      setStep(btn.dataset.egBtn);
    });
  });

  if (replayBtn) {
    replayBtn.addEventListener('click', () => {
      userPaused = false;
      inView = true;
      playCycle();
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimers();
    } else if (!userPaused && inView && !prefersReduced) {
      playCycle();
    }
  });

  if (!prefersReduced) {
    svg.dataset.egStep = '0';
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(entries => {
        const visible = entries.some(e => e.isIntersecting);
        inView = visible;
        if (visible && !userPaused && !document.hidden) {
          if (!timers.length) playCycle();
        } else if (!visible) {
          clearTimers();
        }
      }, { threshold: 0.2 });
      observer.observe(root);
    } else {
      inView = true;
      playCycle();
    }
  } else {
    setStep('4');
  }
})();

(function initFeatureExplorer() {
  const dataEl = document.getElementById('feature-explorer-data');
  if (!dataEl) return;

  const features = JSON.parse(dataEl.textContent);
  const tabs = [...document.querySelectorAll('[data-fe-key]')];

  function renderFeature(key) {
    const info = features[key];
    if (!info) return;
    tabs.forEach(t => t.setAttribute('aria-pressed', String(t.dataset.feKey === key)));

    const schematicEl = document.getElementById('fe-schematic');
    schematicEl.innerHTML = info.svg;
    renderLatex(schematicEl);
    document.getElementById('fe-title').textContent = info.name;
    const summaryEl = document.getElementById('fe-summary');
    summaryEl.textContent = info.summary;
    renderLatex(summaryEl);
    const setupEl = document.getElementById('fe-setup');
    setupEl.replaceChildren(setupEl.querySelector('strong'), `${isZh ? '' : ' '}${info.setup}`);
    renderLatex(setupEl);

    const image = document.getElementById('feature-image');
    image.src = `assets/eg_${key}.svg?v=7`;
    image.alt = isZh ? `${info.name} 在各规模上的 IID 和 OOD EG。` : `${info.name} IID and OOD EG across evaluated scales.`;
    const captionEl = document.getElementById('feature-caption');
    if (captionEl) {
      const caption = isZh
        ? '各评测规模上的 IID 与 OOD EG。虚线表示 baseline 计算效率（1.00×）'
        : 'IID and OOD EG across evaluated scales. The dashed line denotes baseline efficiency (1.00×)';
      const tail = isZh
        ? (info.has_extrapolated ? '，空心标记表示外推值。' : '。')
        : (info.has_extrapolated ? ', and hollow markers denote extrapolated values.' : '.');
      captionEl.replaceChildren(captionEl.querySelector('.fig-label'), ` ${caption}${tail}`);
    }
    const fullLink = document.getElementById('feature-full');
    if (fullLink) fullLink.href = `assets/eg_${key}.svg`;
  }

  tabs.forEach(tab => tab.addEventListener('click', () => renderFeature(tab.dataset.feKey)));
})();

(function initRepetitionDiagram() {
  const root = document.getElementById('figure-6');
  const dataEl = document.getElementById('rep-diagram-data');
  if (!root || !dataEl) return;

  const cfg = JSON.parse(dataEl.textContent);
  const span = cfg.max - cfg.min;
  const zero = cfg.zero;
  const order = cfg.order;
  const rowsEl = root.querySelector('.rep-rows');
  const stepBtns = [...root.querySelectorAll('[data-rep-btn]')];
  const rowBtns = [...root.querySelectorAll('[data-rep-row]')];
  const chartRows = [...root.querySelectorAll('.rep-chart-row')];
  const statusEl = document.getElementById('rep-status-pill');
  const noteEl = document.getElementById('rep-takeaway');
  const replayBtn = document.getElementById('rep-replay');
  const fitKeys = ['g1', 'c4', 'c8', 'en', 'math', 'zh', 'sci'];

  let currentIdx = 0;
  let timer = null;
  let userPaused = false;
  let inView = false;

  function fmt(v) {
    return `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(4)}`;
  }

  function fitBarLabels() {
    if (!rowsEl) return;
    fitKeys.forEach(k => rowsEl.removeAttribute(`data-fit-${k}`));
    rowsEl.classList.remove('is-short-hdr', 'has-abbreviated');

    const tiers = {};
    fitKeys.forEach(key => {
      const sample = rowsEl.querySelector(`[data-rep-key="${key}"]`);
      if (!sample || sample.clientWidth <= 0) return;
      const spans = [...sample.querySelectorAll('.rep-t')].sort(
        (a, b) => Number(a.dataset.tier) - Number(b.dataset.tier)
      );
      if (!spans.length) return;
      let activeIdx = spans.findIndex(sp => window.getComputedStyle(sp).display !== 'none');
      if (activeIdx < 0) activeIdx = 0;

      const maxW = sample.clientWidth - 4;
      while (activeIdx < spans.length - 1 && spans[activeIdx].getBoundingClientRect().width > maxW) {
        activeIdx += 1;
        rowsEl.setAttribute(`data-fit-${key}`, String(spans[activeIdx].dataset.tier));
      }
      tiers[key] = Number(spans[activeIdx].dataset.tier);
    });

    const hdrOther = rowsEl.querySelector('.rep-hdr-other');
    const hdrFull = rowsEl.querySelector('.rep-hdr-full');
    if (hdrOther && hdrFull && hdrOther.clientWidth > 0 && window.getComputedStyle(hdrFull).display !== 'none') {
      if (hdrFull.getBoundingClientRect().width > hdrOther.clientWidth - 4) {
        rowsEl.classList.add('is-short-hdr');
      }
    }

    const abbreviated = (tiers.en >= 2) || (tiers.math >= 1) || (tiers.zh >= 2) || (tiers.sci >= 1);
    rowsEl.classList.toggle('has-abbreviated', abbreviated);
  }

  function fitChartLabels() {
    chartRows.forEach(row => {
      const track = row.querySelector('.rep-chart-track');
      const lbl = row.querySelector('[data-rep-lbl]');
      if (!track || !lbl || !row.dataset.barLeft) return;
      const trackW = track.clientWidth;
      if (trackW <= 0) return;

      const left = parseFloat(row.dataset.barLeft);
      const w = parseFloat(row.dataset.barWidth);
      const isPos = row.dataset.barPos === '1';
      const lblW = lbl.offsetWidth;
      const gap = trackW < 240 ? 3 : (trackW < 280 ? 4 : 6);

      if (!isPos) {
        const barLeftPx = (left / 100) * trackW;
        const barWidthPx = (w / 100) * trackW;
        const inside = (barLeftPx - lblW - gap < 4) && (barWidthPx >= lblW + 10);
        lbl.classList.toggle('is-inside', inside);
        lbl.style.left = `${left.toFixed(3)}%`;
      } else {
        lbl.classList.remove('is-inside');
        const barRightPct = left + w;
        const barRightPx = (barRightPct / 100) * trackW;
        if (barRightPx + gap + lblW > trackW - 2) {
          const clampedPx = Math.max(4, trackW - lblW - gap - 2);
          lbl.style.left = `${((clampedPx / trackW) * 100).toFixed(3)}%`;
        } else {
          lbl.style.left = `${barRightPct.toFixed(3)}%`;
        }
      }
    });
  }

  function syncResponsive() {
    fitBarLabels();
    fitChartLabels();
  }

  function applySetting(setting) {
    const idx = order.indexOf(setting);
    if (idx === -1) return;
    currentIdx = idx;
    root.dataset.repState = setting;

    stepBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.repBtn === setting)));
    rowBtns.forEach(r => {
      const active = r.dataset.repRow === setting;
      r.classList.toggle('is-active', active);
      r.setAttribute('aria-pressed', String(active));
    });

    const meta = cfg.meta[setting];
    if (statusEl) {
      statusEl.textContent = meta.step;
      statusEl.className = `rep-status-pill is-${meta.tone}`;
    }
    if (noteEl) {
      noteEl.textContent = meta.note;
      noteEl.className = `rep-takeaway is-${meta.tone}`;
    }

    const bucket = cfg.data[setting];
    chartRows.forEach(row => {
      const suite = row.dataset.repSuite;
      const sc = row.dataset.repScale;
      const entry = bucket[sc];
      const v = entry[suite];
      const bar = row.querySelector('[data-rep-bar]');
      const lbl = row.querySelector('[data-rep-lbl]');
      const isPos = v >= 0;
      const w = (Math.abs(v) / span) * 100;
      const left = isPos ? zero : zero - w;
      const lblLeft = isPos ? zero + w : left;

      row.dataset.barLeft = String(left);
      row.dataset.barWidth = String(w);
      row.dataset.barPos = isPos ? '1' : '0';

      bar.style.left = `${left.toFixed(3)}%`;
      bar.style.width = `${w.toFixed(3)}%`;
      bar.classList.toggle('is-pos', isPos);
      bar.classList.toggle('is-neg', !isPos);

      lbl.style.left = `${lblLeft.toFixed(3)}%`;
      lbl.textContent = fmt(v);
      lbl.classList.toggle('is-pos', isPos);
      lbl.classList.toggle('is-neg', !isPos);

      const baseKey = suite === 'iid' ? 'base_iid' : 'base_ood';
      const featKey = suite === 'iid' ? 'feat_iid' : 'feat_ood';
      row.title = isZh
        ? `${sc} ${suite.toUpperCase()}（${stepBtns[idx].textContent}）：Baseline ${entry[baseKey].toFixed(4)}，Engram ${entry[featKey].toFixed(4)}（收益 ${fmt(v)}）`
        : `${sc} ${suite.toUpperCase()} (${setting}): Baseline ${entry[baseKey].toFixed(4)} vs. Engram ${entry[featKey].toFixed(4)} (${fmt(v)})`;
    });

    fitChartLabels();
  }

  function stopLoop() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleNext() {
    stopLoop();
    if (userPaused || !inView || document.hidden) return;
    const delay = currentIdx === order.length - 1 ? 3200 : 2300;
    timer = setTimeout(() => {
      applySetting(order[(currentIdx + 1) % order.length]);
      scheduleNext();
    }, delay);
  }

  function selectManual(setting) {
    userPaused = true;
    stopLoop();
    applySetting(setting);
  }

  stepBtns.forEach(btn => btn.addEventListener('click', () => selectManual(btn.dataset.repBtn)));
  rowBtns.forEach(row => {
    row.addEventListener('click', () => selectManual(row.dataset.repRow));
    row.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectManual(row.dataset.repRow);
      }
    });
  });

  if (replayBtn) {
    replayBtn.addEventListener('click', () => {
      userPaused = false;
      inView = true;
      applySetting(order[0]);
      scheduleNext();
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopLoop();
    else if (!userPaused && inView) scheduleNext();
  });

  applySetting(order[0]);
  syncResponsive();

  if ('ResizeObserver' in window) {
    let layoutRaf = null;
    new ResizeObserver(() => {
      if (!layoutRaf) {
        layoutRaf = window.requestAnimationFrame(() => {
          layoutRaf = null;
          syncResponsive();
        });
      }
    }).observe(root);
  }
  window.addEventListener('resize', syncResponsive);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(syncResponsive);
  }

  const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReduced) {
    userPaused = true;
  } else if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
      inView = entries.some(e => e.isIntersecting);
      if (inView && !userPaused) scheduleNext();
      else stopLoop();
    }, { threshold: 0.35 });
    observer.observe(root);
  } else {
    inView = true;
    scheduleNext();
  }
})();
const tocLinks = [...document.querySelectorAll('.toc a')];
if (tocLinks.length) {
  const targets = tocLinks
    .map(a => ({ link: a, el: document.getElementById(a.hash.slice(1)) }))
    .filter(item => item.el);
  let ticking = false;
  function updateToc() {
    ticking = false;
    let current = targets[0];
    for (const item of targets) {
      if (item.el.getBoundingClientRect().top <= 130) current = item;
    }
    tocLinks.forEach(a => a.classList.toggle('active', current && a === current.link));
  }
  window.addEventListener('scroll', () => {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(updateToc);
    }
  }, { passive: true });
  updateToc();
}
const search = document.getElementById('run-search');
if (search) {
  const runsSection = document.getElementById('runs');
  const scale = document.getElementById('run-scale');
  const feature = document.getElementById('run-feature');
  const track = document.getElementById('run-track');
  const pageSizeSelect = document.getElementById('run-page-size');
  const runCountEl = document.getElementById('run-count');
  const noResultsEl = document.getElementById('no-results');
  const runListEl = document.getElementById('run-list');
  const topPagerEl = document.getElementById('run-pager-top');
  const bottomPagerEl = document.getElementById('run-pager-bottom');
  const records = [...document.querySelectorAll('details.run')];

  let matched = records;
  let currentPage = 1;

  function getPageSize() {
    if (!pageSizeSelect || pageSizeSelect.value === 'all') return Infinity;
    const n = Number(pageSizeSelect.value);
    return Number.isFinite(n) && n > 0 ? n : 10;
  }

  function buildPageTokens(page, totalPages) {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    const pages = new Set([1, totalPages, page - 1, page, page + 1]);
    if (page <= 3) { pages.add(2); pages.add(3); pages.add(4); }
    if (page >= totalPages - 2) {
      pages.add(totalPages - 3);
      pages.add(totalPages - 2);
      pages.add(totalPages - 1);
    }
    const sorted = [...pages].filter(p => p >= 1 && p <= totalPages).sort((a, b) => a - b);
    const tokens = [];
    for (let i = 0; i < sorted.length; i++) {
      if (i > 0 && sorted[i] - sorted[i - 1] > 1) tokens.push('…');
      tokens.push(sorted[i]);
    }
    return tokens;
  }

  function makePageBtn(label, targetPage, { active = false, disabled = false, scrollTop = false, ariaLabel = null } = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'page-btn' + (active ? ' is-active' : '');
    btn.textContent = label;
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    if (active) btn.setAttribute('aria-current', 'page');
    btn.disabled = disabled;
    if (!disabled && !active) {
      btn.addEventListener('click', () => {
        currentPage = targetPage;
        renderPage();
        if (scrollTop && runsSection && runsSection.getBoundingClientRect().top < 72) {
          runsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }
    return btn;
  }

  function renderPagers(totalPages) {
    const showPagers = matched.length > 0 && totalPages > 1;
    if (topPagerEl) {
      topPagerEl.innerHTML = '';
      topPagerEl.hidden = !showPagers;
      if (showPagers) {
        topPagerEl.appendChild(makePageBtn('‹', currentPage - 1, { disabled: currentPage <= 1, ariaLabel: 'Previous page' }));
        const info = document.createElement('span');
        info.className = 'page-info';
        info.textContent = `${currentPage} / ${totalPages}`;
        topPagerEl.appendChild(info);
        topPagerEl.appendChild(makePageBtn('›', currentPage + 1, { disabled: currentPage >= totalPages, ariaLabel: 'Next page' }));
      }
    }
    if (bottomPagerEl) {
      bottomPagerEl.innerHTML = '';
      bottomPagerEl.hidden = !showPagers;
      if (showPagers) {
        bottomPagerEl.appendChild(makePageBtn('← Prev', currentPage - 1, { disabled: currentPage <= 1, scrollTop: true, ariaLabel: 'Previous page' }));
        for (const tok of buildPageTokens(currentPage, totalPages)) {
          if (tok === '…') {
            const ell = document.createElement('span');
            ell.className = 'page-ellipsis';
            ell.textContent = '…';
            ell.setAttribute('aria-hidden', 'true');
            bottomPagerEl.appendChild(ell);
          } else {
            bottomPagerEl.appendChild(makePageBtn(String(tok), tok, { active: tok === currentPage, scrollTop: true, ariaLabel: `Page ${tok}` }));
          }
        }
        bottomPagerEl.appendChild(makePageBtn('Next →', currentPage + 1, { disabled: currentPage >= totalPages, scrollTop: true, ariaLabel: 'Next page' }));
      }
    }
  }

  function renderPage() {
    const pageSize = getPageSize();
    const total = matched.length;
    const totalPages = total === 0 ? 1 : (pageSize === Infinity ? 1 : Math.ceil(total / pageSize));
    if (currentPage > totalPages) currentPage = totalPages;
    if (currentPage < 1) currentPage = 1;

    const start = pageSize === Infinity ? 0 : (currentPage - 1) * pageSize;
    const end = pageSize === Infinity ? total : Math.min(total, start + pageSize);
    const visibleSet = new Set(matched.slice(start, end));

    records.forEach(record => {
      record.classList.toggle('hidden', !visibleSet.has(record));
    });

    const filtered = total !== records.length;
    if (total === 0) {
      runCountEl.textContent = `0 of ${records.length} completed runs`;
    } else if (filtered) {
      runCountEl.textContent = `Showing ${start + 1}–${end} of ${total} matching runs (${records.length} total)`;
    } else {
      runCountEl.textContent = `Showing ${start + 1}–${end} of ${records.length} completed runs`;
    }
    noResultsEl.hidden = total > 0;
    if (runListEl) runListEl.hidden = total === 0;
    renderPagers(totalPages);
  }

  function filterRuns({ resetPage = true } = {}) {
    const term = search.value.toLowerCase().trim();
    matched = records.filter(record => {
      const tracks = (record.dataset.track || '').split(' ');
      return (!scale.value || record.dataset.scale === scale.value) &&
        (!feature.value || record.dataset.feature === feature.value) &&
        (!track.value || tracks.includes(track.value)) &&
        (!term || record.dataset.search.toLowerCase().includes(term));
    });
    if (resetPage) currentPage = 1;
    renderPage();
  }

  function focusHashRun() {
    const id = window.location.hash ? window.location.hash.slice(1) : '';
    if (!id) return;
    const target = records.find(r => r.id === id);
    if (!target) return;
    if (!matched.includes(target)) {
      [search, scale, feature, track].forEach(control => { control.value = ''; });
      matched = records;
    }
    const idx = matched.indexOf(target);
    const pageSize = getPageSize();
    currentPage = pageSize === Infinity ? 1 : Math.floor(idx / pageSize) + 1;
    renderPage();
    target.open = true;
    window.requestAnimationFrame(() => {
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
    });
  }

  [search, scale, feature, track].forEach(control => control.addEventListener('input', () => filterRuns()));
  if (pageSizeSelect) {
    pageSizeSelect.addEventListener('change', () => {
      currentPage = 1;
      renderPage();
    });
  }
  document.getElementById('reset-filters').addEventListener('click', () => {
    [search, scale, feature, track].forEach(control => { control.value = ''; });
    filterRuns();
  });
  document.getElementById('expand-runs').addEventListener('click', () => {
    const visible = records.filter(r => !r.classList.contains('hidden'));
    const expand = visible.some(r => !r.open);
    visible.forEach(r => { r.open = expand; });
  });
  window.addEventListener('hashchange', focusHashRun);
  filterRuns();
  focusHashRun();
}

(function initGpuHourEstimator() {
  const dataEl = document.getElementById('gpu-hour-data');
  const scaleSelect = document.getElementById('gpu-hour-scale');
  const gpuSelect = document.getElementById('gpu-hour-gpu');
  const flopsEl = document.getElementById('gpu-hour-flops');
  const mfuEl = document.getElementById('gpu-hour-mfu');
  const resultEl = document.getElementById('gpu-hour-result');
  if (!dataEl || !scaleSelect || !gpuSelect || !flopsEl || !mfuEl || !resultEl) return;

  const data = JSON.parse(dataEl.textContent);
  const scaleMap = new Map(data.scales.map(s => [s.id, s]));
  const gpuMap = new Map(data.gpus.map(g => [g.id, g]));

  function formatGpuHours(hours, decimals) {
    if (hours == null || Number.isNaN(hours)) return '—';
    if (decimals == null && hours >= 1000) {
      return Math.round(hours).toLocaleString('en-US');
    }
    const digits = decimals ?? 1;
    return hours.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function update() {
    const scale = scaleMap.get(scaleSelect.value);
    const gpu = gpuMap.get(gpuSelect.value);
    if (!scale || !gpu) return;

    const gpuHours = gpu.gpu_hours ? gpu.gpu_hours[scale.id] : null;
    flopsEl.textContent = scale.flops.toExponential(3);
    mfuEl.textContent = `${gpu.mfu_percent[scale.id].toFixed(2)}%`;
    mfuEl.title = scale.id === 'all' ? 'GPU-hour-weighted average' : '';
    resultEl.textContent = formatGpuHours(gpuHours, gpu.hour_decimals);
  }

  scaleSelect.addEventListener('change', update);
  gpuSelect.addEventListener('change', update);
  update();
})();

(function initPillarPopovers() {
  const root = document.getElementById('openladder-overview');
  if (!root) return;
  const cards = [...root.querySelectorAll('.pillar-card')].filter(c => c.querySelector('.pillar-popover'));

  const setOpen = (card, open) => {
    card.classList.toggle('is-open', open);
    card.setAttribute('aria-expanded', open ? 'true' : 'false');
  };

  cards.forEach(card => {
    card.setAttribute('role', 'button');
    card.setAttribute('aria-expanded', 'false');
    card.addEventListener('click', e => {
      if (e.target.closest('.pillar-popover')) return;
      setOpen(card, !card.classList.contains('is-open'));
    });
    card.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        if (e.target.closest('.pillar-popover')) return;
        e.preventDefault();
        setOpen(card, !card.classList.contains('is-open'));
      }
    });
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      cards.forEach(card => setOpen(card, false));
    }
  });
})();

(function initBaselineCurves() {
  const root = document.getElementById('diagram-baseline');
  const dataEl = document.getElementById('baseline-curves-data');
  if (!root || !dataEl) return;

  let data;
  try {
    data = JSON.parse(dataEl.textContent);
  } catch {
    return;
  }

  const pts = [...root.querySelectorAll('.bl-pt')];
  const tips = {
    iid: document.getElementById('bl-tip-iid'),
    ood: document.getElementById('bl-tip-ood'),
  };
  let pinnedScale = null;

  function placeTip(suite, scale) {
    const tip = tips[suite];
    const pt = data[suite] && data[suite][scale];
    if (!tip || !pt) return;

    const tipW = 156;
    const tipH = 50;
    const xMin = 62;
    const xMax = 436 - tipW;
    const yMin = 18;
    const yMax = 224 - tipH;

    // Place tooltip in the open upper-right area above the downward-sloping curve
    // so it never obscures neighbouring baseline points or scale labels.
    let tx = pt.x + 16;
    let ty = pt.y - tipH - 16;
    if (pt.x < 120) {
      tx = pt.x + 28;
      ty = yMin;
    } else if (pt.x > 290) {
      tx = xMax;
      ty = Math.min(pt.y - tipH - 28, 86);
    }
    tx = Math.max(xMin, Math.min(xMax, tx));
    ty = Math.max(yMin, Math.min(yMax, ty));

    tip.setAttribute('transform', `translate(${tx.toFixed(1)}, ${ty.toFixed(1)})`);
    tip.querySelector('.bl-tip-scale').textContent = scale;
    tip.querySelector('.bl-tip-loss').textContent = `Loss: ${pt.loss}`;
    tip.querySelector('.bl-tip-meta').textContent = `FLOPs: ${pt.flops} · ${isZh ? '拟合' : 'Fit'}: ${pt.fit}`;
    tip.setAttribute('visibility', 'visible');
  }

  function showScale(scale) {
    pts.forEach(g => g.classList.toggle('is-active', g.dataset.blScale === scale));
    placeTip('iid', scale);
    placeTip('ood', scale);
  }

  function clearScale() {
    if (pinnedScale) {
      showScale(pinnedScale);
      return;
    }
    pts.forEach(g => g.classList.remove('is-active'));
    Object.values(tips).forEach(t => { if (t) t.setAttribute('visibility', 'hidden'); });
  }

  pts.forEach(g => {
    const scale = g.dataset.blScale;
    g.addEventListener('pointerenter', () => showScale(scale));
    g.addEventListener('focus', () => showScale(scale));
    g.addEventListener('pointerleave', () => clearScale());
    g.addEventListener('blur', () => clearScale());
    g.addEventListener('click', e => {
      e.stopPropagation();
      pinnedScale = pinnedScale === scale ? null : scale;
      clearScale();
    });
    g.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        pinnedScale = pinnedScale === scale ? null : scale;
        clearScale();
      }
    });
  });

  root.addEventListener('click', () => {
    if (!pinnedScale) return;
    pinnedScale = null;
    clearScale();
  });
})();
