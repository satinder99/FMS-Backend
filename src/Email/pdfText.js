// [BACKEND · Express] src/Email/pdfText.js
// PDF -> text with poppler's `pdftotext -layout` (keeps the columns lined up, which the parser relies on).
// Install on the worker's server:  Ubuntu/Debian: sudo apt-get install -y poppler-utils   |   Amazon Linux: sudo dnf install -y poppler-utils
// A scanned (picture-only) PDF has no text; that is reported as an empty result and the email goes to "Needs attention".
const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_PDF_BYTES = 10 * 1024 * 1024;

async function extractPdfText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Empty PDF.');
  if (buffer.length > MAX_PDF_BYTES) throw new Error('The PDF is larger than 10 MB.');
  const file = path.join(os.tmpdir(), `itin-${crypto.randomBytes(8).toString('hex')}.pdf`);
  await fs.writeFile(file, buffer, { mode: 0o600 });
  try {
    return await new Promise((resolve, reject) => {
      execFile(process.env.PDFTOTEXT_PATH || 'pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], { timeout: 20000, maxBuffer: 5 * 1024 * 1024 }, (err, stdout) => {
        if (err) {
          if (err.code === 'ENOENT') return reject(new Error('pdftotext is not installed on the server (install poppler-utils).'));
          return reject(new Error('The PDF could not be read (it may be damaged or password protected).'));
        }
        resolve(stdout);
      });
    });
  } finally {
    fs.unlink(file).catch(() => {});
  }
}

module.exports = { extractPdfText, MAX_PDF_BYTES };
