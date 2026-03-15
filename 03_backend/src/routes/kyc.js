// ══════════════════════════════════════════════════
//         SENDLY — KYC ROUTES
// ══════════════════════════════════════════════════
const express   = require('express');
const router    = express.Router();
const multer    = require('multer');
const { query, withTransaction } = require('../config/database');
const { authenticate } = require('../middleware/auth');
const dojahService = require('../services/dojah');
const notifService = require('../services/notifications');
const logger = require('../utils/logger');

// Multer for file uploads (ID docs + selfie)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    if (['image/jpeg','image/png','image/heic'].includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPG/PNG/HEIC images allowed'));
  }
});

// ─────────────────────────────────────────────────────────
// GET /kyc/status — Get current KYC status
// ─────────────────────────────────────────────────────────
router.get('/status', authenticate, async (req, res) => {
  const records = await query(
    `SELECT * FROM kyc_records WHERE user_id = $1 ORDER BY submitted_at DESC`,
    [req.user.id]
  );

  const TIER_LIMITS = {
    '1': { daily: 50000, single: 50000, balance: 300000 },
    '2': { daily: 500000, single: 200000, balance: 3000000 },
    '3': { daily: null, single: 1000000, balance: 20000000 }
  };

  res.json({
    success: true,
    data: {
      currentTier: req.user.kyc_tier,
      limits:      TIER_LIMITS[req.user.kyc_tier],
      records:     records.rows.map(r => ({
        id:             r.id,
        tierRequested:  r.tier_requested,
        status:         r.status,
        bvnVerified:    r.bvn_verified,
        ninVerified:    r.nin_verified,
        idVerified:     r.id_verified,
        faceMatchScore: r.face_match_score,
        rejectionReason: r.rejection_reason,
        submittedAt:    r.submitted_at,
        reviewedAt:     r.reviewed_at
      }))
    }
  });
});

