// ══════════════════════════════════════════════════
//   SENDLY — CARD BUREAU SERVICE
//   Physical NFC Mastercard Printing & Delivery
// ══════════════════════════════════════════════════
const axios  = require('axios');
const logger = require('../utils/logger');

const BASE_URL  = process.env.CARD_BUREAU_URL;
const API_KEY   = process.env.CARD_BUREAU_API_KEY;
const SCHEME_ID = process.env.CARD_BUREAU_SCHEME_ID || 'MC_SENDLY_001';

// ── ORDER PHYSICAL NFC CARD ──
async function orderCard({ orderId, userId, firstName, lastName, address, design, nfcEnabled, scheme, currency }) {
  if (process.env.NODE_ENV !== 'production') {
    logger.info(`[CARD BUREAU MOCK] Ordering physical NFC card for ${firstName} ${lastName}`);
    return {
      orderId:       `BUREAU-${Date.now()}`,
      status:        'accepted',
      estimatedDays: 7,
      message:       'Card order accepted for production'
    };
  }

  const payload = {
    externalRef:  orderId,
    schemeId:     SCHEME_ID,
    cardholderName: `${firstName} ${lastName}`.toUpperCase(),
    deliveryAddress: {
      street:  address,
      country: 'NG'
    },
    cardFeatures: {
      nfcEnabled:         true,    // NFC contactless chip
      emvChipEnabled:     true,    // EMV chip
      magneticStripe:     true,    // Magnetic stripe backup
      internationalUsage: true,    // Visa/Mastercard international
      contactlessLimit:   5000,    // ₦5,000 NFC limit without PIN
      currency:           'NGN',
      scheme:             scheme || 'MASTERCARD'
    },
    design: {
      template: design || 'classic_blue',
      // Card will be printed with:
      // - SENDLY logo (top left)
      // - EMV chip (golden, left)
      // - NFC contactless symbol (right of chip)
      // - Mastercard logo (bottom right, overlapping circles)
      // - ₦ NGN currency badge
      // - CARDHOLDER NAME (bottom left)
      // - "SENDLY FINANCIAL" subtitle
      // - "VALID THRU MM/YY"
    },
    deliveryMethod: 'courier',
    notifyUrl: `${process.env.API_BASE_URL}/api/v1/cards/webhook/bureau`
  };

  const response = await axios.post(`${BASE_URL}/orders`, payload, {
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type':  'application/json'
    }
  });

  return {
    orderId:       response.data.orderId,
    status:        response.data.status,
    estimatedDays: response.data.estimatedDeliveryDays || 7
  };
}

// ── CHECK ORDER STATUS ──
async function getOrderStatus(bureauOrderId) {
  if (process.env.NODE_ENV !== 'production') {
    return { status: 'printing', trackingNumber: null };
  }

  const response = await axios.get(`${BASE_URL}/orders/${bureauOrderId}`, {
    headers: { 'Authorization': `Bearer ${API_KEY}` }
  });

  return {
    status:        response.data.status,
    trackingNumber: response.data.trackingNumber,
    panLast4:      response.data.panLast4,
    expiryMonth:   response.data.expiryMonth,
    expiryYear:    response.data.expiryYear
  };
}

// ── CANCEL ORDER ──
async function cancelOrder(bureauOrderId, reason) {
  if (process.env.NODE_ENV !== 'production') {
    logger.info(`[CARD BUREAU MOCK] Cancel order ${bureauOrderId}: ${reason}`);
    return { cancelled: true };
  }

  const response = await axios.delete(`${BASE_URL}/orders/${bureauOrderId}`, {
    headers: { 'Authorization': `Bearer ${API_KEY}` },
    data: { reason }
  });

  return { cancelled: response.data.success };
}

// ── CARD LAYOUT SPECIFICATION ──
// For developers building the card design tool:
const CARD_SPEC = {
  dimensions: {
    width:  85.6,   // mm (ISO 7810 ID-1 standard)
    height: 53.98,  // mm
    cornerRadius: 3.18  // mm
  },
  frontFace: {
    background: 'gradient_dark_blue_to_black',  // #0D0D0D → #1A1A2E → #162447
    elements: [
      { type: 'logo',     position: 'top-left',    content: 'SENDLY + icon' },
      { type: 'badge',    position: 'top-right',   content: 'PHYSICAL' },
      { type: 'chip_emv', position: 'left-center', color: 'gold' },
      { type: 'nfc_symbol', position: 'right-of-chip', style: 'wave_rings', color: 'white_30pct' },
      { type: 'currency',  position: 'chip-right', content: '₦ NGN' },
      { type: 'pan',       position: 'center',     format: 'XXXX XXXX XXXX XXXX', size: 14 },
      { type: 'name',      position: 'bottom-left', content: 'CARDHOLDER NAME' },
      { type: 'expiry',    position: 'bottom-left-below-name', label: 'VALID THRU', format: 'MM/YY' },
      { type: 'mastercard', position: 'bottom-right', style: 'interlocking_circles' }
    ]
  },
  backFace: {
    elements: [
      { type: 'magnetic_stripe', position: 'top', color: 'black' },
      { type: 'signature_strip', position: 'center' },
      { type: 'cvv',             position: 'signature-right' },
      { type: 'bank_address',    content: 'Sendly Microfinance Bank Ltd · CBN Licensed' }
    ]
  }
};

module.exports = { orderCard, getOrderStatus, cancelOrder, CARD_SPEC };
