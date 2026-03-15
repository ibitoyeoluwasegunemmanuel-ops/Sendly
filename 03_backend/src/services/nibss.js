// ══════════════════════════════════════════════════
//   SENDLY — NIBSS NIP SERVICE
//   Nigerian Interbank Settlement Scheme
//   Real-time bank transfer rails
// ══════════════════════════════════════════════════
const axios  = require('axios');
const crypto = require('crypto');
const logger = require('../utils/logger');

const BASE_URL = process.env.NIBSS_BASE_URL;
const INST_CODE = process.env.NIBSS_INSTITUTION_CODE;
const API_KEY   = process.env.NIBSS_API_KEY;
const SECRET    = process.env.NIBSS_SECRET_KEY;

// All 32 Nigerian banks + fintechs with NIP codes
const BANK_LIST = [
  // Commercial Banks
  { name: 'Access Bank',           code: '044', type: 'Commercial' },
  { name: 'First Bank',            code: '011', type: 'Commercial' },
  { name: 'GTBank',                code: '058', type: 'Commercial' },
  { name: 'UBA',                   code: '033', type: 'Commercial' },
  { name: 'Zenith Bank',           code: '057', type: 'Commercial' },
  { name: 'Stanbic IBTC',         code: '221', type: 'Commercial' },
  { name: 'Sterling Bank',         code: '232', type: 'Commercial' },
  { name: 'Fidelity Bank',        code: '070', type: 'Commercial' },
  { name: 'FCMB',                  code: '214', type: 'Commercial' },
  { name: 'Union Bank',            code: '032', type: 'Commercial' },
  { name: 'Wema Bank',             code: '035', type: 'Commercial' },
  { name: 'Ecobank',               code: '050', type: 'Commercial' },
  { name: 'Polaris Bank',          code: '076', type: 'Commercial' },
  { name: 'Heritage Bank',         code: '030', type: 'Commercial' },
  { name: 'Keystone Bank',         code: '082', type: 'Commercial' },
  { name: 'Providus Bank',         code: '101', type: 'Commercial' },
  { name: 'Citibank Nigeria',      code: '023', type: 'Commercial' },
  { name: 'Standard Chartered',   code: '068', type: 'Commercial' },
  { name: 'Titan Trust Bank',     code: '102', type: 'Commercial' },
  { name: 'Jaiz Bank',             code: '301', type: 'Commercial' },
  // Fintechs / MFBs
  { name: 'OPay',                  code: '100004', type: 'Fintech' },
  { name: 'PalmPay',               code: '100033', type: 'Fintech' },
  { name: 'Kuda Bank',             code: '090267', type: 'Fintech' },
  { name: 'Moniepoint MFB',        code: '090405', type: 'Fintech' },
  { name: 'Carbon (OneFi)',        code: '100026', type: 'Fintech' },
  { name: 'VFD Microfinance',      code: '090110', type: 'Fintech' },
  { name: 'Sparkle Microfinance',  code: '090325', type: 'Fintech' },
  { name: 'FairMoney MFB',         code: '090560', type: 'Fintech' },
  { name: 'Raven Bank',            code: '090530', type: 'Fintech' },
  { name: 'Mintyn (Mint MFB)',     code: '090281', type: 'Fintech' },
  { name: '9PSB (9Payment)',       code: '120001', type: 'Fintech' },
  { name: 'ALAT by Wema',          code: '035A',   type: 'Fintech' },
  // Sendly MFB itself
  { name: 'Sendly MFB',            code: process.env.NIBSS_INSTITUTION_CODE || 'SDLY', type: 'Fintech' },
];

// Sign request for NIBSS
function signRequest(payload) {
  const timestamp = Date.now().toString();
  const toSign = `${timestamp}${JSON.stringify(payload)}`;
  const signature = crypto
    .createHmac('sha256', SECRET)
    .update(toSign)
    .digest('hex');
  return { timestamp, signature };
}

function nibssHeaders(payload) {
  const { timestamp, signature } = signRequest(payload);
  return {
    'Content-Type':    'application/json',
    'X-API-Key':       API_KEY,
    'X-Institution':   INST_CODE,
    'X-Timestamp':     timestamp,
    'X-Signature':     signature,
    'X-Source-Country': 'NG'
  };
}

// ── ACCOUNT NAME LOOKUP ──
async function lookupAccount(accountNumber, bankCode) {
  // In dev/test — return mock data
  if (process.env.NODE_ENV !== 'production') {
    return { accountName: 'MOCK ACCOUNT NAME', bankCode, accountNumber };
  }

  const payload = { accountNumber, bankCode, institutionCode: INST_CODE };

  const response = await axios.post(
    `${BASE_URL}/api/nameenquiry`,
    payload,
    { headers: nibssHeaders(payload), timeout: 10000 }
  );

  if (response.data.ResponseCode !== '00') {
    throw new Error(response.data.ResponseMessage || 'Account lookup failed');
  }

  return {
    accountName:   response.data.AccountName,
    bankCode:      response.data.DestinationInstitutionCode,
    accountNumber: response.data.AccountNumber,
    sessionId:     response.data.SessionID
  };
}

