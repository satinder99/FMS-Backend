// [BACKEND · Express] src/Email/mimeReader.js
// Turns the raw email (the bytes SES stored in S3) into plain data. Uses the `mailparser` package.
// Returns { messageId, from, to[], cc[], subject, attachments: [{ filename, contentType, content: Buffer }] }
// (addresses are lower-case). Kept apart so the rest of the pipeline can be tested without it.
async function readEmail(raw) {
  const { simpleParser } = require('mailparser');
  const mail = await simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
  const list = (field) => (field ? [].concat(field).flatMap((f) => f.value || []).map((a) => String(a.address || '').toLowerCase()).filter(Boolean) : []);
  return {
    messageId: mail.messageId ? String(mail.messageId).trim() : null,
    from: list(mail.from)[0] || null,
    to: list(mail.to),
    cc: list(mail.cc),
    subject: mail.subject ? String(mail.subject) : '',
    attachments: (mail.attachments || [])
      .filter((a) => a.content && a.content.length)
      .map((a) => ({ filename: a.filename || 'attachment', contentType: String(a.contentType || '').toLowerCase(), content: a.content })),
  };
}

module.exports = { readEmail };
