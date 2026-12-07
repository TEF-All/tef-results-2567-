// Run via firebase emulators:exec --project demo-tef-test --only firestore.
// NODE_PATH may point to a temporary install of firebase and @firebase/rules-unit-testing.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { initializeTestEnvironment, assertSucceeds, assertFails } = require("@firebase/rules-unit-testing");
const { doc, getDoc, setDoc, updateDoc, deleteDoc, deleteField, setLogLevel } = require("firebase/firestore");

test("TEF draft permissions on the local Firestore emulator", async (t) => {
  const address = /^127\.0\.0\.1:(\d+)$/.exec(process.env.FIRESTORE_EMULATOR_HOST || "");
  assert.ok(address, "Requires a Firestore emulator on 127.0.0.1");
  const env = await initializeTestEnvironment({
    projectId: "demo-tef-test",
    firestore: {
      host: "127.0.0.1",
      port: Number(address[1]),
      rules: fs.readFileSync(path.join(__dirname, "../../firestore.rules"), "utf8"),
    },
  });
  t.after(() => env.cleanup());
  setLogLevel("silent");
  const fields = [
    "publish_lease_id", "publish_lease_until", "published_at", "published_item_id",
    "published_source_path", "published_preview_path", "github_commits",
    "publish_environment", "published_commit_sha", "reviewed_by", "reviewed_at",
  ];
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "admin_users/test-admin"), { allowed: true });
    for (const status of ["publishing", "published"]) {
      await setDoc(doc(db, "drafts", status), { status });
    }
    await setDoc(doc(db, "drafts/legacy"), { legacy: true });
    await setDoc(doc(db, "drafts/reviewed"), {
      status: "ready_for_review", ...Object.fromEntries(fields.map(field => [field, "existing"])),
    });
  });
  const db = env.authenticatedContext("test-admin").firestore();
  const draft = doc(db, "drafts/current");
  const reviewed = doc(db, "drafts/reviewed");
  const newDraft = doc(db, "drafts/new");
  const passed = (label, action) => t.test(label, () => assertSucceeds(action()));
  const denied = (label, action) => t.test(label, () => assertFails(action()));
  await passed("create upload", () => setDoc(draft, { status: "uploading" }));
  await passed("finish upload", () => updateDoc(draft, { status: "ready_for_review" }));
  for (const status of ["publishing", "published"]) {
    const locked = doc(db, "drafts", status);
    await denied("create with status " + status, () => setDoc(newDraft, { status }));
    await denied("transition to " + status, () => updateDoc(draft, { status }));
    await denied("edit " + status, () => updateDoc(locked, { note: "edit" }));
    await denied("delete " + status, () => deleteDoc(locked));
  }
  for (const field of fields) {
    await denied("create with " + field, () => setDoc(newDraft, { status: "uploading", [field]: "value" }));
    await denied("add " + field, () => updateDoc(draft, { [field]: "value" }));
    await denied("change " + field, () => updateDoc(reviewed, { [field]: "changed" }));
    await denied("remove " + field, () => updateDoc(reviewed, { [field]: deleteField() }));
  }
  await passed("edit an ordinary field preserving server metadata", () => updateDoc(reviewed, { note: "edit" }));
  await t.test("read legacy draft", async () => {
    assert.equal((await getDoc(doc(db, "drafts/legacy"))).data().legacy, true);
  });
  const retry = doc(db, "drafts/retry");
  await passed("initiate retry fixture", () => setDoc(retry, { status: "uploading" }));
  for (const status of ["error", "uploading", "ready_for_review"]) {
    await passed("retry transition to " + status, () => updateDoc(retry, { status }));
  }
});
