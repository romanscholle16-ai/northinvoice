/*
 * NorthInvoice pricing core.
 * Pure integer-cent calculations shared by the browser app and the Node tests.
 * No DOM access and no network access.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.NorthInvoicePricing = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const CURRENCIES = ['CAD', 'USD', 'EUR', 'GBP', 'AUD', 'NZD'];

  /*
   * Presets fill the two editable tax rows. They are starting points only.
   * Users must confirm their own tax obligations with the CRA and their province.
   */
  const TAX_PRESETS = {
    gst: {
      label: 'GST 5% — federal (Alberta, NWT, Nunavut, Yukon)',
      taxes: [{ label: 'GST', rate: 5 }, { label: '', rate: 0 }]
    },
    'hst-on': {
      label: 'HST 13% — Ontario',
      taxes: [{ label: 'HST', rate: 13 }, { label: '', rate: 0 }]
    },
    'hst-atlantic': {
      label: 'HST 15% — NB, NS, PEI, NL',
      taxes: [{ label: 'HST', rate: 15 }, { label: '', rate: 0 }]
    },
    bc: {
      label: 'GST 5% + PST 7% — British Columbia',
      taxes: [{ label: 'GST', rate: 5 }, { label: 'PST', rate: 7 }]
    },
    sk: {
      label: 'GST 5% + PST 6% — Saskatchewan',
      taxes: [{ label: 'GST', rate: 5 }, { label: 'PST', rate: 6 }]
    },
    mb: {
      label: 'GST 5% + RST 7% — Manitoba',
      taxes: [{ label: 'GST', rate: 5 }, { label: 'RST', rate: 7 }]
    },
    qc: {
      label: 'GST 5% + QST 9.975% — Quebec',
      taxes: [{ label: 'GST', rate: 5 }, { label: 'QST', rate: 9.975 }]
    },
    none: {
      label: 'No tax',
      taxes: [{ label: '', rate: 0 }, { label: '', rate: 0 }]
    },
    custom: {
      label: 'Custom tax rates'
    }
  };

  const MAX_QUANTITY = 100000;
  const MAX_RATE = 1000000;
  const MAX_LINE_CENTS = 100000000000; // $1,000,000,000.00
  const MAX_TOTAL_CENTS = 1000000000000; // $10,000,000,000.00

  /**
   * Clamp a number into [min, max]. Non-finite input returns min.
   * @param {*} value
   * @param {number} min
   * @param {number} max
   * @returns {number}
   */
  function clamp(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  /**
   * Multiply two non-negative integers and divide by a third, rounding half up.
   * Uses BigInt when available so that tax rates such as 9.975% round correctly
   * (for example, 9.975% of $100.00 is $9.98, not $9.97).
   * @param {number} a
   * @param {number} b
   * @param {number} c
   * @returns {number}
   */
  function mulDivRound(a, b, c) {
    const ai = Math.round(Number(a) || 0);
    const bi = Math.round(Number(b) || 0);
    const ci = Math.round(Number(c) || 0);
    if (ai <= 0 || bi <= 0 || ci <= 0) return 0;
    if (typeof BigInt === 'function') {
      const den = BigInt(ci);
      const result = (BigInt(ai) * BigInt(bi) + den / 2n) / den;
      const out = Number(result);
      return Number.isFinite(out) ? out : 0;
    }
    return Math.round((ai * bi) / ci);
  }

  /**
   * Percentage of an integer-cent base, rounded to the nearest cent.
   * The percentage is scaled to millionths of a percent before rounding.
   * @param {number} baseCents
   * @param {*} percent 0 to 100
   * @returns {number}
   */
  function percentOfCents(baseCents, percent) {
    const p = clamp(percent, 0, 100);
    const micros = Math.round(p * 1000000);
    return mulDivRound(baseCents, micros, 100000000);
  }

  /**
   * Convert a currency amount (for example 19.99) to integer cents.
   * Negative or invalid amounts become 0.
   * @param {*} value
   * @returns {number}
   */
  function toCents(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    const scaled = Math.round(Number((n * 100).toPrecision(12)));
    if (!Number.isFinite(scaled)) return 0;
    return Math.min(MAX_TOTAL_CENTS, Math.max(0, scaled));
  }

  /**
   * Line total in integer cents. Quantity x unit rate, then rounded once.
   * Quantities are scaled to millionths so fractional hours behave predictably.
   * @param {{quantity?: *, rate?: *, taxable?: *}} item
   * @returns {number}
   */
  function lineTotalCents(item) {
    if (!item || typeof item !== 'object') return 0;
    const quantity = clamp(item.quantity, 0, MAX_QUANTITY);
    const rateCents = toCents(clamp(item.rate, 0, MAX_RATE));
    if (quantity <= 0 || rateCents <= 0) return 0;
    const quantityMicros = Math.round(quantity * 1000000);
    const product = mulDivRound(quantityMicros, rateCents, 1000000);
    if (!Number.isFinite(product) || product <= 0) return 0;
    return Math.min(MAX_LINE_CENTS, product);
  }

  /**
   * Compute all document totals in integer cents.
   *
   * Rules:
   * - Each line total is rounded to cents before summing.
   * - A percentage or fixed discount is capped at the subtotal.
   * - The discount is shared between taxable and non-taxable lines in
   *   proportion to their share of the subtotal.
   * - Each tax applies only to the remaining taxable base. A rate of 0
   *   produces zero tax, even if a label is present.
   * - Totals are never negative and never contain NaN.
   *
   * @param {{items?: Array, discount?: {mode?: string, value?: *}, taxes?: Array}} doc
   * @returns {{lineTotals: number[], subtotalCents: number, discountCents: number, taxableSubtotalCents: number, taxableBaseCents: number, taxCents: number[], totalCents: number}}
   */
  function computeTotals(doc) {
    const d = doc && typeof doc === 'object' ? doc : {};
    const items = Array.isArray(d.items) ? d.items : [];

    const lineTotals = [];
    let subtotalCents = 0;
    let taxableSubtotalCents = 0;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] && typeof items[i] === 'object' ? items[i] : {};
      const line = lineTotalCents(item);
      lineTotals.push(line);
      subtotalCents = Math.min(MAX_TOTAL_CENTS, subtotalCents + line);
      if (item.taxable !== false) {
        taxableSubtotalCents = Math.min(MAX_TOTAL_CENTS, taxableSubtotalCents + line);
      }
    }
    taxableSubtotalCents = Math.min(taxableSubtotalCents, subtotalCents);

    const discount = d.discount && typeof d.discount === 'object' ? d.discount : {};
    const mode = discount.mode === 'percent' || discount.mode === 'fixed' ? discount.mode : 'none';

    let discountCents = 0;
    if (mode === 'percent') {
      discountCents = percentOfCents(subtotalCents, discount.value);
    } else if (mode === 'fixed') {
      discountCents = toCents(clamp(discount.value, 0, MAX_RATE));
    }
    discountCents = clamp(discountCents, 0, subtotalCents);

    let taxableShare = 0;
    if (subtotalCents > 0 && discountCents > 0 && taxableSubtotalCents > 0) {
      taxableShare = mulDivRound(discountCents, taxableSubtotalCents, subtotalCents);
    }
    taxableShare = clamp(taxableShare, 0, taxableSubtotalCents);
    const taxableBaseCents = Math.max(0, taxableSubtotalCents - taxableShare);

    const taxes = Array.isArray(d.taxes) ? d.taxes : [];
    const taxCents = [];
    for (let i = 0; i < 2; i += 1) {
      const tax = taxes[i] && typeof taxes[i] === 'object' ? taxes[i] : {};
      const rate = clamp(tax.rate, 0, 100);
      const taxAmount = percentOfCents(taxableBaseCents, rate);
      taxCents.push(Number.isFinite(taxAmount) && taxAmount > 0 ? Math.min(MAX_TOTAL_CENTS, taxAmount) : 0);
    }

    const totalCents = subtotalCents - discountCents + taxCents[0] + taxCents[1];

    return {
      lineTotals: lineTotals,
      subtotalCents: subtotalCents,
      discountCents: discountCents,
      taxableSubtotalCents: taxableSubtotalCents,
      taxableBaseCents: taxableBaseCents,
      taxCents: taxCents,
      totalCents: Math.max(0, totalCents)
    };
  }

  return {
    CURRENCIES: CURRENCIES,
    TAX_PRESETS: TAX_PRESETS,
    MAX_QUANTITY: MAX_QUANTITY,
    MAX_RATE: MAX_RATE,
    MAX_LINE_CENTS: MAX_LINE_CENTS,
    MAX_TOTAL_CENTS: MAX_TOTAL_CENTS,
    clamp: clamp,
    toCents: toCents,
    lineTotalCents: lineTotalCents,
    computeTotals: computeTotals
  };
});
