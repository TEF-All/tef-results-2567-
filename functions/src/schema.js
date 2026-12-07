/**
 * Shared constants for the TEF manual PDF evidence workflow.
 * Keep this the single source of truth for GitHub repo location and
 * discipline list so the rest of the functions never hardcode them twice.
 */

// Targets are configured only by server environment, never by a client request.
const PRODUCTION_TARGET = { owner: 'TEF-All', repo: 'tef-results-2567-', branch: 'main' };
const CLOUD_PROJECT = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
const USING_EMULATOR = process.env.FUNCTIONS_EMULATOR === 'true'
  || Boolean(process.env.FIRESTORE_EMULATOR_HOST)
  || Boolean(process.env.FIREBASE_STORAGE_EMULATOR_HOST)
  || Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST);
const NON_PRODUCTION_PROJECT = Boolean(CLOUD_PROJECT && CLOUD_PROJECT !== 'tef-result');
const PUBLISH_ENVIRONMENT = process.env.TEF_PUBLISH_ENVIRONMENT
  || (NON_PRODUCTION_PROJECT || USING_EMULATOR ? 'test' : 'production');
const GITHUB_OWNER = (process.env.TEF_GITHUB_OWNER || PRODUCTION_TARGET.owner).trim();
const GITHUB_REPO = (process.env.TEF_GITHUB_REPO || PRODUCTION_TARGET.repo).trim().replace(/\.git$/i, '');
const GITHUB_BRANCH = (process.env.TEF_GITHUB_BRANCH || PRODUCTION_TARGET.branch).trim();

function assertPublishTarget() {
  const environments = ['production', 'test', 'staging', 'development'];
  if (!environments.includes(PUBLISH_ENVIRONMENT)) {
    throw new Error('TEF_PUBLISH_ENVIRONMENT must be production, test, staging or development');
  }
  const isolated = PUBLISH_ENVIRONMENT !== 'production' || USING_EMULATOR || NON_PRODUCTION_PROJECT;
  if (isolated && !(process.env.TEF_GITHUB_OWNER?.trim() && process.env.TEF_GITHUB_REPO?.trim() && process.env.TEF_GITHUB_BRANCH?.trim())) {
    throw new Error('Test, emulator and cloned-project publishing require explicit TEF_GITHUB_OWNER, TEF_GITHUB_REPO and TEF_GITHUB_BRANCH');
  }
  const productionTarget = GITHUB_OWNER.toLowerCase() === PRODUCTION_TARGET.owner.toLowerCase()
    && GITHUB_REPO.toLowerCase() === PRODUCTION_TARGET.repo.toLowerCase()
    && GITHUB_BRANCH === PRODUCTION_TARGET.branch;
  if (isolated && productionTarget) {
    throw new Error('Test, emulator and cloned-project publishing cannot target the production repository branch');
  }
}

const DISCIPLINES = ['Jumping', 'Dressage', 'Eventing', 'Endurance'];

const DRAFT_STATUS = {
  UPLOADING: 'uploading',
  READY_FOR_REVIEW: 'ready_for_review',
  PUBLISHING: 'publishing',
  PUBLISHED: 'published',
  ERROR: 'error',
};

module.exports = {
  assertPublishTarget,
  PUBLISH_ENVIRONMENT,
  GITHUB_OWNER,
  GITHUB_REPO,
  GITHUB_BRANCH,
  DISCIPLINES,
  DRAFT_STATUS,
};
