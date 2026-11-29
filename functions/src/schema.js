/**
 * Shared constants for the TEF manual PDF evidence workflow.
 * Keep this the single source of truth for GitHub repo location and
 * discipline list so the rest of the functions never hardcode them twice.
 */

// Fixed target repo for publishYear — this project only ever publishes to
// the one public results site, so this is intentionally not configurable
// per-request (avoids a compromised/buggy admin client pushing elsewhere).
const GITHUB_OWNER = 'TEF-All';
const GITHUB_REPO = 'tef-results-2567-';
const GITHUB_BRANCH = 'main';

const DISCIPLINES = ['Jumping', 'Dressage', 'Eventing', 'Endurance'];

const DRAFT_STATUS = {
  UPLOADING: 'uploading',
  READY_FOR_REVIEW: 'ready_for_review',
  PUBLISHING: 'publishing',
  PUBLISHED: 'published',
  ERROR: 'error',
};

module.exports = {
  GITHUB_OWNER,
  GITHUB_REPO,
  GITHUB_BRANCH,
  DISCIPLINES,
  DRAFT_STATUS,
};
