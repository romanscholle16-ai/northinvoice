/*
 * NorthInvoice application logic.
 * Runs entirely in the browser. No network requests, no analytics, no uploads.
 * All user-supplied text is inserted with textContent, never innerHTML.
 */
(function () {
  'use strict';

  const P = window.NorthInvoicePricing;
  if (!P) {
    return;
  }

  const CURRENCIES = P.CURRENCIES;
  const TAX_PRESETS = P.TAX_PRESETS;
  const computeTotals = P.computeTotals;
  const lineTotalCents = P.lineTotalCents;
  const clamp = P.clamp;
  const MAX_QUANTITY = P.MAX_QUANTITY;
  const MAX_RATE = P.MAX_RATE;

  const TYPE_KEYS = ['invoice', 'receipt', 'quote'];
  const TYPES = {
    invoice: { prefix: 'INV', title: 'Invoice', badge: '', totalLabel: 'Total due', dateKey: 'dueDate', dateLabel: 'Due date', dateOffset: 14 },
    receipt: { prefix: 'REC', title: 'Receipt', badge: 'Paid', totalLabel: 'Total paid', dateKey: 'paidDate', dateLabel: 'Paid date', dateOffset: 0 },
    quote: { prefix: 'QUO', title: 'Quote', badge: 'Estimate', totalLabel: 'Estimated total', dateKey: 'validUntil', dateLabel: 'Valid until', dateOffset: 30 }
  };

  const CURRENCY_NAMES = {
    CAD: 'Canadian dollar',
    USD: 'US dollar',
    EUR: 'Euro',
    GBP: 'British pound',
    AUD: 'Australian dollar',
    NZD: 'New Zealand dollar'
  };

  const STORAGE = {
    docs: 'northinvoice.docs.v1',
    draft: 'northinvoice.draft.v1',
    counters: 'northinvoice.counters.v1'
  };

  const DEFAULT_TERMS = {
    invoice: 'Payment is due within 14 days. Thank you for your business.',
    receipt: '',
    quote: 'This quote is valid until the date shown. Prices are in the selected currency.'
  };

  const LIMITS = {
    name: 200,
    email: 200,
    address: 500,
    phone: 60,
    taxNumber: 80,
    number: 60,
    notes: 2000,
    terms: 2000,
    description: 300,
    taxLabel: 24,
    paymentMethod: 60
  };

  const MAX_ITEMS = 50;
  const MAX_SAVED_DOCS = 100;
  const MAX_LOGO_CHARS = 1500000;
  const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

  let state = null;
  let savedDocs = [];
  let counters = { invoice: 0, receipt: 0, quote: 0 };
  let autosaveTimer = 0;
  let toastTimer = 0;
  let lastStorageToastAt = 0;
  let basePageTitle = '';

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                      */
  /* ------------------------------------------------------------------ */

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function safeString(value, max) {
    if (value === null || value === undefined) return '';
    return String(value).slice(0, max);
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function makeId(prefix) {
    const p = prefix || 'doc';
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return p + '_' + window.crypto.randomUUID();
      }
    } catch (err) {
      /* fall through to timestamp id */
    }
    return p + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function sanitizeId(value) {
    if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value)) return value;
    return '';
  }

  function isType(value) {
    return TYPE_KEYS.indexOf(value) !== -1;
  }

  /* ------------------------------------------------------------------ */
  /* Dates                                                              */
  /* ------------------------------------------------------------------ */

  function todayISO() {
    const d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function isValidISODate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parts = value.split('-').map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    return d.getFullYear() === parts[0] && d.getMonth() === parts[1] - 1 && d.getDate() === parts[2];
  }

  function cleanDate(value) {
    return isValidISODate(value) ? value : '';
  }

  function addDaysISO(iso, days) {
    if (!isValidISODate(iso)) return '';
    const parts = iso.split('-').map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    d.setDate(d.getDate() + days);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function formatDate(iso) {
    if (!isValidISODate(iso)) return '';
    const parts = iso.split('-').map(Number);
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    try {
      return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: 'short', day: 'numeric' }).format(d);
    } catch (err) {
      return iso;
    }
  }

  function formatShortDate(iso) {
    const date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric' }).format(date);
    } catch (err) {
      return '';
    }
  }

  /* ------------------------------------------------------------------ */
  /* Money and number formatting                                        */
  /* ------------------------------------------------------------------ */

  function safeCurrency(currency) {
    return CURRENCIES.indexOf(currency) !== -1 ? currency : 'CAD';
  }

  function formatMoney(cents, currency) {
    const cur = safeCurrency(currency);
    const safeCents = Number.isFinite(Number(cents)) ? Math.round(Number(cents)) : 0;
    try {
      return new Intl.NumberFormat('en-CA', { style: 'currency', currency: cur }).format(safeCents / 100);
    } catch (err) {
      return '$' + (safeCents / 100).toFixed(2);
    }
  }

  function currencySymbol(currency) {
    const cur = safeCurrency(currency);
    try {
      const parts = new Intl.NumberFormat('en-CA', { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol' }).formatToParts(0);
      for (let i = 0; i < parts.length; i += 1) {
        if (parts[i].type === 'currency') return parts[i].value;
      }
    } catch (err) {
      /* ignore */
    }
    return '$';
  }

  function formatQuantity(value) {
    const n = Number(value);
    const safe = Number.isFinite(n) ? n : 0;
    try {
      return new Intl.NumberFormat('en-CA', { maximumFractionDigits: 4 }).format(safe);
    } catch (err) {
      return String(safe);
    }
  }

  function formatRateValue(value) {
    const n = Number(value);
    const safe = Number.isFinite(n) ? n : 0;
    try {
      return new Intl.NumberFormat('en-CA', { maximumFractionDigits: 4 }).format(safe);
    } catch (err) {
      return String(safe);
    }
  }

  function numberToInput(value) {
    const n = Number(value);
    return Number.isFinite(n) && n !== 0 ? String(n) : '';
  }

  function parseNumberInput(value) {
    if (value === '' || value === null || value === undefined) return 0;
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function clampInput(value, min, max) {
    return clamp(parseNumberInput(value), min, max);
  }

  /* ------------------------------------------------------------------ */
  /* Sanitising and normalising documents                               */
  /* ------------------------------------------------------------------ */

  function presetTaxes(preset) {
    const def = TAX_PRESETS[preset];
    const source = def && Array.isArray(def.taxes) ? def.taxes : TAX_PRESETS.gst.taxes;
    return source.map(function (tax) {
      return { label: safeString(tax.label, LIMITS.taxLabel), rate: clamp(tax.rate, 0, 100) };
    });
  }

  function sanitizeLogo(value) {
    if (typeof value !== 'string') return '';
    if (value.length > MAX_LOGO_CHARS) return '';
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return '';
    return value;
  }

  function makeItem(data) {
    const d = data && typeof data === 'object' ? data : {};
    return {
      id: sanitizeId(d.id) || makeId('item'),
      description: safeString(d.description, LIMITS.description),
      quantity: d.quantity === undefined ? 1 : clamp(parseNumberInput(d.quantity), 0, MAX_QUANTITY),
      rate: d.rate === undefined ? 0 : clamp(parseNumberInput(d.rate), 0, MAX_RATE),
      taxable: d.taxable !== false
    };
  }

  function sanitizeCore(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const type = isType(src.type) ? src.type : 'invoice';
    const currency = safeCurrency(src.currency);
    const b = src.business && typeof src.business === 'object' ? src.business : {};
    const c = src.client && typeof src.client === 'object' ? src.client : {};

    const rawItems = Array.isArray(src.items) ? src.items.slice(0, MAX_ITEMS) : [];
    const items = rawItems.map(function (entry, index) {
      const item = makeItem(entry);
      if (!sanitizeId(entry && entry.id)) {
        item.id = 'item_' + index + '_' + Math.random().toString(36).slice(2, 8);
      }
      return item;
    });
    if (items.length === 0) items.push(makeItem());

    const rawDiscount = src.discount && typeof src.discount === 'object' ? src.discount : {};
    const discountMode = rawDiscount.mode === 'percent' || rawDiscount.mode === 'fixed' ? rawDiscount.mode : 'none';
    let discountValue = 0;
    if (discountMode === 'percent') discountValue = clamp(parseNumberInput(rawDiscount.value), 0, 100);
    else if (discountMode === 'fixed') discountValue = clamp(parseNumberInput(rawDiscount.value), 0, MAX_RATE);

    let taxPreset = (typeof src.taxPreset === 'string' && (src.taxPreset === 'custom' || Object.prototype.hasOwnProperty.call(TAX_PRESETS, src.taxPreset)))
      ? src.taxPreset
      : 'custom';
    let taxes;
    if (Array.isArray(src.taxes)) {
      taxes = [0, 1].map(function (index) {
        const tax = src.taxes[index] && typeof src.taxes[index] === 'object' ? src.taxes[index] : {};
        return {
          label: safeString(tax.label, LIMITS.taxLabel),
          rate: clamp(parseNumberInput(tax.rate), 0, 100)
        };
      });
    } else {
      if (taxPreset === 'custom') taxPreset = 'gst';
      taxes = presetTaxes(taxPreset);
    }

    const rawNumber = safeString(src.number, LIMITS.number);
    const numberIsAuto = typeof src.numberIsAuto === 'boolean'
      ? src.numberIsAuto
      : /^(INV|REC|QUO)-\d{4}-\d+$/.test(rawNumber.trim());

    return {
      id: null,
      numberIsAuto: numberIsAuto,
      type: type,
      number: rawNumber,
      currency: currency,
      issueDate: cleanDate(src.issueDate),
      dueDate: cleanDate(src.dueDate),
      paidDate: cleanDate(src.paidDate),
      validUntil: cleanDate(src.validUntil),
      paymentMethod: safeString(src.paymentMethod, LIMITS.paymentMethod),
      business: {
        name: safeString(b.name, LIMITS.name),
        email: safeString(b.email, LIMITS.email),
        phone: safeString(b.phone, LIMITS.phone),
        address: safeString(b.address, LIMITS.address),
        taxNumber: safeString(b.taxNumber, LIMITS.taxNumber),
        logo: sanitizeLogo(b.logo)
      },
      client: {
        name: safeString(c.name, LIMITS.name),
        email: safeString(c.email, LIMITS.email),
        address: safeString(c.address, LIMITS.address)
      },
      items: items,
      discount: { mode: discountMode, value: discountValue },
      taxPreset: taxPreset,
      taxes: taxes,
      notes: safeString(src.notes, LIMITS.notes),
      terms: safeString(src.terms, LIMITS.terms)
    };
  }

  function normalizeSavedList(rawList) {
    const out = [];
    const seenIds = new Set();
    const max = Math.min(rawList.length, MAX_SAVED_DOCS);
    const nowIso = new Date().toISOString();

    for (let i = 0; i < max; i += 1) {
      const raw = rawList[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const doc = sanitizeCore(raw);
      let id = sanitizeId(raw.id) || makeId('doc');
      while (seenIds.has(id)) id = makeId('doc');
      seenIds.add(id);
      doc.id = id;
      if (!doc.number.trim()) {
        doc.number = TYPES[doc.type].prefix + '-' + new Date().getFullYear() + '-' + String(i + 1).padStart(4, '0');
        doc.numberIsAuto = true;
      }
      const created = typeof raw.createdAt === 'string' && !isNaN(Date.parse(raw.createdAt)) ? raw.createdAt : nowIso;
      const updated = typeof raw.updatedAt === 'string' && !isNaN(Date.parse(raw.updatedAt)) ? raw.updatedAt : created;
      doc.createdAt = created;
      doc.updatedAt = updated;
      out.push(doc);
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Numbering                                                          */
  /* ------------------------------------------------------------------ */

  function numberRegex(type) {
    return new RegExp('^' + TYPES[type].prefix + '-\\d{4}-(\\d+)$');
  }

  function parseNumberSequence(number, type) {
    const match = numberRegex(type).exec(String(number || '').trim());
    if (!match) return 0;
    const n = parseInt(match[1], 10);
    return Number.isFinite(n) ? n : 0;
  }

  function formatNumber(type, sequence) {
    return TYPES[type].prefix + '-' + new Date().getFullYear() + '-' + String(sequence).padStart(4, '0');
  }

  function maxSequenceInSaved(type) {
    let max = 0;
    for (let i = 0; i < savedDocs.length; i += 1) {
      if (savedDocs[i].type === type) {
        max = Math.max(max, parseNumberSequence(savedDocs[i].number, type));
      }
    }
    return max;
  }

  function peekNextNumber(type) {
    const t = isType(type) ? type : 'invoice';
    let sequence = Math.max(Number(counters[t]) || 0, maxSequenceInSaved(t)) + 1;
    const used = new Set(savedDocs.map(function (doc) { return String(doc.number || '').trim(); }));
    let candidate = formatNumber(t, sequence);
    let guard = 0;
    while (used.has(candidate) && guard < 100000) {
      sequence += 1;
      candidate = formatNumber(t, sequence);
      guard += 1;
    }
    return candidate;
  }

  function sanitizeCounters(raw) {
    const out = { invoice: 0, receipt: 0, quote: 0 };
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      TYPE_KEYS.forEach(function (type) {
        const n = Number(raw[type]);
        if (Number.isFinite(n) && n > 0) out[type] = Math.min(99999999, Math.floor(n));
      });
    }
    return out;
  }

  function syncCounters() {
    TYPE_KEYS.forEach(function (type) {
      counters[type] = Math.max(Number(counters[type]) || 0, maxSequenceInSaved(type));
    });
  }

  function persistCounters() {
    safeWrite(STORAGE.counters, JSON.stringify(counters));
  }

  function registerNumber(doc) {
    if (!doc) return;
    const sequence = parseNumberSequence(doc.number, doc.type);
    if (sequence > 0) {
      counters[doc.type] = Math.max(Number(counters[doc.type]) || 0, sequence);
      persistCounters();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Storage                                                            */
  /* ------------------------------------------------------------------ */

  function readStoredJSON(key) {
    let raw;
    try {
      raw = window.localStorage.getItem(key);
    } catch (err) {
      return { ok: false, storageError: true, corrupted: false, value: null };
    }
    if (raw === null) return { ok: true, storageError: false, corrupted: false, value: null };
    try {
      return { ok: true, storageError: false, corrupted: false, value: JSON.parse(raw) };
    } catch (err) {
      return { ok: false, storageError: false, corrupted: true, value: null };
    }
  }

  function showStorageWarning(message) {
    const banner = $('storage-warning');
    const text = $('storage-warning-text');
    if (banner && text) {
      text.textContent = message;
      banner.hidden = false;
    }
    const now = Date.now();
    if (now - lastStorageToastAt > 8000) {
      lastStorageToastAt = now;
      toast('Browser storage is full or blocked. Export a JSON backup to keep your work.', true);
    }
  }

  function clearStorageWarning() {
    const banner = $('storage-warning');
    if (banner && !banner.hidden) banner.hidden = true;
  }

  function safeWrite(key, value) {
    try {
      window.localStorage.setItem(key, value);
      clearStorageWarning();
      return true;
    } catch (err) {
      showStorageWarning('Could not save to this browser\'s storage. It may be full or blocked. Export a JSON backup now.');
      return false;
    }
  }

  function safeRemove(key) {
    try {
      window.localStorage.removeItem(key);
      return true;
    } catch (err) {
      return false;
    }
  }

  function saveDraftNow() {
    if (!state) return false;
    window.clearTimeout(autosaveTimer);
    autosaveTimer = 0;
    return safeWrite(STORAGE.draft, JSON.stringify(state));
  }

  function scheduleAutosave() {
    window.clearTimeout(autosaveTimer);
    autosaveTimer = window.setTimeout(saveDraftNow, 250);
  }

  /* ------------------------------------------------------------------ */
  /* Draft construction and loading                                     */
  /* ------------------------------------------------------------------ */

  function makeDraft(type) {
    const t = isType(type) ? type : 'invoice';
    const issue = todayISO();
    const draft = sanitizeCore({
      type: t,
      currency: 'CAD',
      number: '',
      numberIsAuto: true,
      issueDate: issue,
      dueDate: t === 'invoice' ? addDaysISO(issue, 14) : '',
      paidDate: t === 'receipt' ? issue : '',
      validUntil: t === 'quote' ? addDaysISO(issue, 30) : '',
      paymentMethod: 'Interac e-Transfer',
      taxPreset: 'gst',
      taxes: presetTaxes('gst'),
      items: [makeItem()],
      notes: '',
      terms: DEFAULT_TERMS[t]
    });
    draft.number = peekNextNumber(t);
    draft.numberIsAuto = true;
    return draft;
  }

  function draftFromRaw(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const draft = sanitizeCore(raw);
    draft.id = sanitizeId(raw.id) || null;
    if (!draft.number.trim()) {
      draft.number = peekNextNumber(draft.type);
      draft.numberIsAuto = true;
    }
    return draft;
  }

  function draftFromSaved(doc) {
    const draft = sanitizeCore(doc);
    draft.id = doc.id;
    return draft;
  }

  function loadData() {
    let notice = '';
    const docsRes = readStoredJSON(STORAGE.docs);
    const draftRes = readStoredJSON(STORAGE.draft);
    const countersRes = readStoredJSON(STORAGE.counters);
    const storageBlocked = !docsRes.ok && !draftRes.ok && !countersRes.ok && docsRes.storageError;

    if (docsRes.ok) {
      if (docsRes.value === null) {
        savedDocs = [];
      } else if (Array.isArray(docsRes.value)) {
        savedDocs = normalizeSavedList(docsRes.value);
      } else {
        savedDocs = [];
        notice = 'Saved documents could not be read and were reset. Import a backup if you have one.';
      }
    } else {
      savedDocs = [];
      if (docsRes.corrupted) notice = 'Saved documents could not be read and were reset. Import a backup if you have one.';
    }

    counters = countersRes.ok ? sanitizeCounters(countersRes.value) : { invoice: 0, receipt: 0, quote: 0 };
    syncCounters();

    let draft = null;
    if (draftRes.ok && draftRes.value !== null) {
      draft = draftFromRaw(draftRes.value);
      if (!draft) notice = 'The current draft could not be read and was reset. Saved documents are unchanged.';
    } else if (!draftRes.ok && draftRes.corrupted) {
      notice = 'The current draft could not be read and was reset. Saved documents are unchanged.';
    }

    if (draft && draft.id && !savedDocs.some(function (doc) { return doc.id === draft.id; })) {
      draft.id = null;
    }

    state = draft || makeDraft('invoice');

    if (storageBlocked) {
      showStorageWarning('This browser is blocking local storage. Your document still works, but it will be lost on refresh. Use Export JSON to keep a backup.');
      lastStorageToastAt = Date.now();
    }
    if (notice) toast(notice, true, 6500);
  }

  /* ------------------------------------------------------------------ */
  /* Toast                                                              */
  /* ------------------------------------------------------------------ */

  function toast(message, isError, duration) {
    const node = $('toast');
    if (!node) return;
    node.textContent = message;
    node.classList.toggle('is-error', Boolean(isError));
    node.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      node.classList.remove('is-visible');
    }, typeof duration === 'number' ? duration : 3600);
  }

  /* ------------------------------------------------------------------ */
  /* Preview rendering (DOM API only, no innerHTML)                     */
  /* ------------------------------------------------------------------ */

  function appendText(parent, tag, className, value, placeholderText, max) {
    const text = value === null || value === undefined ? '' : String(value).trim();
    const node = el(tag, className, text || placeholderText);
    if (!text && placeholderText) node.classList.add('is-placeholder');
    if (max && node.textContent.length > max) node.textContent = node.textContent.slice(0, max);
    parent.appendChild(node);
    return node;
  }

  function buildMetaItem(label, value, placeholderText) {
    const wrap = el('div', 'doc-meta-item');
    wrap.appendChild(el('dt', 'doc-meta-label', label));
    const dd = el('dd', 'doc-meta-value', value || placeholderText || '—');
    if (!value) dd.classList.add('is-placeholder');
    wrap.appendChild(dd);
    return wrap;
  }

  function renderPreview() {
    const container = $('doc-preview');
    if (!container || !state) return;

    const typeInfo = TYPES[state.type];
    const totals = computeTotals(state);
    const currency = safeCurrency(state.currency);

    const sheet = el('article', 'doc-sheet');
    sheet.setAttribute('aria-label', typeInfo.title + ' preview ' + (state.number.trim() || 'draft'));

    /* Header: From block + document type */
    const header = el('header', 'doc-header');

    const fromBlock = el('section', 'doc-party doc-from');
    fromBlock.setAttribute('aria-label', 'From');
    fromBlock.appendChild(el('p', 'doc-label', 'From'));

    const businessWrap = el('div', 'doc-business');
    if (state.business.logo) {
      const logo = document.createElement('img');
      logo.className = 'doc-logo';
      logo.src = state.business.logo;
      logo.alt = '';
      businessWrap.appendChild(logo);
    }
    const businessText = el('div', 'doc-business-text');
    appendText(businessText, 'h1', 'doc-business-name', state.business.name, 'Your business name', LIMITS.name);

    const contact = el('div', 'doc-contact');
    const contactLines = [];
    const bizEmail = state.business.email.trim();
    const bizPhone = state.business.phone.trim();
    const bizAddress = state.business.address.trim();
    const bizTax = state.business.taxNumber.trim();
    if (bizEmail) contactLines.push(bizEmail);
    if (bizPhone) contactLines.push(bizPhone);
    if (bizAddress) contactLines.push(bizAddress);
    if (bizTax) contactLines.push('Business / tax no.: ' + bizTax);
    if (contactLines.length > 0) {
      contact.appendChild(el('span', '', contactLines.join('\n')));
    } else {
      contact.appendChild(el('span', 'is-placeholder', 'Add your email, phone or address'));
    }
    businessText.appendChild(contact);
    businessWrap.appendChild(businessText);
    fromBlock.appendChild(businessWrap);

    const titleBlock = el('div', 'doc-title-block');
    titleBlock.appendChild(el('span', 'doc-type-label', typeInfo.title));
    titleBlock.appendChild(el('span', 'doc-number', state.number.trim() || 'Draft'));
    if (typeInfo.badge) {
      titleBlock.appendChild(el('span', 'doc-badge' + (state.type === 'quote' ? ' is-estimate' : ''), typeInfo.badge));
    }

    header.appendChild(fromBlock);
    header.appendChild(titleBlock);
    sheet.appendChild(header);

    /* Prepared for block + metadata table */
    const parties = el('div', 'doc-parties');

    const toBlock = el('section', 'doc-party doc-to');
    toBlock.setAttribute('aria-label', 'Prepared for');
    toBlock.appendChild(el('p', 'doc-label', 'Prepared for'));
    appendText(toBlock, 'p', 'doc-party-name', state.client.name, 'Client name', LIMITS.name);
    const clientLines = [];
    if (state.client.email.trim()) clientLines.push(state.client.email.trim());
    if (state.client.address.trim()) clientLines.push(state.client.address.trim());
    if (clientLines.length > 0) {
      toBlock.appendChild(el('p', 'doc-party-line', clientLines.join('\n')));
    } else {
      toBlock.appendChild(el('p', 'doc-party-line is-placeholder', 'Client email and address'));
    }
    parties.appendChild(toBlock);

    const meta = el('dl', 'doc-meta');
    meta.appendChild(buildMetaItem('Issue date', formatDate(state.issueDate), 'Not set'));
    const typeDate = formatDate(state[typeInfo.dateKey]);
    meta.appendChild(buildMetaItem(typeInfo.dateLabel, typeDate, 'Not set'));
    if (state.type === 'receipt') {
      meta.appendChild(buildMetaItem('Payment method', state.paymentMethod.trim(), 'Not specified'));
    }
    meta.appendChild(buildMetaItem('Currency', currency));
    parties.appendChild(meta);
    sheet.appendChild(parties);

    /* Items table */
    const table = el('table', 'doc-items');
    const colgroup = document.createElement('colgroup');
    ['col-desc', 'col-qty', 'col-rate', 'col-amount'].forEach(function (cls) {
      const col = document.createElement('col');
      col.className = cls;
      colgroup.appendChild(col);
    });
    table.appendChild(colgroup);

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    [['Description', ''], ['Qty', 'doc-num'], ['Rate', 'doc-num'], ['Amount', 'doc-num']].forEach(function (cell) {
      const th = document.createElement('th');
      th.scope = 'col';
      if (cell[1]) th.className = cell[1];
      th.textContent = cell[0];
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    let visibleItems = 0;
    state.items.forEach(function (item, index) {
      const lineCents = totals.lineTotals[index] || 0;
      const hasDescription = Boolean(item.description.trim());
      if (!hasDescription && lineCents === 0) return;
      visibleItems += 1;

      const row = document.createElement('tr');
      row.appendChild(el('td', 'doc-item-desc', hasDescription ? item.description.trim() : 'Item'));
      row.appendChild(el('td', 'doc-num', formatQuantity(item.quantity)));
      row.appendChild(el('td', 'doc-num', formatMoney(Math.round(clamp(item.rate, 0, MAX_RATE) * 100), currency)));
      row.appendChild(el('td', 'doc-num', formatMoney(lineCents, currency)));
      tbody.appendChild(row);
    });

    if (visibleItems === 0) {
      const emptyRow = document.createElement('tr');
      const cell = el('td', 'doc-empty-cell', 'Line items will appear here as you add them.');
      cell.colSpan = 4;
      emptyRow.appendChild(cell);
      tbody.appendChild(emptyRow);
    }

    table.appendChild(tbody);
    sheet.appendChild(table);

    /* Notes and totals */
    const bottom = el('div', 'doc-bottom');
    const notes = el('div', 'doc-notes');
    let noteBlocks = 0;

    if (state.notes.trim()) {
      const block = el('div', 'doc-note-block');
      block.appendChild(el('p', 'doc-note-title', 'Notes'));
      block.appendChild(el('p', 'doc-note-text', state.notes.trim()));
      notes.appendChild(block);
      noteBlocks += 1;
    }
    if (state.type !== 'receipt' && state.terms.trim()) {
      const block = el('div', 'doc-note-block');
      block.appendChild(el('p', 'doc-note-title', state.type === 'quote' ? 'Terms' : 'Payment terms'));
      block.appendChild(el('p', 'doc-note-text', state.terms.trim()));
      notes.appendChild(block);
      noteBlocks += 1;
    }
    if (noteBlocks > 0) bottom.appendChild(notes);

    const totalsWrap = el('div', 'doc-totals');

    function addTotalRow(label, value, isFinal) {
      const row = el('div', 'doc-total-row' + (isFinal ? ' doc-total-final' : ''));
      row.appendChild(el('span', '', label));
      row.appendChild(el('span', '', value));
      totalsWrap.appendChild(row);
    }

    addTotalRow('Subtotal', formatMoney(totals.subtotalCents, currency));

    if (totals.discountCents > 0) {
      let discountLabel = 'Discount';
      if (state.discount.mode === 'percent') discountLabel = 'Discount (' + formatRateValue(state.discount.value) + '%)';
      addTotalRow(discountLabel, '\u2212' + formatMoney(totals.discountCents, currency));
    }

    state.taxes.forEach(function (tax, index) {
      const rate = clamp(parseNumberInput(tax.rate), 0, 100);
      if (rate <= 0) return;
      const label = tax.label.trim() || ('Tax ' + (index + 1));
      addTotalRow(label + ' (' + formatRateValue(rate) + '%)', formatMoney(totals.taxCents[index] || 0, currency));
    });

    addTotalRow(typeInfo.totalLabel, formatMoney(totals.totalCents, currency), true);
    bottom.appendChild(totalsWrap);
    sheet.appendChild(bottom);

    /* Footer */
    const footer = el('footer', 'doc-footer');
    footer.appendChild(el('p', 'doc-footer-text', 'Generated with NorthInvoice \u2014 free and private'));
    sheet.appendChild(footer);

    clearNode(container);
    container.appendChild(sheet);
  }

  /* ------------------------------------------------------------------ */
  /* Editor rendering                                                   */
  /* ------------------------------------------------------------------ */

  function fillSelect(select, options) {
    clearNode(select);
    options.forEach(function (option) {
      const opt = document.createElement('option');
      opt.value = option.value;
      opt.textContent = option.label;
      select.appendChild(opt);
    });
  }

  function populateSelects() {
    const currencySelect = $('currency');
    if (currencySelect) {
      fillSelect(currencySelect, CURRENCIES.map(function (code) {
        return { value: code, label: code + ' \u2014 ' + (CURRENCY_NAMES[code] || code) };
      }));
    }
    const presetSelect = $('tax-preset');
    if (presetSelect) {
      fillSelect(presetSelect, Object.keys(TAX_PRESETS).map(function (key) {
        return { value: key, label: TAX_PRESETS[key].label || key };
      }));
    }
  }

  function updateTypeUI() {
    const type = state.type;
    document.querySelectorAll('.type-btn').forEach(function (btn) {
      const active = btn.dataset.docType === type;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-date-for]').forEach(function (node) {
      node.hidden = node.dataset.dateFor !== type;
    });
    const paymentField = $('payment-method-field');
    if (paymentField) paymentField.hidden = type !== 'receipt';
    const termsField = $('terms-field');
    if (termsField) termsField.hidden = type === 'receipt';
    const termsLabel = $('terms-label');
    if (termsLabel) termsLabel.textContent = type === 'quote' ? 'Terms' : 'Payment terms';
  }

  function updateCurrencyPrefixes() {
    const symbol = currencySymbol(state.currency);
    document.querySelectorAll('.currency-prefix').forEach(function (node) {
      node.textContent = symbol;
    });
  }

  function updateDiscountLabel() {
    const label = $('discount-value-label');
    if (!label) return;
    if (state.discount.mode === 'percent') label.textContent = 'Discount percent (%)';
    else if (state.discount.mode === 'fixed') label.textContent = 'Discount amount (' + state.currency + ')';
    else label.textContent = 'Discount value';
  }

  function syncTaxInputs() {
    $('tax-preset').value = state.taxPreset;
    $('tax1-label').value = state.taxes[0].label;
    $('tax1-rate').value = String(state.taxes[0].rate);
    $('tax2-label').value = state.taxes[1].label;
    $('tax2-rate').value = String(state.taxes[1].rate);
  }

  function updateLogoUI() {
    const thumb = $('logo-thumb');
    const removeBtn = $('remove-logo-btn');
    if (!thumb || !removeBtn) return;
    clearNode(thumb);
    if (state.business.logo) {
      const img = document.createElement('img');
      img.src = state.business.logo;
      img.alt = '';
      thumb.appendChild(img);
      removeBtn.hidden = false;
    } else {
      thumb.appendChild(el('span', '', 'No logo'));
      removeBtn.hidden = true;
    }
  }

  function buildItemRow(item, index) {
    const row = el('div', 'item-row');
    row.dataset.index = String(index);

    const top = el('div', 'item-row-top');

    const descField = el('div', 'item-field item-desc');
    const descId = 'item-desc-' + index;
    const descLabel = el('label', 'sr-only', 'Description for line item ' + (index + 1));
    descLabel.htmlFor = descId;
    const descInput = document.createElement('input');
    descInput.type = 'text';
    descInput.id = descId;
    descInput.maxLength = LIMITS.description;
    descInput.placeholder = 'Description of work or product';
    descInput.autocomplete = 'off';
    descInput.value = item.description;
    descInput.addEventListener('input', function () {
      item.description = descInput.value;
      afterEdit();
    });
    descField.appendChild(descLabel);
    descField.appendChild(descInput);
    top.appendChild(descField);

    const removeBtn = el('button', 'remove-item');
    removeBtn.type = 'button';
    removeBtn.disabled = state.items.length <= 1;
    removeBtn.title = state.items.length <= 1 ? 'At least one line item is needed' : 'Remove line item';
    removeBtn.setAttribute('aria-label', 'Remove line item ' + (index + 1));
    const removeIcon = el('span', '', '\u00d7');
    removeIcon.setAttribute('aria-hidden', 'true');
    removeBtn.appendChild(removeIcon);
    removeBtn.appendChild(el('span', 'remove-text', 'Remove'));
    removeBtn.addEventListener('click', function () {
      removeItem(index);
    });
    top.appendChild(removeBtn);
    row.appendChild(top);

    const bottom = el('div', 'item-row-bottom');

    /* Quantity */
    const qtyField = el('div', 'item-field item-qty');
    const qtyId = 'item-qty-' + index;
    const qtyLabel = el('label', 'item-mobile-label', 'Qty');
    qtyLabel.htmlFor = qtyId;
    const qtyInput = document.createElement('input');
    qtyInput.type = 'number';
    qtyInput.id = qtyId;
    qtyInput.min = '0';
    qtyInput.max = String(MAX_QUANTITY);
    qtyInput.step = 'any';
    qtyInput.inputMode = 'decimal';
    qtyInput.value = String(item.quantity);
    qtyInput.addEventListener('input', function () {
      item.quantity = clampInput(qtyInput.value, 0, MAX_QUANTITY);
      afterEdit();
    });
    qtyInput.addEventListener('blur', function () {
      qtyInput.value = String(item.quantity);
    });
    qtyField.appendChild(qtyLabel);
    qtyField.appendChild(qtyInput);
    bottom.appendChild(qtyField);

    /* Rate */
    const rateField = el('div', 'item-field item-rate');
    const rateId = 'item-rate-' + index;
    const rateLabel = el('label', 'item-mobile-label', 'Rate');
    rateLabel.htmlFor = rateId;
    const moneyWrap = el('div', 'money-input');
    const prefix = el('span', 'currency-prefix', currencySymbol(state.currency));
    prefix.setAttribute('aria-hidden', 'true');
    const rateInput = document.createElement('input');
    rateInput.type = 'number';
    rateInput.id = rateId;
    rateInput.min = '0';
    rateInput.max = String(MAX_RATE);
    rateInput.step = 'any';
    rateInput.inputMode = 'decimal';
    rateInput.placeholder = '0.00';
    rateInput.value = item.rate === 0 ? '' : String(item.rate);
    rateInput.addEventListener('input', function () {
      item.rate = clampInput(rateInput.value, 0, MAX_RATE);
      afterEdit();
    });
    rateInput.addEventListener('blur', function () {
      rateInput.value = item.rate === 0 ? '' : String(item.rate);
    });
    moneyWrap.appendChild(prefix);
    moneyWrap.appendChild(rateInput);
    rateField.appendChild(rateLabel);
    rateField.appendChild(moneyWrap);
    bottom.appendChild(rateField);

    /* Taxable */
    const taxableField = el('div', 'item-field item-taxable');
    const taxLabel = el('label', 'checkbox-label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = item.taxable !== false;
    checkbox.setAttribute('aria-label', 'Taxable: line item ' + (index + 1));
    checkbox.addEventListener('change', function () {
      item.taxable = checkbox.checked;
      afterEdit();
    });
    taxLabel.appendChild(checkbox);
    taxLabel.appendChild(el('span', '', 'Taxable'));
    taxableField.appendChild(taxLabel);
    bottom.appendChild(taxableField);

    /* Amount */
    const amountField = el('div', 'item-field item-amount');
    const amountId = 'item-amount-' + index;
    const amountLabel = el('span', 'item-mobile-label', 'Amount');
    amountLabel.id = amountId + '-label';
    const amountOutput = el('output', 'line-amount', formatMoney(lineTotalCents(item), state.currency));
    amountOutput.id = amountId;
    amountOutput.setAttribute('aria-labelledby', amountLabel.id);
    amountField.appendChild(amountLabel);
    amountField.appendChild(amountOutput);
    bottom.appendChild(amountField);

    row.appendChild(bottom);
    return row;
  }

  function updateAllLineAmounts() {
    const outputs = document.querySelectorAll('#items-list .line-amount');
    state.items.forEach(function (item, index) {
      if (outputs[index]) outputs[index].textContent = formatMoney(lineTotalCents(item), state.currency);
    });
  }

  function renderItemsEditor() {
    const list = $('items-list');
    if (!list) return;
    clearNode(list);
    state.items.forEach(function (item, index) {
      list.appendChild(buildItemRow(item, index));
    });
    updateAllLineAmounts();
    const addBtn = $('add-item-btn');
    if (addBtn) addBtn.disabled = state.items.length >= MAX_ITEMS;
  }

  function renderEditor() {
    updateTypeUI();

    $('doc-number').value = state.number;
    $('currency').value = state.currency;
    $('issue-date').value = state.issueDate || '';
    $('due-date').value = state.dueDate || '';
    $('paid-date').value = state.paidDate || '';
    $('valid-until').value = state.validUntil || '';
    $('payment-method').value = state.paymentMethod || '';

    $('business-name').value = state.business.name;
    $('business-email').value = state.business.email;
    $('business-phone').value = state.business.phone;
    $('business-address').value = state.business.address;
    $('business-tax-number').value = state.business.taxNumber;

    $('client-name').value = state.client.name;
    $('client-email').value = state.client.email;
    $('client-address').value = state.client.address;

    $('discount-mode').value = state.discount.mode;
    $('discount-value').value = state.discount.mode === 'none' ? '' : numberToInput(state.discount.value);
    $('discount-value-wrap').hidden = state.discount.mode === 'none';

    updateDiscountLabel();
    syncTaxInputs();

    $('notes').value = state.notes;
    $('terms').value = state.terms;

    updateLogoUI();
    updateCurrencyPrefixes();
    renderItemsEditor();
  }

  function renderAll() {
    renderEditor();
    renderPreview();
    refreshSavedList();
  }

  function afterEdit() {
    renderPreview();
    updateAllLineAmounts();
    scheduleAutosave();
  }

  /* ------------------------------------------------------------------ */
  /* Saved documents list                                               */
  /* ------------------------------------------------------------------ */

  function refreshSavedList() {
    const list = $('saved-list');
    if (!list) return;
    clearNode(list);

    const countNode = $('saved-count');
    if (countNode) countNode.textContent = String(savedDocs.length);

    if (savedDocs.length === 0) {
      list.appendChild(el('p', 'saved-empty', 'No saved documents yet. Fill in the form and select Save.'));
      return;
    }

    const sorted = savedDocs.slice().sort(function (a, b) {
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

    sorted.forEach(function (doc) {
      const item = el('div', 'saved-item' + (doc.id === state.id ? ' is-current' : ''));

      const top = el('div', 'saved-item-top');
      const name = doc.client.name.trim() || doc.business.name.trim() || 'Untitled';
      top.appendChild(el('span', 'saved-title', (doc.number || 'Draft') + ' \u00b7 ' + name));
      const totals = computeTotals(doc);
      top.appendChild(el('span', 'saved-total', formatMoney(totals.totalCents, doc.currency)));
      item.appendChild(top);

      const sub = el('div', 'saved-sub');
      if (doc.id === state.id) sub.appendChild(el('span', 'saved-tag', 'Editing'));
      sub.appendChild(el('span', '', TYPES[doc.type].title));
      const updatedLabel = formatShortDate(doc.updatedAt);
      if (updatedLabel) sub.appendChild(el('span', '', 'Updated ' + updatedLabel));
      item.appendChild(sub);

      const actions = el('div', 'saved-actions');

      const loadBtn = el('button', 'link-btn', 'Load');
      loadBtn.type = 'button';
      loadBtn.setAttribute('aria-label', 'Load ' + doc.number);
      loadBtn.addEventListener('click', function () { loadDoc(doc.id); });
      actions.appendChild(loadBtn);

      const dupBtn = el('button', 'link-btn', 'Duplicate');
      dupBtn.type = 'button';
      dupBtn.setAttribute('aria-label', 'Duplicate ' + doc.number);
      dupBtn.addEventListener('click', function () { duplicateDoc(doc.id); });
      actions.appendChild(dupBtn);

      const delBtn = el('button', 'link-btn link-danger', 'Delete');
      delBtn.type = 'button';
      delBtn.setAttribute('aria-label', 'Delete ' + doc.number);
      delBtn.addEventListener('click', function () { deleteDoc(doc.id); });
      actions.appendChild(delBtn);

      item.appendChild(actions);
      list.appendChild(item);
    });
  }

  function hasMeaningfulContent() {
    if (!state) return false;
    if (state.business.name.trim() || state.business.email.trim() || state.business.logo) return true;
    if (state.client.name.trim() || state.notes.trim()) return true;
    return state.items.some(function (item) {
      return item.description.trim() !== '' || lineTotalCents(item) > 0;
    });
  }

  function coreFingerprint(doc) {
    return JSON.stringify(sanitizeCore(doc));
  }

  function draftHasUnsavedChanges() {
    if (!hasMeaningfulContent()) return false;
    if (state.id) {
      const saved = savedDocs.find(function (doc) { return doc.id === state.id; });
      if (saved && coreFingerprint(saved) === coreFingerprint(state)) return false;
    }
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Document actions                                                   */
  /* ------------------------------------------------------------------ */

  function setDocType(nextType) {
    if (!isType(nextType) || nextType === state.type) return;
    const previous = state.type;
    const issue = state.issueDate || todayISO();
    state.issueDate = issue;
    state.type = nextType;

    if (state.numberIsAuto) state.number = peekNextNumber(nextType);

    const typeInfo = TYPES[nextType];
    const dateKey = typeInfo.dateKey;
    if (!state[dateKey]) {
      state[dateKey] = nextType === 'receipt' ? issue : addDaysISO(issue, typeInfo.dateOffset);
    }
    if (!state.terms || state.terms === DEFAULT_TERMS[previous]) {
      state.terms = DEFAULT_TERMS[nextType];
    }

    renderEditor();
    renderPreview();
    scheduleAutosave();
  }

  function handleNew() {
    if (draftHasUnsavedChanges()) {
      const ok = window.confirm('Start a new document? Unsaved changes in the current draft will be replaced. Saved documents are not changed.');
      if (!ok) return;
    }
    state = makeDraft(state ? state.type : 'invoice');
    renderAll();
    saveDraftNow();
    toast('Started a new ' + TYPES[state.type].title.toLowerCase() + '.');
  }

  function handleSave() {
    if (!state) return;
    state.number = state.number.trim();
    if (!state.number) {
      state.number = peekNextNumber(state.type);
      state.numberIsAuto = true;
    }
    $('doc-number').value = state.number;

    const existing = state.id ? savedDocs.find(function (doc) { return doc.id === state.id; }) : null;
    if (!existing && savedDocs.length >= MAX_SAVED_DOCS) {
      toast('Saved documents limit reached (' + MAX_SAVED_DOCS + '). Delete one first.', true);
      return;
    }

    const now = new Date().toISOString();
    const core = sanitizeCore(state);
    const doc = Object.assign({}, core, {
      id: existing ? existing.id : makeId('doc'),
      createdAt: existing && existing.createdAt ? existing.createdAt : now,
      updatedAt: now
    });

    const nextDocs = savedDocs.filter(function (item) { return item.id !== doc.id; }).concat(doc);
    if (!safeWrite(STORAGE.docs, JSON.stringify(nextDocs))) return;

    savedDocs = nextDocs;
    state.id = doc.id;
    state.number = doc.number;
    state.numberIsAuto = doc.numberIsAuto;
    $('doc-number').value = state.number;

    registerNumber(doc);
    saveDraftNow();
    refreshSavedList();
    toast((existing ? 'Saved ' : 'Saved new document ') + doc.number + '.');
  }

  function loadDoc(id) {
    const doc = savedDocs.find(function (item) { return item.id === id; });
    if (!doc) return;
    if (draftHasUnsavedChanges()) {
      const ok = window.confirm('Load ' + doc.number + '? Unsaved changes in the current draft will be replaced.');
      if (!ok) return;
    }
    state = draftFromSaved(doc);
    renderAll();
    saveDraftNow();
    toast('Loaded ' + doc.number + '.');
  }

  function duplicateDoc(id) {
    const source = savedDocs.find(function (item) { return item.id === id; });
    if (!source) return;
    if (savedDocs.length >= MAX_SAVED_DOCS) {
      toast('Saved documents limit reached (' + MAX_SAVED_DOCS + '). Delete one first.', true);
      return;
    }

    const now = new Date().toISOString();
    const copy = sanitizeCore(source);
    copy.id = makeId('doc');
    copy.numberIsAuto = true;
    copy.number = peekNextNumber(copy.type);

    const issue = todayISO();
    const info = TYPES[copy.type];
    copy.issueDate = issue;
    copy.dueDate = copy.type === 'invoice' ? addDaysISO(issue, info.dateOffset) : '';
    copy.paidDate = copy.type === 'receipt' ? issue : '';
    copy.validUntil = copy.type === 'quote' ? addDaysISO(issue, info.dateOffset) : '';
    copy.createdAt = now;
    copy.updatedAt = now;

    const nextDocs = savedDocs.concat(copy);
    if (!safeWrite(STORAGE.docs, JSON.stringify(nextDocs))) return;

    savedDocs = nextDocs;
    registerNumber(copy);
    state = draftFromSaved(copy);
    renderAll();
    saveDraftNow();
    toast('Duplicated as ' + copy.number + '.');
  }

  function deleteDoc(id) {
    const doc = savedDocs.find(function (item) { return item.id === id; });
    if (!doc) return;
    const ok = window.confirm('Delete ' + doc.number + '? This cannot be undone.');
    if (!ok) return;

    const nextDocs = savedDocs.filter(function (item) { return item.id !== id; });
    if (!safeWrite(STORAGE.docs, JSON.stringify(nextDocs))) return;

    savedDocs = nextDocs;
    if (state.id === id) {
      state.id = null;
      saveDraftNow();
    }
    refreshSavedList();
    toast('Deleted ' + doc.number + '.');
  }

  function handleClearAll() {
    const ok = window.confirm('Clear all NorthInvoice data from this browser? This removes all saved documents and the current draft. It cannot be undone.');
    if (!ok) return;

    const removed = [STORAGE.docs, STORAGE.draft, STORAGE.counters].every(function (key) {
      return safeRemove(key);
    });
    savedDocs = [];
    counters = { invoice: 0, receipt: 0, quote: 0 };
    state = makeDraft('invoice');
    lastStorageToastAt = 0;
    renderAll();
    if (removed) {
      saveDraftNow();
      toast('All local NorthInvoice data cleared.');
    } else {
      toast('Cleared in this session, but the browser blocked removing saved data. Clear site data in your browser settings.', true, 6500);
    }
  }

  function addItem() {
    if (state.items.length >= MAX_ITEMS) {
      toast('You can add up to ' + MAX_ITEMS + ' line items.', true);
      return;
    }
    state.items.push(makeItem());
    renderItemsEditor();
    const descInputs = $('items-list').querySelectorAll('.item-desc input');
    if (descInputs.length > 0) descInputs[descInputs.length - 1].focus();
    afterEdit();
  }

  function removeItem(index) {
    if (state.items.length <= 1) return;
    state.items.splice(index, 1);
    renderItemsEditor();
    afterEdit();
    const rows = $('items-list').querySelectorAll('.item-row');
    const target = rows[Math.min(index, rows.length - 1)];
    if (target) {
      const removeBtn = target.querySelector('.remove-item');
      if (removeBtn && !removeBtn.disabled) removeBtn.focus();
      else {
        const input = target.querySelector('.item-desc input');
        if (input) input.focus();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Logo upload                                                        */
  /* ------------------------------------------------------------------ */

  function resizeLogo(file) {
    return new Promise(function (resolve, reject) {
      if (LOGO_TYPES.indexOf(file.type) === -1) {
        reject(new Error('Use a PNG, JPG or WebP logo.'));
        return;
      }
      if (file.size > 5 * 1024 * 1024) {
        reject(new Error('Choose a logo image under 5 MB.'));
        return;
      }
      const reader = new FileReader();
      reader.onerror = function () {
        reject(new Error('Could not read that image.'));
      };
      reader.onload = function () {
        const img = new Image();
        img.onerror = function () {
          reject(new Error('That image could not be opened.'));
        };
        img.onload = function () {
          try {
            const maxW = 420;
            const maxH = 200;
            const sourceW = img.naturalWidth || img.width;
            const sourceH = img.naturalHeight || img.height;
            if (!sourceW || !sourceH) {
              reject(new Error('That image has no readable size.'));
              return;
            }
            const scale = Math.min(1, maxW / sourceW, maxH / sourceH);
            const width = Math.max(1, Math.round(sourceW * scale));
            const height = Math.max(1, Math.round(sourceH * scale));
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              reject(new Error('This browser could not process the image. Try a smaller logo.'));
              return;
            }
            ctx.drawImage(img, 0, 0, width, height);
            let out = canvas.toDataURL('image/png');
            if (out.length > 520000) out = canvas.toDataURL('image/jpeg', 0.85);
            if (out.length > MAX_LOGO_CHARS) {
              reject(new Error('That logo is too detailed to store. Try a simpler or smaller image.'));
              return;
            }
            if (!sanitizeLogo(out)) {
              reject(new Error('Could not convert that image.'));
              return;
            }
            resolve(out);
          } catch (err) {
            reject(new Error('Could not process that image.'));
          }
        };
        img.src = String(reader.result || '');
      };
      reader.readAsDataURL(file);
    });
  }

  function handleLogoChange(event) {
    const input = event.target;
    const file = input.files && input.files[0];
    if (!file) return;
    resizeLogo(file).then(function (dataUrl) {
      state.business.logo = dataUrl;
      input.value = '';
      updateLogoUI();
      afterEdit();
      toast('Logo added.');
    }).catch(function (err) {
      input.value = '';
      toast(err && err.message ? err.message : 'Could not use that image.', true);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Backup and restore                                                 */
  /* ------------------------------------------------------------------ */

  function handleExport() {
    if (!state) return;
    saveDraftNow();
    const backup = {
      app: 'NorthInvoice',
      version: 1,
      exportedAt: new Date().toISOString(),
      draft: Object.assign({}, sanitizeCore(state), { id: state.id || null }),
      documents: savedDocs.map(function (doc) {
        return Object.assign({}, sanitizeCore(doc), {
          id: doc.id,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt
        });
      }),
      counters: { invoice: counters.invoice, receipt: counters.receipt, quote: counters.quote }
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'northinvoice-backup-' + todayISO() + '.json';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    toast('Backup downloaded: ' + savedDocs.length + ' saved document' + (savedDocs.length === 1 ? '' : 's') + ' and the current draft.');
  }

  function handleImportFile(event) {
    const input = event.target;
    const file = input.files && input.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      toast('That backup file is too large (limit 5 MB).', true);
      input.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onerror = function () {
      input.value = '';
      toast('Could not read that file. Nothing was changed.', true);
    };
    reader.onload = function () {
      input.value = '';
      importText(String(reader.result || ''));
    };
    reader.readAsText(file);
  }

  function importText(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      toast('That file is not valid JSON. Nothing was changed.', true);
      return;
    }

    if (data && data.app === 'NorthInvoice' && data.version === 1 && Array.isArray(data.documents) && data.draft && typeof data.draft === 'object' && !Array.isArray(data.draft)) {
      const importedDocs = normalizeSavedList(data.documents);
      const importedDraft = draftFromRaw(data.draft);
      if (!importedDraft) {
        toast('This backup has no readable current draft. Nothing was changed.', true);
        return;
      }
      const ok = window.confirm('Import this NorthInvoice backup? It adds ' + importedDocs.length + ' saved document' + (importedDocs.length === 1 ? '' : 's') + ' (matching entries are replaced) and replaces the current draft.');
      if (!ok) return;

      const mergedMap = new Map();
      savedDocs.forEach(function (doc) { mergedMap.set(doc.id, doc); });
      importedDocs.forEach(function (doc) { mergedMap.set(doc.id, doc); });
      const mergedDocs = Array.from(mergedMap.values()).slice(0, MAX_SAVED_DOCS);

      const mergedCounters = Object.assign({}, counters);
      const importedCounters = sanitizeCounters(data.counters);
      TYPE_KEYS.forEach(function (type) {
        mergedCounters[type] = Math.max(Number(mergedCounters[type]) || 0, Number(importedCounters[type]) || 0);
      });

      if (!safeWrite(STORAGE.docs, JSON.stringify(mergedDocs))) return;

      savedDocs = mergedDocs;
      counters = mergedCounters;
      syncCounters();
      safeWrite(STORAGE.counters, JSON.stringify(counters));

      const draft = importedDraft;
      if (draft.id && !savedDocs.some(function (doc) { return doc.id === draft.id; })) draft.id = null;
      state = draft;

      renderAll();
      saveDraftNow();
      toast('Backup imported: ' + importedDocs.length + ' saved document' + (importedDocs.length === 1 ? '' : 's') + ' restored.');
      return;
    }

    if (data && typeof data === 'object' && !Array.isArray(data) && isType(data.type) && Array.isArray(data.items)) {
      const ok = window.confirm('Import this document as the current draft? Your current draft will be replaced. Saved documents are not changed.');
      if (!ok) return;
      const draft = sanitizeCore(data);
      draft.id = null;
      draft.numberIsAuto = false;
      const usedNumbers = new Set(savedDocs.map(function (doc) { return String(doc.number || '').trim(); }));
      if (!draft.number.trim() || usedNumbers.has(draft.number.trim())) {
        draft.number = peekNextNumber(draft.type);
        draft.numberIsAuto = true;
      }
      state = draft;
      renderAll();
      saveDraftNow();
      toast('Document imported as the current draft. Select Save to keep it in your saved documents.');
      return;
    }

    toast('This file is not a NorthInvoice backup. Nothing was changed.', true);
  }

  /* ------------------------------------------------------------------ */
  /* Checkout configuration                                             */
  /* ------------------------------------------------------------------ */

  function applyCheckoutConfig() {
    const button = $('pro-checkout');
    const note = $('pro-checkout-note');
    if (!button || !note) return;

    const config = window.NORTHINVOICE_CONFIG && typeof window.NORTHINVOICE_CONFIG === 'object' ? window.NORTHINVOICE_CONFIG : {};
    const raw = typeof config.checkoutUrl === 'string' ? config.checkoutUrl.trim() : '';
    let safeUrl = '';
    if (raw) {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'https:') safeUrl = parsed.href;
      } catch (err) {
        safeUrl = '';
      }
    }

    if (!safeUrl) {
      button.disabled = true;
      button.textContent = 'Checkout opens soon';
      note.textContent = 'Checkout is not connected yet. The free tool is fully usable now.';
      return;
    }

    const link = document.createElement('a');
    link.id = 'pro-checkout';
    link.className = 'btn btn-light btn-block';
    link.href = safeUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Get the Pro Pack \u2014 $19 CAD';
    link.setAttribute('aria-describedby', 'pro-checkout-note');
    button.replaceWith(link);
    note.textContent = 'One-time payment of $19 CAD. Checkout opens in a new tab.';
  }

  /* ------------------------------------------------------------------ */
  /* Print title                                                        */
  /* ------------------------------------------------------------------ */

  function printFileTitle() {
    const who = state.client.name.trim() || state.business.name.trim() || 'document';
    const cleanWho = who.replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    const number = state.number.trim().replace(/[\\/:*?"<>|\r\n]+/g, ' ').slice(0, 40);
    const parts = [TYPES[state.type].title, number, cleanWho].filter(Boolean);
    return parts.join(' - ').slice(0, 90) || 'NorthInvoice document';
  }

  function handleBeforePrint() {
    basePageTitle = basePageTitle || document.title;
    document.title = printFileTitle();
  }

  function handleAfterPrint() {
    if (basePageTitle) document.title = basePageTitle;
  }

  /* ------------------------------------------------------------------ */
  /* Event binding                                                      */
  /* ------------------------------------------------------------------ */

  function bindInput(id, apply) {
    const node = $(id);
    if (!node) return;
    node.addEventListener('input', function () {
      apply(node.value);
      afterEdit();
    });
  }

  function bindChange(id, apply) {
    const node = $(id);
    if (!node) return;
    node.addEventListener('change', function () {
      apply(node.value);
      afterEdit();
    });
  }

  function bindTaxInputs() {
    ['tax1-label', 'tax2-label'].forEach(function (id, index) {
      const node = $(id);
      node.addEventListener('input', function () {
        state.taxes[index].label = node.value.slice(0, LIMITS.taxLabel);
        state.taxPreset = 'custom';
        $('tax-preset').value = 'custom';
        afterEdit();
      });
    });

    ['tax1-rate', 'tax2-rate'].forEach(function (id, index) {
      const node = $(id);
      node.addEventListener('input', function () {
        state.taxes[index].rate = clampInput(node.value, 0, 100);
        state.taxPreset = 'custom';
        $('tax-preset').value = 'custom';
        afterEdit();
      });
      node.addEventListener('blur', function () {
        node.value = String(state.taxes[index].rate);
      });
    });
  }

  function bindEvents() {
    document.querySelectorAll('.type-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        setDocType(btn.dataset.docType);
      });
    });

    $('new-doc-btn').addEventListener('click', handleNew);
    $('save-doc-btn').addEventListener('click', handleSave);
    $('print-btn').addEventListener('click', function () { window.print(); });
    $('add-item-btn').addEventListener('click', addItem);
    $('export-json-btn').addEventListener('click', handleExport);
    $('import-json-btn').addEventListener('click', function () { $('import-file').click(); });
    $('import-file').addEventListener('change', handleImportFile);
    $('clear-all-btn').addEventListener('click', handleClearAll);
    $('logo-input').addEventListener('change', handleLogoChange);
    $('remove-logo-btn').addEventListener('click', function () {
      state.business.logo = '';
      $('logo-input').value = '';
      updateLogoUI();
      afterEdit();
      toast('Logo removed.');
    });
    $('editor-form').addEventListener('submit', function (event) {
      event.preventDefault();
      handleSave();
    });

    bindInput('business-name', function (value) { state.business.name = value.slice(0, LIMITS.name); });
    bindInput('business-email', function (value) { state.business.email = value.slice(0, LIMITS.email); });
    bindInput('business-phone', function (value) { state.business.phone = value.slice(0, LIMITS.phone); });
    bindInput('business-address', function (value) { state.business.address = value.slice(0, LIMITS.address); });
    bindInput('business-tax-number', function (value) { state.business.taxNumber = value.slice(0, LIMITS.taxNumber); });

    bindInput('client-name', function (value) { state.client.name = value.slice(0, LIMITS.name); });
    bindInput('client-email', function (value) { state.client.email = value.slice(0, LIMITS.email); });
    bindInput('client-address', function (value) { state.client.address = value.slice(0, LIMITS.address); });

    const numberInput = $('doc-number');
    numberInput.addEventListener('input', function () {
      state.number = numberInput.value.slice(0, LIMITS.number);
      state.numberIsAuto = false;
      afterEdit();
    });

    bindChange('issue-date', function (value) { state.issueDate = cleanDate(value); });
    bindChange('due-date', function (value) { state.dueDate = cleanDate(value); });
    bindChange('paid-date', function (value) { state.paidDate = cleanDate(value); });
    bindChange('valid-until', function (value) { state.validUntil = cleanDate(value); });
    bindInput('payment-method', function (value) { state.paymentMethod = value.slice(0, LIMITS.paymentMethod); });

    $('currency').addEventListener('change', function (event) {
      state.currency = safeCurrency(event.target.value);
      updateDiscountLabel();
      updateCurrencyPrefixes();
      afterEdit();
    });

    $('discount-mode').addEventListener('change', function (event) {
      const mode = event.target.value === 'percent' || event.target.value === 'fixed' ? event.target.value : 'none';
      state.discount.mode = mode;
      state.discount.value = 0;
      const valueInput = $('discount-value');
      valueInput.value = '';
      $('discount-value-wrap').hidden = mode === 'none';
      updateDiscountLabel();
      afterEdit();
    });

    const discountValue = $('discount-value');
    discountValue.addEventListener('input', function () {
      if (state.discount.mode === 'percent') state.discount.value = clampInput(discountValue.value, 0, 100);
      else if (state.discount.mode === 'fixed') state.discount.value = clampInput(discountValue.value, 0, MAX_RATE);
      else state.discount.value = 0;
      afterEdit();
    });
    discountValue.addEventListener('blur', function () {
      discountValue.value = numberToInput(state.discount.value);
    });

    $('tax-preset').addEventListener('change', function (event) {
      const value = event.target.value;
      if (value === 'custom') {
        state.taxPreset = 'custom';
        afterEdit();
        return;
      }
      if (!Object.prototype.hasOwnProperty.call(TAX_PRESETS, value)) return;
      state.taxPreset = value;
      state.taxes = presetTaxes(value);
      syncTaxInputs();
      afterEdit();
    });
    bindTaxInputs();

    bindInput('notes', function (value) { state.notes = value.slice(0, LIMITS.notes); });
    bindInput('terms', function (value) { state.terms = value.slice(0, LIMITS.terms); });
  }

  /* ------------------------------------------------------------------ */
  /* Start                                                              */
  /* ------------------------------------------------------------------ */

  function init() {
    basePageTitle = document.title;
    populateSelects();
    bindEvents();
    loadData();
    renderAll();
    applyCheckoutConfig();
    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
