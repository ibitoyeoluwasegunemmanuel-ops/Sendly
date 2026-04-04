// ══════════════════════════════════════════════════
//   SENDLY — DOJAH KYC SERVICE
//   BVN Lookup, NIN Verification, Face Match
//   https://api.dojah.io
// ══════════════════════════════════════════════════
const axios  = require('axios');
const logger = require('../utils/logger');

const BASE_URL = process.env.DOJAH_BASE_URL || 'https://api.dojah.io';
const APP_ID   = process.env.DOJAH_APP_ID;
const PRIV_KEY = process.env.DOJAH_PRIVATE_KEY;

function dojahHeaders() {
  return {
    'AppId':        APP_ID,
    'Authorization': PRIV_KEY,
    'Content-Type': 'application/json'
  };
}

// ── BVN VERIFICATION ──
async function verifyBVN(bvn, dateOfBirth) {
  // Mock for development
  if (process.env.NODE_ENV !== 'production') {
    return {
      verified:     true,
      firstName:    'JOHN',
      lastName:     'DOE',
      dateOfBirth:  dateOfBirth,
      phoneNumber:  '08012345678',
      ref:          `DOJAH-BVN-MOCK-${Date.now()}`
    };
  }

  try {
    const response = await axios.get(
      `${BASE_URL}/api/v1/kyc/bvn/full`,
      {
        headers: dojahHeaders(),
        params:  { bvn, selfie_verification: false }
      }
    );

    const entity = response.data.entity;
    if (!entity) return { verified: false, code: 'NOT_FOUND' };

    return {
      verified:    true,
      firstName:   entity.first_name,
      lastName:    entity.last_name,
      dateOfBirth: entity.date_of_birth,
      phoneNumber: entity.phone_number1 || entity.phone_number2,
      gender:      entity.gender,
      ref:         `DOJAH-BVN-${Date.now()}`
    };
  } catch (err) {
    logger.error('Dojah BVN error:', err.response?.data || err.message);
    if (err.response?.status === 404) return { verified: false, code: 'NOT_FOUND' };
    throw new Error('BVN verification service unavailable');
  }
}

// ── NIN VERIFICATION ──
async function verifyNIN(nin) {
  if (process.env.NODE_ENV !== 'production') {
    return { verified: true, ref: `DOJAH-NIN-MOCK-${Date.now()}` };
  }

  try {
    const response = await axios.get(
      `${BASE_URL}/api/v1/kyc/nin`,
      { headers: dojahHeaders(), params: { nin } }
    );

    const entity = response.data.entity;
    return {
      verified:    !!entity,
      firstName:   entity?.firstName,
      lastName:    entity?.surname,
      dateOfBirth: entity?.birthdate,
      ref:         `DOJAH-NIN-${Date.now()}`
    };
  } catch (err) {
    logger.error('Dojah NIN error:', err.response?.data || err.message);
    throw new Error('NIN verification service unavailable');
  }
}

// ── FACE MATCH ──
async function faceMatch(selfieUrl, idDocUrl) {
  if (process.env.NODE_ENV !== 'production') {
    return {
      confidence:    94.5,
      match:         true,
      livenessPassed: true,
      ref:           `DOJAH-FACE-MOCK-${Date.now()}`
    };
  }

  try {
    const response = await axios.post(
      `${BASE_URL}/api/v1/ml/facecompare`,
      { image_url: selfieUrl, image_url_2: idDocUrl },
      { headers: dojahHeaders() }
    );

    const result = response.data.entity;
    return {
      confidence:    Math.round(result.percentage_match * 100) / 100,
      match:         result.percentage_match >= 70,
      livenessPassed: true,
      ref:           `DOJAH-FACE-${Date.now()}`
    };
  } catch (err) {
    logger.error('Dojah face match error:', err.response?.data || err.message);
    throw new Error('Face verification service unavailable');
  }
}

// ── DOCUMENT VERIFICATION ──
async function verifyDocument(docUrl, idType) {
  if (process.env.NODE_ENV !== 'production') {
    return { verified: true, idType, ref: `DOJAH-DOC-MOCK-${Date.now()}` };
  }

  try {
    const response = await axios.post(
      `${BASE_URL}/api/v1/kyc/document/analysis`,
      { document_url: docUrl, document_type: idType },
      { headers: dojahHeaders() }
    );
    return { verified: response.data.entity?.authentic === true, idType };
  } catch (err) {
    logger.error('Dojah doc verify error:', err.message);
    return { verified: false }; // Non-blocking — manual review will catch
  }
}

// ── CAC LOOKUP (for business KYC) ──
async function verifyCACNumber(rcNumber) {
  if (process.env.NODE_ENV !== 'production') {
    return {
      verified:      true,
      businessName:  'MOCK BUSINESS LIMITED',
      status:        'active',
      ref:           `DOJAH-CAC-MOCK-${Date.now()}`
    };
  }

  try {
    const response = await axios.get(
      `${BASE_URL}/api/v1/kyc/cac`,
      { headers: dojahHeaders(), params: { rc_number: rcNumber } }
    );
    const entity = response.data.entity;
    return {
      verified:     !!entity,
      businessName: entity?.company_name,
      status:       entity?.status,
      ref:          `DOJAH-CAC-${Date.now()}`
    };
  } catch (err) {
    logger.error('Dojah CAC error:', err.message);
    throw new Error('CAC verification unavailable');
  }
}

module.exports = { verifyBVN, verifyNIN, faceMatch, verifyDocument, verifyCACNumber };
