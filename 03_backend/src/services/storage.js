// src/services/storage.js — File uploads (KYC docs, selfies)
// Supports: AWS S3 / Cloudinary / local (dev)
const path = require('path');
const fs   = require('fs');
const logger = require('../utils/logger');

async function uploadFile(buffer, mimetype, keyPrefix) {
  if (process.env.NODE_ENV !== 'production') {
    // Save locally in dev
    const dir = path.join(__dirname, '../../uploads', keyPrefix);
    fs.mkdirSync(dir, { recursive: true });
    const filename = `${Date.now()}.${mimetype.split('/')[1]}`;
    fs.writeFileSync(path.join(dir, filename), buffer);
    const url = `http://localhost:${process.env.PORT}/uploads/${keyPrefix}/${filename}`;
    logger.info(`[STORAGE MOCK] File saved: ${url}`);
    return url;
  }

  // AWS S3 in production
  const AWS = require('aws-sdk');
  const s3  = new AWS.S3({ region: process.env.AWS_REGION });
  const key = `${keyPrefix}/${Date.now()}.${mimetype.split('/')[1]}`;
  await s3.putObject({
    Bucket:      process.env.AWS_S3_BUCKET,
    Key:         key,
    Body:        buffer,
    ContentType: mimetype,
    ServerSideEncryption: 'AES256'
  }).promise();
  return `https://${process.env.AWS_S3_BUCKET}.s3.amazonaws.com/${key}`;
}

module.exports = { uploadFile };

// Alias used by giftcard.routes.js
async function uploadToStorage(buffer, key, mimetype) {
  // key already includes full path prefix here
  return uploadFile(buffer, mimetype, key);
}

module.exports = { uploadFile, uploadToStorage };