// ─────────────────────────────────────────────────────────
// POST /kyc/verify-bvn — BVN verification (Tier 1→2)
// ─────────────────────────────────────────────────────────
router.post('/verify-bvn', authenticate, async (req, res) => {
  const { bvn, date_of_birth } = req.body;

  if (!bvn || !/^\d{11}$/.test(bvn)) {
    return res.status(400).json({ success: false, error: 'BVN must be exactly 11 digits' });
  }
  if (!date_of_birth) {
    return res.status(400).json({ success: false, error: 'Date of birth required for BVN verification' });
  }

  try {
    // Call Dojah BVN lookup
    const bvnResult = await dojahService.verifyBVN(bvn, date_of_birth);

    if (!bvnResult.verified) {
      return res.status(400).json({
        success: false,
        error: 'BVN verification failed. Check your BVN and date of birth.',
        code: bvnResult.code
      });
    }

    // Cross-check name with user profile
    const nameMismatch = !bvnResult.firstName.toLowerCase().includes(req.user.first_name.toLowerCase()) &&
                         !bvnResult.lastName.toLowerCase().includes(req.user.last_name.toLowerCase());

    if (nameMismatch) {
      return res.status(400).json({
        success: false,
        error: 'BVN name does not match your registered name',
        code: 'NAME_MISMATCH'
      });
    }

    // Encrypt and store BVN
    const { encryptData } = require('../utils/crypto');
    const bvnEncrypted = encryptData(bvn);

    // Create or update KYC record
    const existing = await query(
      `SELECT id FROM kyc_records WHERE user_id = $1 AND tier_requested = '2' AND status NOT IN ('approved','rejected')`,
      [req.user.id]
    );

    if (existing.rows[0]) {
      await query(
        `UPDATE kyc_records SET bvn_encrypted = $1, bvn_verified = TRUE, dojah_ref = $2 WHERE id = $3`,
        [bvnEncrypted, bvnResult.ref, existing.rows[0].id]
      );
    } else {
      await query(
        `INSERT INTO kyc_records (user_id, tier_requested, status, bvn_encrypted, bvn_verified, dojah_ref)
         VALUES ($1,'2','pending',$2,TRUE,$3)`,
        [req.user.id, bvnEncrypted, bvnResult.ref]
      );
    }

    // Update user DOB from BVN data
    await query(
      `UPDATE users SET date_of_birth = $1 WHERE id = $2 AND date_of_birth IS NULL`,
      [bvnResult.dateOfBirth, req.user.id]
    );

    logger.info(`BVN verified: user=${req.user.sendly_id}`);

    res.json({
      success: true,
      message: 'BVN verified successfully',
      data: {
        verified: true,
        dojahRef: bvnResult.ref,
        maskedPhone: bvnResult.phoneNumber?.replace(/(\d{4})\d{6}(\d{2})/,'$1****$2')
      }
    });

  } catch (err) {
    logger.error('BVN verification error:', err);
    res.status(500).json({ success: false, error: 'BVN verification service unavailable. Try again later.' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /kyc/verify-nin — NIN verification
// ─────────────────────────────────────────────────────────
router.post('/verify-nin', authenticate, async (req, res) => {
  const { nin } = req.body;

  if (!nin || !/^\d{11}$/.test(nin)) {
    return res.status(400).json({ success: false, error: 'NIN must be exactly 11 digits' });
  }

  try {
    const ninResult = await dojahService.verifyNIN(nin);

    if (!ninResult.verified) {
      return res.status(400).json({ success: false, error: 'NIN could not be verified' });
    }

    const { encryptData } = require('../utils/crypto');
    await query(
      `UPDATE kyc_records SET nin_encrypted = $1, nin_verified = TRUE
       WHERE user_id = $2 AND tier_requested = '2' AND status = 'pending'`,
      [encryptData(nin), req.user.id]
    );

    res.json({ success: true, message: 'NIN verified successfully', data: { verified: true } });

  } catch (err) {
    logger.error('NIN verification error:', err);
    res.status(500).json({ success: false, error: 'NIN verification service unavailable' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /kyc/upload-id — Upload ID document
// ─────────────────────────────────────────────────────────
router.post('/upload-id',
  authenticate,
  upload.single('document'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: 'Document file required' });

    const { id_type } = req.body;
    const validTypes = ['passport','drivers_license','nin_slip','voters_card'];
    if (!validTypes.includes(id_type)) {
      return res.status(400).json({ success: false, error: 'Invalid ID type' });
    }

    try {
      // Upload to storage (S3 / Cloudinary / etc.)
      const { uploadFile } = require('../services/storage');
      const docUrl = await uploadFile(req.file.buffer, req.file.mimetype, `kyc/id/${req.user.id}`);

      // Verify document with Dojah
      const docResult = await dojahService.verifyDocument(docUrl, id_type);

      await query(
        `UPDATE kyc_records SET id_type = $1, id_doc_url = $2, id_verified = $3
         WHERE user_id = $4 AND tier_requested = '2' AND status = 'pending'`,
        [id_type, docUrl, docResult.verified, req.user.id]
      );

      res.json({
        success: true,
        message: docResult.verified ? 'ID document verified' : 'ID document uploaded and under review',
        data: { verified: docResult.verified, docUrl }
      });

    } catch (err) {
      logger.error('ID upload error:', err);
      res.status(500).json({ success: false, error: 'Document upload failed' });
    }
  }
);

// ─────────────────────────────────────────────────────────
// POST /kyc/selfie — Selfie + liveness check
// ─────────────────────────────────────────────────────────
router.post('/selfie',
  authenticate,
  upload.single('selfie'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: 'Selfie required' });

    try {
      const { uploadFile } = require('../services/storage');
      const selfieUrl = await uploadFile(req.file.buffer, req.file.mimetype, `kyc/selfie/${req.user.id}`);

      // Get the ID doc URL from KYC record for face comparison
      const kycRecord = await query(
        `SELECT * FROM kyc_records WHERE user_id = $1 AND tier_requested = '2' AND status = 'pending'`,
        [req.user.id]
      );

      if (!kycRecord.rows[0]) {
        return res.status(400).json({ success: false, error: 'Complete BVN and NIN verification first' });
      }

      // Face match between selfie and ID document
      const faceResult = await dojahService.faceMatch(selfieUrl, kycRecord.rows[0].id_doc_url);
      const score = faceResult.confidence; // 0-100

      const PASS_THRESHOLD = 70;

      await query(
        `UPDATE kyc_records SET
           selfie_url = $1,
           face_match_score = $2,
           liveness_passed = $3,
           status = CASE WHEN $2 >= $4 THEN 'under_review' ELSE 'rejected' END,
           rejection_reason = CASE WHEN $2 < $4 THEN 'Face match score too low ('||$2||'%). Please try again with better lighting.' ELSE NULL END
         WHERE id = $5`,
        [selfieUrl, score, faceResult.livenessPassed, PASS_THRESHOLD, kycRecord.rows[0].id]
      );

      if (score >= PASS_THRESHOLD) {
        // Notify compliance team for final review
        logger.info(`KYC selfie passed: user=${req.user.sendly_id} score=${score}`);

        await notifService.send(req.user.id, {
          type: 'kyc',
          title: '✅ Verification Submitted',
          body: 'Your documents are under review. Approval usually takes 5-10 minutes.'
        });

        res.json({
          success: true,
          message: 'Selfie verified. KYC under review.',
          data: { score, passed: true, status: 'under_review' }
        });
      } else {
        res.status(400).json({
          success: false,
          error: `Face match score ${score}% is below the minimum 70% threshold. Please retake in good lighting.`,
          data: { score, passed: false }
        });
      }

    } catch (err) {
      logger.error('Selfie verification error:', err);
      res.status(500).json({ success: false, error: 'Selfie verification failed' });
    }
  }
);

// ─────────────────────────────────────────────────────────
// Internal: auto-approve if all checks pass (called by admin or job)
// ─────────────────────────────────────────────────────────
router.post('/auto-approve/:userId', async (req, res) => {
  // Only called internally by scheduler / admin
  const { userId } = req.params;

  const record = await query(
    `SELECT * FROM kyc_records WHERE user_id = $1 AND tier_requested = '2' AND status = 'under_review'
     ORDER BY submitted_at DESC LIMIT 1`,
    [userId]
  );

  const r = record.rows[0];
  if (!r || !r.bvn_verified || !r.nin_verified || !r.id_verified || r.face_match_score < 70) {
    return res.json({ approved: false, reason: 'Not all checks passed' });
  }

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE kyc_records SET status = 'approved', reviewed_at = NOW() WHERE id = $1`,
      [r.id]
    );
    await client.query(
      `UPDATE users SET kyc_tier = '2' WHERE id = $1`,
      [userId]
    );
  });

  await notifService.send(userId, {
    type: 'kyc',
    title: '🎉 Tier 2 Approved!',
    body: 'Your account has been upgraded to Tier 2. You can now transfer up to ₦500,000 daily.'
  });

  res.json({ approved: true });
});

module.exports = router;