// ── INITIATE TRANSFER ──
async function initiateTransfer({
  sessionId, amount, senderName, senderAccount,
  beneficiaryName, beneficiaryAccount, destinationBankCode, narration
}) {
  // Dev/test — simulate success
  if (process.env.NODE_ENV !== 'production') {
    logger.info(`[MOCK NIP] Transfer ₦${amount} → ${destinationBankCode}/${beneficiaryAccount}`);
    return {
      status:    'success',
      sessionId: `NIP-${Date.now()}-MOCK`,
      message:   'Transaction Successful',
      code:      '00'
    };
  }

  const payload = {
    SessionID:                     sessionId,
    ChannelCode:                   '2',  // 2 = Internet banking / App
    NameEnquiryRef:                sessionId,
    Amount:                        Math.round(amount * 100), // in kobo
    InstitutionCode:               INST_CODE,
    OriginatorAccountName:        senderName,
    OriginatorAccountNumber:      senderAccount,
    OriginatorBankVerificationNumber: '',
    OriginatorKYCLevel:           '1',
    BeneficiaryAccountName:       beneficiaryName,
    BeneficiaryAccountNumber:     beneficiaryAccount,
    BeneficiaryBankVerificationNumber: '',
    BeneficiaryKYCLevel:          '1',
    DestinationInstitutionCode:   destinationBankCode,
    PaymentReference:              sessionId,
    Narration:                     narration || 'Sendly Transfer'
  };

  const response = await axios.post(
    `${BASE_URL}/api/fundstransfer`,
    payload,
    { headers: nibssHeaders(payload), timeout: 30000 }
  );

  const { ResponseCode, ResponseMessage, SessionID } = response.data;

  if (ResponseCode === '00') {
    return { status: 'success', sessionId: SessionID, message: ResponseMessage, code: ResponseCode };
  }

  // Map NIBSS response codes to user-friendly messages
  const errorMessages = {
    '01': 'Transfer declined by destination bank',
    '06': 'Duplicate transaction reference',
    '12': 'Invalid transaction',
    '14': 'Destination account does not exist',
    '51': 'Insufficient funds',
    '57': 'Transaction not permitted',
    '58': 'Transaction not permitted to terminal',
    '61': 'Withdrawal amount limit exceeded',
    '65': 'Withdrawal frequency limit exceeded',
    '91': 'Destination bank unavailable. Try again.',
    '96': 'System error. Try again.',
  };

  return {
    status:  'failed',
    code:    ResponseCode,
    message: errorMessages[ResponseCode] || ResponseMessage || 'Transfer failed'
  };
}

// ── TRANSACTION STATUS QUERY ──
async function queryTransactionStatus(sessionId) {
  if (process.env.NODE_ENV !== 'production') {
    return { status: 'completed', code: '00', sessionId };
  }

  const payload = { sessionId, institutionCode: INST_CODE };
  const response = await axios.post(
    `${BASE_URL}/api/transactionquery`,
    payload,
    { headers: nibssHeaders(payload), timeout: 10000 }
  );

  return {
    status:    response.data.ResponseCode === '00' ? 'completed' : 'failed',
    code:      response.data.ResponseCode,
    sessionId: response.data.SessionID
  };
}

// ── REVERSAL (for failed transfers) ──
async function reverseTransaction(originalSessionId, amount, reason) {
  if (process.env.NODE_ENV !== 'production') {
    logger.info(`[MOCK NIP] Reversal for ${originalSessionId}`);
    return { status: 'success', reversalRef: `REV-${Date.now()}` };
  }

  const payload = {
    OriginalSessionID: originalSessionId,
    Amount:           Math.round(amount * 100),
    InstitutionCode:  INST_CODE,
    Reason:           reason || 'Customer reversal request'
  };

  const response = await axios.post(
    `${BASE_URL}/api/reversal`,
    payload,
    { headers: nibssHeaders(payload), timeout: 30000 }
  );

  return {
    status:      response.data.ResponseCode === '00' ? 'success' : 'failed',
    reversalRef: response.data.SessionID,
    code:        response.data.ResponseCode
  };
}

// ── BANK LIST ──
function getBankList() { return BANK_LIST; }

function getBankByCode(code) {
  return BANK_LIST.find(b => b.code === code);
}

module.exports = {
  lookupAccount,
  initiateTransfer,
  queryTransactionStatus,
  reverseTransaction,
  getBankList,
  getBankByCode
};
