// [BACKEND · Express] src/emailWorker.js
// The email listener. A SEPARATE process from the API:  node src/emailWorker.js   (npm run worker:email)
// It waits on the SQS queue that SES -> SNS fills, reads each stored email from S3, and runs the pipeline in Email/emailIngest.js.
//
// A message is deleted from the queue only after it was handled. If something breaks (database down, S3 error) it is NOT
// deleted: SQS offers it again after the visibility timeout, and after 5 failed tries it moves to the dead-letter queue.
// Handling the same email twice is harmless (the log has a unique key per email, PDF and address).
require('dotenv').config();
const { parseQueueBody } = require('./Email/sesNotification');
const { ingestRaw } = require('./Email/emailIngest');
const { getStorage } = require('./Storage');

const log = (level, msg, extra = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra }));

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

async function handleBody(body, deps) {
  const note = parseQueueBody(body);
  if (note.kind === 'ignore') { log('info', 'ignored queue message', { why: note.why }); return; }
  if (note.kind === 'invalid') throw new Error(note.why); // goes to the dead-letter queue after the retries
  if (process.env.AWS_S3_BUCKET && note.bucket && note.bucket !== process.env.AWS_S3_BUCKET) {
    throw new Error(`The email was stored in bucket ${note.bucket}, but this server reads ${process.env.AWS_S3_BUCKET}. Use one bucket for SES and the app.`);
  }
  const raw = await streamToBuffer(await getStorage().getStream(note.rawKey));
  const ids = await ingestRaw({ rawKey: note.rawKey, raw, recipients: note.recipients, verdicts: note.verdicts, receivedAt: note.receivedAt }, deps);
  log('info', 'email handled', { rawKey: note.rawKey, rows: ids.length });
}

async function main() {
  const queueUrl = process.env.EMAIL_QUEUE_URL;
  if (!queueUrl) throw new Error('EMAIL_QUEUE_URL is not set (the SQS queue address).');
  const { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } = require('@aws-sdk/client-sqs');
  const sqs = new SQSClient({ region: process.env.AWS_REGION });
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; log('info', `received ${sig}, finishing the current batch`); });
  log('info', 'email worker started', { queueUrl });

  while (!stopping) {
    let res;
    try {
      res = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 5, WaitTimeSeconds: 20, VisibilityTimeout: 180 }));
    } catch (err) {
      log('error', 'could not read the queue', { error: err.message });
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    for (const m of res.Messages || []) {
      try {
        await handleBody(m.Body);
        await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle }));
      } catch (err) {
        log('error', 'email failed, will be offered again', { error: err.message, messageId: m.MessageId });
      }
    }
  }
  log('info', 'email worker stopped');
  process.exit(0);
}

if (require.main === module) main().catch((err) => { log('error', 'worker crashed', { error: err.message }); process.exit(1); });

module.exports = { handleBody };
