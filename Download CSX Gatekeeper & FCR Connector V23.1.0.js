// ==UserScript==
// @name         WMS - CSX Stealth Gatekeeper & FCR Connector (V23.1)
// @namespace    http://tampermonkey.net/
// @version      23.1.0
// @description  CSX duplicate blocking, WMS scan validation, QIFCR dimension/weight classification, cage separation, Decant activation, and Problem/Reset blocking.
// @match        https://taskui-web.eu.aftx.amazonoperations.app/*
// @match        https://data.pendo.aft.amazon.dev/data/rec/*
// @connect      qifcr.eu.aftx.amazonoperations.app
// @updateURL    https://github.com/RBCeva/TM/raw/refs/heads/main/CSX.user.js
// @downloadURL  https://github.com/RBCeva/TM/raw/refs/heads/main/CSX.user.js
// @grant        GM_xmlhttpRequest
// @run-at       document-end
// ==/UserScript==

(() => {
  'use strict';

  const CONFIG = Object.freeze({
    CSX_PREFIX: /^csX/i,
    WS_PREFIX: /^ws/i,
    TSCAGE_PREFIX: /^tsCAGE/i,
    STORAGE_KEY_CSX: 'wms_scanned_csx_permanent_v15',
    STORAGE_KEY_CAGES: 'wms_cage_states_v1',
    SCAN_TIMEOUT: 60,
    LOCATION_TEXT: 'location qr code',
    DEST_CONTAINER_TEXT: 'scan destination container to move items',
    DECANT_TEXT: 'decant',
    CLEAR_PASSWORD: 'DDD',
    QIFCR_BASE: 'https://qifcr.eu.aftx.amazonoperations.app',
    ENDPOINTS: ['product', 'inventory', 'physical-inventory', 'container'],
    MAX_DIMENSION_CM: 120,
    MAX_WEIGHT_KG: 23,
    QIFCR_TIMEOUT: 10000,
    PROBLEM_LABEL: /^problem\s*\[\s*p\s*\]$/i,
    RESET_LABEL: /^(?:\[\s*r\s*\]\s*reset|reset(?:\s*\[\s*r\s*\])?)$/i
  });

  const normalizeText = value => String(value || '').replace(/\s+/g, ' ').trim();
  const elementText = element => normalizeText(element?.innerText || element?.textContent);

  class FCRConnector {
    constructor(warehouseId = 'XFR9') {
      this.warehouseId = warehouseId;
      this.cache = new Map();
    }

    qifcrPost(path, query) {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'POST',
          url: `${CONFIG.QIFCR_BASE}/${this.warehouseId}/results/${path}`,
          data: `s=${encodeURIComponent(query)}`,
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'text/html, */*'
          },
          timeout: CONFIG.QIFCR_TIMEOUT,
          onload: response => {
            if (response.status === 200 && response.responseText) resolve(response.responseText);
            else reject(new Error(`HTTP ${response.status}`));
          },
          onerror: () => reject(new Error('Network error connecting to QIFCR')),
          ontimeout: () => reject(new Error('QIFCR request timed out'))
        });
      });
    }

    async fetchRawData(query) {
      if (this.cache.has(query)) return this.cache.get(query);
      for (const endpoint of CONFIG.ENDPOINTS) {
        try {
          const html = await this.qifcrPost(endpoint, query);
          if (html && /a-keyvalue/i.test(html)) {
            this.cache.set(query, html);
            return html;
          }
        } catch (error) {
          console.debug(`[Gatekeeper FCR] ${endpoint} lookup failed`, error);
        }
      }
      throw new Error('NOT_FOUND');
    }

    convertLengthToCm(value, unit) {
      const u = String(unit || 'cm').toLowerCase();
      if (/^mm/.test(u)) return value / 10;
      if (/^(m|meter|metre)/.test(u)) return value * 100;
      if (/^(in|inch)/.test(u)) return value * 2.54;
      if (/^(ft|foot|feet)/.test(u)) return value * 30.48;
      return value;
    }

    convertWeightToKg(value, unit) {
      const u = String(unit || 'kg').toLowerCase();
      if (/^(g|gram)/.test(u)) return value / 1000;
      if (/^(lb|lbs|pound)/.test(u)) return value * 0.45359237;
      if (/^(oz|ounce)/.test(u)) return value * 0.0283495231;
      return value;
    }

    extractMaxDimension(html) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      let maxDimensionCm = null;
      for (const th of doc.querySelectorAll('table.a-keyvalue th, table th')) {
        const key = normalizeText(th.textContent).toLowerCase();
        if (!['dimensions', 'dimension', 'item dimensions'].includes(key)) continue;
        const raw = normalizeText(th.nextElementSibling?.textContent);
        const match = raw.match(/(\d+(?:[.,]\d+)?)\s*[xX*×]\s*(\d+(?:[.,]\d+)?)\s*[xX*×]\s*(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)?/);
        if (!match) continue;
        const values = match.slice(1, 4).map(v => Number.parseFloat(v.replace(',', '.')));
        if (values.some(v => !Number.isFinite(v))) continue;
        maxDimensionCm = this.convertLengthToCm(Math.max(...values), match[4]);
      }
      return maxDimensionCm;
    }

    extractMaxWeight(html) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      let maxWeightKg = null;
      for (const th of doc.querySelectorAll('table.a-keyvalue th, table th')) {
        const key = normalizeText(th.textContent).toLowerCase();
        if (!['weight', 'package weight', 'item weight'].includes(key)) continue;
        const raw = normalizeText(th.nextElementSibling?.textContent);
        const match = raw.match(/(\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)?/);
        if (!match) continue;
        const value = Number.parseFloat(match[1].replace(',', '.'));
        if (Number.isFinite(value)) maxWeightKg = this.convertWeightToKg(value, match[2]);
      }
      return maxWeightKg;
    }

    async validateFnSKU(fnsku) {
      const html = await this.fetchRawData(fnsku);
      const maxDim = this.extractMaxDimension(html);
      const maxWeight = this.extractMaxWeight(html);
      if (maxDim === null && maxWeight === null) throw new Error('MEASUREMENTS_NOT_FOUND');
      const isOversize =
        (maxDim !== null && maxDim > CONFIG.MAX_DIMENSION_CM) ||
        (maxWeight !== null && maxWeight >= CONFIG.MAX_WEIGHT_KG);
      console.log(`[Gatekeeper FCR] ${fnsku}: dimension=${maxDim ?? 'N/A'} cm, weight=${maxWeight ?? 'N/A'} kg, result=${isOversize ? 'OVERSIZE' : 'STANDARD'}`);
      return { isOversize, maxDim, maxWeight };
    }
  }

  class StealthGatekeeper {
    constructor() {
      this.scannedCSX = this.loadSet(CONFIG.STORAGE_KEY_CSX);
      this.cageStates = this.loadMap(CONFIG.STORAGE_KEY_CAGES);
      this.activeCage = null;
      this.currentScreenFnSKU = null;
      this.currentFnSKUMetrics = null;
      this.currentFnSKUStatus = 'NONE';
      this.fcrRequestId = 0;
      this.fcr = new FCRConnector(this.extractWarehouseId());
      this.buffer = '';
      this.lastKeyTime = -Infinity;
      this.lastDecantClickTime = -Infinity;
      this.bannerTimer = null;
      this.fnskuCheckQueued = false;

      this.mountUI();
      this.bindInterceptors();
      this.initDecantAutoActivator();
      this.initDOMFnSKUObserver();
    }

    extractWarehouseId() {
      const match = location.pathname.match(/\/([A-Z0-9]{4})(?:\/|$)/i);
      return match ? match[1].toUpperCase() : 'XFR9';
    }

    loadSet(key) {
      try {
        const data = JSON.parse(localStorage.getItem(key) || '[]');
        return new Set(Array.isArray(data) ? data : []);
      } catch { return new Set(); }
    }

    loadMap(key) {
      try {
        const data = JSON.parse(localStorage.getItem(key) || '[]');
        return new Map(Array.isArray(data) ? data : []);
      } catch { return new Map(); }
    }

    saveMemory() {
      try {
        localStorage.setItem(CONFIG.STORAGE_KEY_CSX, JSON.stringify([...this.scannedCSX]));
        localStorage.setItem(CONFIG.STORAGE_KEY_CAGES, JSON.stringify([...this.cageStates]));
      } catch (error) {
        console.error('[Gatekeeper] Failed to save persistence', error);
        this.triggerWarning('WARNING: Gatekeeper could not save local memory.');
      }
    }

    clearCSXMemory() {
      const input = prompt('Enter password to clear CSX history:');
      if (input === null) return;
      if (input !== CONFIG.CLEAR_PASSWORD) return void alert('Incorrect Password.');
      this.scannedCSX.clear();
      localStorage.removeItem(CONFIG.STORAGE_KEY_CSX);
      this.updateCount();
      this.showBanner('SUCCESS: CSX history cleared!', true);
    }

    clearCageMemory() {
      const input = prompt('Enter password to clear Cage states:');
      if (input === null) return;
      if (input !== CONFIG.CLEAR_PASSWORD) return void alert('Incorrect Password.');
      this.cageStates.clear();
      this.activeCage = null;
      localStorage.removeItem(CONFIG.STORAGE_KEY_CAGES);
      this.updateCount();
      this.showBanner('SUCCESS: Cage states cleared!', true);
    }

    mountUI() {
      document.getElementById('csx-status-root')?.remove();
      const host = document.createElement('div');
      host.id = 'csx-status-root';
      document.body.appendChild(host);
      this.shadowRoot = host.attachShadow({ mode: 'closed' });
      this.shadowRoot.innerHTML = `
        <style>
          .pill{position:fixed;bottom:16px;right:16px;z-index:2147483647;background:rgba(17,24,39,.96);color:#fff;padding:8px 14px;border-radius:20px;font:600 13px system-ui;display:flex;align-items:center;gap:8px;box-shadow:0 4px 16px #0008;border:1px solid #ffffff26;user-select:none}
          .dot{width:9px;height:9px;background:#22c55e;border-radius:50%;box-shadow:0 0 10px #22c55e}
          button{border:0;cursor:pointer;padding:3px 10px;border-radius:10px;font:700 13px monospace}
          #csx{background:#374151;color:#60a5fa} #cage{background:#4b5563;color:#f3f4f6;font:700 11px system-ui}
          button:focus-visible{outline:2px solid #fff;outline-offset:2px}
        </style>
        <div class="pill"><span class="dot"></span><span>GATEKEEPER</span><button id="csx" type="button"></button><button id="cage" type="button"></button></div>`;
      this.countEl = this.shadowRoot.getElementById('csx');
      this.cageEl = this.shadowRoot.getElementById('cage');
      this.countEl.addEventListener('click', () => this.clearCSXMemory());
      this.cageEl.addEventListener('click', () => this.clearCageMemory());
      this.updateCount();
    }

    updateCount() {
      this.countEl.textContent = `${this.scannedCSX.size} CSX`;
      if (!this.activeCage) {
        this.cageEl.textContent = 'Cage: None';
        this.cageEl.style.background = '#4b5563';
      } else {
        const state = this.cageStates.get(this.activeCage) || 'EMPTY';
        this.cageEl.textContent = `Cage: ${state}`;
        this.cageEl.style.background = state === 'OVERSIZE' ? '#dc2626' : '#16a34a';
      }
    }

    bindInterceptors() {
      window.addEventListener('keydown', event => this.handleKeyDown(event), true);
      window.addEventListener('click', event => this.handleProtectedClick(event), true);
      window.addEventListener('storage', event => {
        if (event.key === CONFIG.STORAGE_KEY_CSX) {
          this.scannedCSX = this.loadSet(CONFIG.STORAGE_KEY_CSX);
          this.updateCount();
        }
        if (event.key === CONFIG.STORAGE_KEY_CAGES) {
          this.cageStates = this.loadMap(CONFIG.STORAGE_KEY_CAGES);
          this.updateCount();
        }
      });
    }

    isPreEditorScreen() {
      return location.hostname === 'taskui-web.eu.aftx.amazonoperations.app' &&
        /carton\s*[-‐-–]?\s*item\s+preditor/i.test(document.body?.innerText || '');
    }

    isVisible(element) {
      if (!(element instanceof Element) || !element.getClientRects().length) return false;
      const style = getComputedStyle(element);
      return style.visibility !== 'hidden' && style.display !== 'none';
    }

    isResetPanelOpen() {
      return [...document.querySelectorAll('button,a,[role="button"],[role="menuitem"],li,div,span')]
        .some(el => this.isVisible(el) && CONFIG.RESET_LABEL.test(elementText(el)));
    }

    handleProtectedClick(event) {
      if (!this.isPreEditorScreen()) return;
      let action = null;
      for (const node of event.composedPath()) {
        if (!(node instanceof Element) || node === document.body || node === document.documentElement) break;
        const text = elementText(node);
        if (CONFIG.PROBLEM_LABEL.test(text)) { action = 'Problem [P]'; break; }
        if (CONFIG.RESET_LABEL.test(text)) { action = 'Reset [R]'; break; }
      }
      if (!action) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      this.buffer = '';
      this.triggerWarning(`BLOCKED: ${action} is disabled to prevent duplicate processing.`);
    }

    initDecantAutoActivator() {
      setInterval(() => this.checkAndClickDecant(), 500);
      new MutationObserver(() => this.checkAndClickDecant())
        .observe(document.body, { childList: true, subtree: true });
    }

    checkAndClickDecant() {
      const now = performance.now();
      if (now - this.lastDecantClickTime < 1000) return;
      for (const el of document.querySelectorAll('button,a,[role="button"],span')) {
        if (elementText(el).toLowerCase() !== CONFIG.DECANT_TEXT) continue;
        const target = el.closest('button,a,[role="button"]') || el;
        if (!this.isVisible(target) || target.matches(':disabled,[aria-disabled="true"]')) continue;
        this.lastDecantClickTime = now;
        target.click();
        break;
      }
    }

    initDOMFnSKUObserver() {
      const schedule = () => {
        if (this.fnskuCheckQueued) return;
        this.fnskuCheckQueued = true;
        requestAnimationFrame(() => {
          this.fnskuCheckQueued = false;
          this.checkDOMForFnSKU();
        });
      };
      setInterval(schedule, 500);
      new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
      schedule();
    }

    async checkDOMForFnSKU() {
      const detected = this.extractFnSKUElementFromDOM();
      if (!detected) {
        if (this.currentScreenFnSKU) {
          this.currentScreenFnSKU = null;
          this.currentFnSKUMetrics = null;
          this.currentFnSKUStatus = 'NONE';
          this.removeInlineBadge();
        }
        return;
      }
      if (detected.fnsku === this.currentScreenFnSKU && document.getElementById('inline-item-badge')) return;

      this.currentScreenFnSKU = detected.fnsku;
      this.currentFnSKUMetrics = null;
      this.currentFnSKUStatus = 'PENDING';
      const requestId = ++this.fcrRequestId;
      this.renderInlineBadge(detected.targetEl, 'CHECKING QIFCR...', 'checking');
      try {
        const metrics = await this.fcr.validateFnSKU(detected.fnsku);
        if (requestId !== this.fcrRequestId || detected.fnsku !== this.currentScreenFnSKU) return;
        this.currentFnSKUMetrics = metrics;
        this.currentFnSKUStatus = 'READY';
        const dim = metrics.maxDim === null ? 'N/A' : `${metrics.maxDim.toFixed(1)}cm`;
        const weight = metrics.maxWeight === null ? 'N/A' : `${metrics.maxWeight.toFixed(1)}kg`;
        this.renderInlineBadge(detected.targetEl, `${metrics.isOversize ? 'OVERSIZE' : 'STANDARD'} (${dim} / ${weight})`, metrics.isOversize ? 'oversize' : 'standard');
      } catch (error) {
        if (requestId !== this.fcrRequestId) return;
        this.currentFnSKUStatus = 'FAILED';
        this.renderInlineBadge(detected.targetEl, 'QIFCR DATA UNAVAILABLE', 'not_found');
      }
    }

    extractFnSKUElementFromDOM() {
      const pattern = /(?:FnSKU|ASIN)\s*:\s*([A-Z0-9]+)/i;
      for (const el of document.querySelectorAll('span,p,div,b,strong')) {
        if (el.id === 'inline-item-badge') continue;
        if (el.children.length > 1 || (el.children.length === 1 && el.children[0].id !== 'inline-item-badge')) continue;
        const match = elementText(el).match(pattern);
        if (match?.[1]) return { fnsku: match[1].toUpperCase(), targetEl: el };
      }
      return null;
    }

    renderInlineBadge(targetEl, text, type) {
      this.removeInlineBadge();
      const badge = document.createElement('span');
      badge.id = 'inline-item-badge';
      const colors = { oversize: '#dc2626', standard: '#16a34a', not_found: '#b45309', checking: '#4b5563' };
      badge.style.cssText = `display:inline-block;margin-left:10px;padding:4px 12px;background:${colors[type] || '#4b5563'};color:#fff;font:800 13px system-ui;border-radius:6px;letter-spacing:.5px;box-shadow:0 2px 6px #0005;vertical-align:middle;user-select:none`;
      badge.textContent = `[ ${text} ]`;
      targetEl?.appendChild(badge);
    }

    removeInlineBadge() {
      document.getElementById('inline-item-badge')?.remove();
    }

    getDOMContext() {
      const text = (document.body?.innerText || '').toLowerCase();
      return {
        isLocation: text.includes(CONFIG.LOCATION_TEXT),
        isDestContainer: text.includes(CONFIG.DEST_CONTAINER_TEXT)
      };
    }

    stopEvent(event, preventDefault = true) {
      if (preventDefault) event.preventDefault();
      event.stopImmediatePropagation();
    }

    purgeInputTarget(target) {
      if (target && 'value' in target) {
        target.value = '';
        target.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }

    handleKeyDown(event) {
      if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || typeof event.key !== 'string') return;
      const now = performance.now();
      const timeDiff = now - this.lastKeyTime;
      this.lastKeyTime = now;
      if (timeDiff > CONFIG.SCAN_TIMEOUT) this.buffer = '';

      const keyLower = event.key.toLowerCase();
      const barcodeInProgress = this.buffer.length > 0;

      if (this.isPreEditorScreen() && (keyLower === 'p' || keyLower === 'r')) {
        const protectedShortcut = keyLower === 'p' || (keyLower === 'r' && this.isResetPanelOpen());
        if (protectedShortcut && !barcodeInProgress) {
          this.stopEvent(event);
          if (!event.repeat) this.triggerWarning(`BLOCKED: ${keyLower === 'p' ? 'Problem [P]' : 'Reset [R]'} is disabled to prevent duplicate processing.`);
          return;
        }
        if (protectedShortcut && barcodeInProgress) this.stopEvent(event, false);
      }

      if (event.key === 'Enter') {
        const barcode = this.buffer.trim();
        this.buffer = '';
        if (!barcode) return;
        this.processBarcode(event, barcode);
        return;
      }

      if (event.key.length === 1) {
        if ((keyLower === 'p' || keyLower === 'm') && (timeDiff < 35 || barcodeInProgress)) {
          this.stopEvent(event, false);
        }
        this.buffer += event.key;
      } else if (['Escape', 'Backspace', 'Tab'].includes(event.key)) {
        this.buffer = '';
      }
    }

    processBarcode(event, barcode) {
      const context = this.getDOMContext();
      if (context.isLocation && !CONFIG.WS_PREFIX.test(barcode)) {
        this.blockEvent(event, `REJECTED: Location step requires a ws barcode (got ${barcode}).`);
        return;
      }

      if (context.isDestContainer) {
        if (!CONFIG.TSCAGE_PREFIX.test(barcode)) {
          this.blockEvent(event, `REJECTED: Destination step requires a tsCAGE barcode (got ${barcode}).`);
          return;
        }
        if (this.currentFnSKUStatus === 'PENDING') {
          this.blockEvent(event, 'WAIT: QIFCR item classification is still loading. Scan the cage again after the badge updates.');
          return;
        }
        if (this.currentFnSKUStatus !== 'READY' || !this.currentFnSKUMetrics) {
          this.blockEvent(event, 'BLOCKED: QIFCR item classification is unavailable. Cage type cannot be verified.');
          return;
        }

        const existingState = this.cageStates.get(barcode);
        const requiredState = this.currentFnSKUMetrics.isOversize ? 'OVERSIZE' : 'NORMAL';
        if (existingState && existingState !== requiredState) {
          this.blockEvent(event, `CAGE REJECTED: ${requiredState === 'OVERSIZE' ? 'Oversize' : 'Standard'} item cannot enter ${existingState} cage ${barcode}.`);
          return;
        }
        if (!existingState) this.cageStates.set(barcode, requiredState);
        this.activeCage = barcode;
        this.saveMemory();
        this.updateCount();
      }

      if (CONFIG.CSX_PREFIX.test(barcode)) {
        for (const saved of this.loadSet(CONFIG.STORAGE_KEY_CSX)) this.scannedCSX.add(saved);
        if (this.scannedCSX.has(barcode)) {
          this.blockEvent(event, `DUPLICATE CSX BLOCKED: ${barcode}`);
          return;
        }
        this.scannedCSX.add(barcode);
        this.saveMemory();
        this.updateCount();
      }
    }

    blockEvent(event, message) {
      this.stopEvent(event);
      this.purgeInputTarget(event.target);
      this.triggerWarning(message);
    }

    triggerWarning(message) {
      console.warn(`[Gatekeeper] ${message}`);
      this.playBuzzerSound();
      this.showBanner(message, false);
    }

    showBanner(message, success = false) {
      let banner = document.getElementById('csx-stealth-banner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'csx-stealth-banner';
        banner.setAttribute('role', 'status');
        banner.style.cssText = 'position:fixed;top:0;left:0;right:0;box-sizing:border-box;color:#fff;text-align:center;padding:22px 16px;font:900 24px system-ui;letter-spacing:.5px;z-index:2147483647;box-shadow:0 10px 30px #0009;border-bottom:4px solid #ef4444;transition:transform .2s ease;transform:translateY(-100%);pointer-events:none';
        document.body.appendChild(banner);
      }
      banner.style.backgroundColor = success ? '#166534' : '#991b1b';
      banner.textContent = message;
      requestAnimationFrame(() => { banner.style.transform = 'translateY(0)'; });
      clearTimeout(this.bannerTimer);
      this.bannerTimer = setTimeout(() => { banner.style.transform = 'translateY(-100%)'; }, 3500);
    }

    playBuzzerSound() {
      try {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return;
        const ctx = new AudioContextClass();
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.type = 'sawtooth';
        oscillator.frequency.value = 180;
        gain.gain.value = 0.5;
        oscillator.connect(gain);
        gain.connect(ctx.destination);
        oscillator.onended = () => ctx.close().catch(() => {});
        oscillator.start();
        oscillator.stop(ctx.currentTime + 0.4);
      } catch { /* Banner remains available if sound is blocked. */ }
    }
  }

  new StealthGatekeeper();
})();
