// [BACKEND · Express] src/Email/sesNotification.js
// Reads the message that arrives on the SQS queue. SES -> SNS -> SQS wraps it twice:
//   SQS body = { "Type": "Notification", "Message": "<SES notification as text>" }      (or the notification itself when
//   "raw message delivery" is switched on). The SES notification says where S3 stored the email and what the scanners found.
function parseQueueBody(body) {
  let outer;
  try { outer = JSON.parse(body); } catch { return { kind: 'invalid', why: 'The queue message is not JSON.' }; }
  let note = outer;
  if (typeof outer.Message === 'string') {
    try { note = JSON.parse(outer.Message); } catch { return { kind: 'invalid', why: 'The SNS message is not JSON.' }; }
  }
  // SES sends a one-off setup message when the topic is connected; nothing to do for it.
  if (note.notificationType && note.notificationType !== 'Received') return { kind: 'ignore', why: `notificationType ${note.notificationType}` };
  const receipt = note.receipt;
  const action = receipt && receipt.action;
  if (!receipt || !action || action.type !== 'S3' || !action.objectKey) {
    return { kind: 'invalid', why: 'The notification has no S3 action (the receipt rule must store the email in S3 and notify SNS).' };
  }
  const v = (x) => (x && x.status ? String(x.status).toUpperCase() : null);
  return {
    kind: 'email',
    bucket: action.bucketName,
    rawKey: action.objectKey,
    recipients: receipt.recipients || (note.mail && note.mail.destination) || [],
    receivedAt: receipt.timestamp || (note.mail && note.mail.timestamp) || null,
    verdicts: {
      spf: v(receipt.spfVerdict), dkim: v(receipt.dkimVerdict), dmarc: v(receipt.dmarcVerdict),
      spam: v(receipt.spamVerdict), virus: v(receipt.virusVerdict),
    },
  };
}

module.exports = { parseQueueBody };
