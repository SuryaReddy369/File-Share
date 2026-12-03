// ==UserScript==
// @name         WMS - CSX Stealth Gatekeeper (V16.0 - Hotkey Patch)
// @namespace    http://tampermonkey.net/
// @version      16.1.0
// @description  CSX duplicate blocking, WS and tsCAGE validation, Decant auto-click, and scoped Problem/Reset protection.
// @match        https://taskui-web.eu.aftx.amazonoperations.app/*
// @match        https://data.pendo.aft.amazon.dev/data/rec/*
// @grant        none
// @run-at       document-end
// ==/UserScript==

(() => {
  'use strict';
  const KEY = 'wms_scanned_csx_permanent_v15';
  const SCAN_TIMEOUT = 60;
  const CLICKABLE = 'button,a,[role="button"],[role="menuitem"],span';
  const problemLabel = /^problem\s*\[\s*p\s*\]$/i;
  const resetLabel = /^(?:\[\s*r\s*\]\s*reset|reset(?:\s*\[\s*r\s*\])?)$/i;
  const clean = text => (text || '').replace(/\s+/g, ' ').trim();
  const label = el => clean(el.innerText || el.textContent);
  function readMemory() {
    try {
      const rows = JSON.parse(localStorage.getItem(KEY) || '[]');
      return new Set(Array.isArray(rows) ? rows.filter(x => typeof x === 'string') : []);
    } catch { return new Set(); }
  }
  let scanned = readMemory();
  let buffer = '', lastKey = -Infinity, lastDecant = -Infinity;
  let banner, bannerTimer, decantQueued = false;

  const host = document.createElement('div');
  host.id = 'csx-status-root';
  document.body.appendChild(host);
  const shadow = host.attachShadow({mode:'closed'});
  shadow.innerHTML = `
    <style>
      button{position:fixed;bottom:16px;right:16px;z-index:2147483647;
        background:#111827;color:white;padding:8px 16px;border-radius:20px;
        font:600 13px system-ui;border:1px solid #6b7280;box-shadow:0 4px 16px #0006;
        display:flex;align-items:center;gap:10px;cursor:pointer}
      .dot{width:9px;height:9px;border-radius:50%;background:#22c55e;box-shadow:0 0 10px #22c55e}
      .count{background:#374151;color:#93c5fd;padding:3px 10px;border-radius:12px;font:700 14px monospace}
    </style>
    <button type="button" title="Clear saved CSX cache"><span class="dot"></span>CSX GATEKEEPER<span class="count"></span></button>`;
  const counter = shadow.querySelector('.count');
  function updateCount() { counter.textContent = `${scanned.size} CSX Saved`; }
  updateCount();
  window.addEventListener('storage', e => {
    if (e.key === KEY || e.key === null) { scanned = readMemory(); updateCount(); }
  });
  shadow.querySelector('button').addEventListener('click', () => {
    const password = prompt('Enter password to clear saved CSX cache:');
    if (password === null) return;
    if (password !== 'DDD') { alert('Incorrect Password.'); return; }
    try { localStorage.removeItem(KEY); }
    catch (err) { warn('Could not clear the saved CSX cache.'); return; }
    scanned.clear();
    updateCount();
    showBanner('SUCCESS: CSX Cache Cleared!', true);
  });

  function showBanner(message, success = false) {
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'csx-stealth-banner';
      banner.setAttribute('role','status');
      banner.style.cssText = 'position:fixed;top:0;left:0;right:0;box-sizing:border-box;color:white;text-align:center;padding:22px 16px;font:900 24px system-ui;z-index:2147483647;pointer-events:none;transform:translateY(-100%);transition:transform .2s ease;';
      document.body.appendChild(banner);
    }
    banner.style.background = success ? '#166534' : '#991b1b';
    banner.textContent = message;
    requestAnimationFrame(() => { banner.style.transform = 'translateY(0)'; });
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => { banner.style.transform = 'translateY(-100%)'; }, 3500);
  }
  function warn(message) {
    console.warn(`[Gatekeeper] ${message}`);
    showBanner(message);
    try {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return;
      const ctx = new Audio(), osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.value = 180;
      gain.gain.value = 0.5;
      osc.connect(gain); gain.connect(ctx.destination);
      osc.onended = () => ctx.close().catch(() => {});
      osc.start(); osc.stop(ctx.currentTime + 0.4);
    } catch { /* The warning banner still works without audio. */ }
  }
  function visible(el) {
    if (!el.getClientRects().length || el.closest('[hidden],[aria-hidden="true"]')) return false;
    const css = getComputedStyle(el);
    return css.visibility !== 'hidden' && css.visibility !== 'collapse';
  }
  function inPreEditor() {
    return location.hostname === 'taskui-web.eu.aftx.amazonoperations.app' &&
      /carton\s*[-\u2010-\u2013]?\s*item\s+preditor/i.test(document.body.innerText || '');
  }
  function resetPanelOpen() {
    const nodes = document.querySelectorAll('button,a,[role="button"],[role="menuitem"],li,div,span');
    for (const el of nodes) {
      if (/^(?:\[\s*r\s*\]\s*reset|reset\s*\[\s*r\s*\])$/i.test(label(el)) && visible(el)) return true;
    }
    return false;
  }
  function stop(e, prevent = true) {
    if (prevent) e.preventDefault();
    e.stopImmediatePropagation();
  }
  window.addEventListener('click', e => {
    // Match the exact menu label on the clicked element or its nearby wrapper.
    let action = '';
    for (const node of e.composedPath()) {
      if (!(node instanceof Element) || node === document.body || node === document.documentElement) break;
      const text = label(node);
      if (problemLabel.test(text)) { action = 'Problem'; break; }
      if (resetLabel.test(text)) { action = 'Reset'; break; }
    }
    if (!action || !inPreEditor() || (action === 'Reset' && !resetPanelOpen())) return;
    stop(e);
    buffer = '';
    warn(`BLOCKED: ${action} is disabled in Carton-Item PrEditor. Use your approved recovery process if needed.`);
  }, true);

  function rejectScan(e, message) {
    stop(e);
    const input = e.target;
    if (input && 'value' in input) {
      input.value = '';
      input.dispatchEvent(new Event('input', {bubbles:true}));
    }
    warn(message);
  }
  window.addEventListener('keydown', e => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing || typeof e.key !== 'string') return;
    const now = performance.now(), gap = now - lastKey;
    lastKey = now;
    if (gap > SCAN_TIMEOUT) buffer = '';
    const key = e.key.toLowerCase();
    const inScan = buffer.length > 0;

    if ((key === 'p' || key === 'r') && inPreEditor() && (key === 'p' || resetPanelOpen())) {
      if (!inScan) {
        stop(e);
        if (!e.repeat) warn(`BLOCKED: ${key === 'p' ? 'Problem [P]' : 'Reset [R]'} is disabled in Carton-Item PrEditor.`);
        return;
      }
      // Keep native character insertion, but keep the WMS shortcut listener from seeing it.
      stop(e, false);
    }
    if (e.key === 'Enter') {
      const barcode = buffer.trim();
      buffer = '';
      if (!barcode) return;
      const text = (document.body.innerText || '').toLowerCase();
      if (text.includes('location qr code') && !/^ws/i.test(barcode)) {
        rejectScan(e, `REJECTED: Location step requires a ws barcode (got ${barcode}).`);
        return;
      }
      if (text.includes('scan destination container to move items') && !/^tsCAGE/i.test(barcode)) {
        rejectScan(e, `REJECTED: Destination step requires a tsCAGE barcode (got ${barcode}).`);
        return;
      }
      if (/^csX/i.test(barcode)) {
        // Refresh from this origin so a reset or another open tab does not leave a stale cache.
        for (const known of readMemory()) scanned.add(known);
        if (scanned.has(barcode)) {
          updateCount();
          rejectScan(e, `DUPLICATE CSX BLOCKED: ${barcode}`);
          return;
        }
        scanned.add(barcode);
        try { localStorage.setItem(KEY, JSON.stringify([...scanned])); }
        catch (err) { warn('CSX saved for this tab only: persistent storage is unavailable.'); }
        updateCount();
      }
    } else if (e.key.length === 1) {
      if ((key === 'p' || key === 'm') && (gap < 35 || inScan)) stop(e, false);
      buffer += e.key;
    } else if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'Tab') {
      buffer = '';
    }
  }, true);

  function checkDecant() {
    const now = performance.now();
    if (now - lastDecant < 1000) return;
    for (const el of document.querySelectorAll(CLICKABLE)) {
      if (label(el).toLowerCase() !== 'decant') continue;
      const target = el.closest('button,a,[role="button"],[role="menuitem"]');
      if (!target || !visible(target) || target.matches(':disabled,[aria-disabled="true"]')) continue;
      lastDecant = now;
      target.click();
      break;
    }
  }
  setInterval(checkDecant, 500);
  new MutationObserver(() => {
    if (decantQueued) return;
    decantQueued = true;
    requestAnimationFrame(() => { decantQueued = false; checkDecant(); });
  }).observe(document.body, {subtree:true, childList:true});
  checkDecant();
})();
