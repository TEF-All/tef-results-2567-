/**
 * Cloud Functions entry point — TEF manual PDF evidence workflow.
 *
 * Exposes one callable function:
 *   - publishYear: manually entered metadata + original PDF + selected page
 *     preview -> commit to the public GitHub repo.
 *
 * Requires (see ../PHASE2_IMPLEMENTATION_NOTES.md for the full setup checklist
 * the project owner — not Claude — needs to do once per Firebase project):
 *   - Firebase Blaze (pay-as-you-go) billing plan enabled
 *   - A `GITHUB_TOKEN` secret set via `firebase functions:secrets:set GITHUB_TOKEN`
 *     (a fine-grained GitHub PAT scoped to Contents: read/write on
 *     TEF-All/tef-results-2567- only)
 */

const { onCall } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { setGlobalOptions } = require('firebase-functions/v2');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');
const { publishYearHandler } = require('./src/publishYear');

initializeApp();
const db = getFirestore();
const bucket = getStorage().bucket();
const githubTokenSecret = defineSecret('GITHUB_TOKEN');

// Keep cost predictable: cap concurrent instances, run in a region close to
// Thailand to reduce latency (asia-southeast1 = Singapore).
setGlobalOptions({ region: 'asia-southeast1', maxInstances: 5 });

exports.publishYear = onCall(
  { secrets: [githubTokenSecret], timeoutSeconds: 180, memory: '512MiB' },
  async (request) => publishYearHandler(request.data, { auth: request.auth }, { db, bucket, githubTokenSecret })
);
