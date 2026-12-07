const { HttpsError } = require('firebase-functions/v2/https');
const { requireAdmin } = require('./auth');
const { publishYearToGithub, getFile, getBranchHead } = require('./githubPublish');
const { randomUUID } = require('node:crypto');
const { DRAFT_STATUS, DISCIPLINES, assertPublishTarget, PUBLISH_ENVIRONMENT } = require('./schema');

function safeFileName(value, fallback) {
  const base = String(value || fallback)
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return base || fallback;
}

function validHighlight(box) {
  if (!box || typeof box !== 'object') return false;
  const values = ['x', 'y', 'width', 'height'].map((key) => Number(box[key]));
  return values.every(Number.isFinite)
    && values[0] >= 0 && values[1] >= 0
    && values[2] > 0 && values[3] > 0
    && values[0] + values[2] <= 1.001
    && values[1] + values[3] <= 1.001;
}

function validateDraft(draft) {
  if (!['manual_pdf_evidence', 'manual_image_evidence'].includes(draft.workflow)) {
    throw new HttpsError(
      'failed-precondition',
      'รายการนี้เป็นข้อมูลจากระบบ OCR เดิม กรุณาสร้างรายการใหม่ด้วยแบบฟอร์มกรอกข้อมูลด้วยมือ'
    );
  }
  if (draft.status !== DRAFT_STATUS.READY_FOR_REVIEW && draft.status !== DRAFT_STATUS.PUBLISHING) {
    throw new HttpsError('failed-precondition', 'รายการนี้ยังไม่พร้อมเผยแพร่');
  }
  if (!/^25\d{2}$/.test(String(draft.year)) || Number(draft.year) <= 2567) {
    throw new HttpsError('failed-precondition', 'กรุณาเลือกปีหลัง 2567 สำหรับการเผยแพร่ผลใหม่');
  }
  const page = Number(draft.source_page || draft.entries?.[0]?.source_page || 1);
  const boxPage = draft.entries?.[0]?.source_highlight?.page;
  if (!Number.isInteger(page) || page < 1 || (boxPage != null && Number(boxPage) !== page)) {
    throw new HttpsError('failed-precondition', 'เลขหน้าหลักฐานกับกรอบไฮไลต์ไม่ตรงกัน');
  }
  if (!draft.event_name || !draft.class_name) {
    throw new HttpsError('failed-precondition', 'กรุณาระบุชื่อรายการแข่งขันและ Class ให้ครบ');
  }
  if (!DISCIPLINES.includes(draft.discipline)) {
    throw new HttpsError('failed-precondition', 'ประเภทกีฬาไม่ถูกต้อง');
  }
  if (!draft.storage_path || !draft.preview_storage_path) {
    throw new HttpsError('failed-precondition', 'ไม่พบไฟล์ต้นฉบับหรือภาพหน้าหลักฐาน');
  }
  if (!Array.isArray(draft.entries) || draft.entries.length !== 1) {
    throw new HttpsError('failed-precondition', 'แต่ละรายการต้องมีผลนักกีฬา 1 รายการ');
  }

  const entry = draft.entries[0];
  if (!entry.athlete || !Number.isInteger(Number(entry.rank)) || Number(entry.rank) < 1) {
    throw new HttpsError('failed-precondition', 'กรุณาระบุชื่อนักกีฬาและอันดับให้ถูกต้อง');
  }
  const highlight = entry.source_highlight || draft.highlight_box;
  if (!validHighlight(highlight)) {
    throw new HttpsError('failed-precondition', 'กรุณาระบุตำแหน่งกรอบไฮไลต์บนหลักฐาน');
  }
}

/**
 * Publishes one manually entered result and its evidence files.
 * The original PDF or image and a JPEG preview are both required. The
 * normalized highlight rectangle is stored on the result entry so the public
 * search page can reproduce it without reading text from the PDF.
 */
async function publishYearHandler(data, context, { db, bucket, githubTokenSecret }) {
  const reviewerUid = await requireAdmin(db, context);

  const { draftId } = data || {};
  if (!draftId || typeof draftId !== 'string' || draftId.includes('/')) {
    throw new HttpsError('invalid-argument', 'ต้องระบุ draftId');
  }

  const draftRef = db.collection('drafts').doc(draftId);
  // A lease outlives this callable's 180-second timeout. Only its owner can
  // release it. GitHub's branch comparison additionally protects against a
  // delayed invocation after a lease expires.
  try {
    assertPublishTarget();
  } catch (error) {
    throw new HttpsError('failed-precondition', error.message);
  }
  const token = githubTokenSecret.value();
  if (!token) {
    throw new HttpsError('failed-precondition', 'ยังไม่ได้ตั้งค่า GITHUB_TOKEN secret');
  }
  const leaseId = randomUUID();
  const draft = await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(draftRef);
    if (!snap.exists) throw new HttpsError('not-found', 'ไม่พบฉบับร่าง');
    const current = snap.data();
    if (current.status === DRAFT_STATUS.PUBLISHED) return current;
    validateDraft(current);
    if (current.publish_lease_until?.toMillis() > Date.now()) {
      throw new HttpsError('aborted', 'กำลังเผยแพร่รายการนี้ กรุณารอสักครู่แล้วตรวจสถานะอีกครั้ง');
    }
    const reviewedAt = current.status === DRAFT_STATUS.PUBLISHING && current.reviewed_at
      ? current.reviewed_at : new Date();
    const reviewedBy = current.status === DRAFT_STATUS.PUBLISHING && current.reviewed_by
      ? current.reviewed_by : reviewerUid;
    transaction.update(draftRef, {
      reviewed_at: reviewedAt,
      reviewed_by: reviewedBy,
      status: DRAFT_STATUS.PUBLISHING,
      publish_lease_id: leaseId,
      publish_lease_until: new Date(Date.now() + 240000),
      error: null,
    });
    return { ...current, reviewed_at: reviewedAt, reviewed_by: reviewedBy };
  });
  if (draft.status === DRAFT_STATUS.PUBLISHED) {
    return {
      success: true, year: String(draft.year), itemId: draft.published_item_id,
      commits: draft.github_commits || {}, environment: draft.publish_environment || PUBLISH_ENVIRONMENT,
    };
  }

  const year = String(draft.year);
  const jsonPath = `tef_master_data_${year}.json`;
  let publishAttempted = false;
  try {
    let sourceBuffer;
    let previewBuffer;
    try {
      [[sourceBuffer], [previewBuffer]] = await Promise.all([
        bucket.file(draft.storage_path).download(),
        bucket.file(draft.preview_storage_path).download(),
      ]);
    } catch (error) {
      throw new HttpsError('failed-precondition', `ดาวน์โหลดไฟล์หลักฐานไม่สำเร็จ: ${error.message}`);
    }

    const sourcePage = Number(draft.source_page || draft.entries[0].source_page || 1);
    const evidenceRoot = `source_documents/${year}/${draftId}`;
    const isImage = draft.workflow === 'manual_image_evidence';
    const sourceName = safeFileName(draft.source_file, isImage ? 'source.jpg' : 'source.pdf');
    const sourceRepoPath = `${evidenceRoot}/${sourceName === `page-${sourcePage}.jpg` ? `original-${sourceName}` : sourceName}`;
    const previewRepoPath = `${evidenceRoot}/page-${sourcePage}.jpg`;
    const originalEntry = draft.entries[0];
    const highlight = originalEntry.source_highlight || { page: sourcePage, ...draft.highlight_box };
    const display = originalEntry.official_value?.display
      ?? originalEntry.score_display
      ?? originalEntry.r1_score
      ?? null;

    const publishedEntry = {
      ...originalEntry,
      source_draft_id: draftId,
      rank: Number(originalEntry.rank),
      discipline: draft.discipline,
      name_as_printed: originalEntry.name_as_printed || originalEntry.athlete,
      r1_score: display,
      score_display: display,
      official_value: { ...(originalEntry.official_value || {}), display },
      source_file: sourceRepoPath,
      source_pdf: isImage ? null : sourceRepoPath,
      source_image: isImage ? sourceRepoPath : null,
      source_page: sourcePage,
      source_preview_image: previewRepoPath,
      source_highlight: { page: sourcePage, ...highlight },
      needs_review: false,
      review_status: 'reviewed',
      reviewed_at: (draft.reviewed_at.toDate?.() || new Date(draft.reviewed_at)).toISOString(),
    };

    const newEvent = {
      source_draft_id: draftId,
      name: draft.event_name,
      source_file: sourceRepoPath,
      pdf_files: isImage ? [] : [sourceRepoPath],
      preview_images: [previewRepoPath],
      classes: [{
        class_name: draft.class_name,
        discipline: draft.discipline,
        date: draft.event_date || null,
        page_number: sourcePage,
        preview_image: previewRepoPath,
        entries: [publishedEntry],
      }],
    };

    // Each retry reads one immutable Git commit. The final ref update must be
    // a fast-forward from that same head, so concurrent publishes cannot lose
    // records or mix JSON, JS, HTML and evidence from different releases.
    let result;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const head = await getBranchHead(token);
      const existing = await getFile(token, jsonPath, head);
      const existingData = existing
        ? JSON.parse(existing.content)
        : { events: [] };
      if (!Array.isArray(existingData.events)) {
        throw new HttpsError('failed-precondition', 'โครงสร้างข้อมูลผลเดิมไม่ถูกต้อง');
      }
      const evidencePrefix = `source_documents/${year}/${draftId}/`;
      const previous = existingData.events.find((event) =>
        event.source_draft_id === draftId
        || (event.classes || []).some((classItem) =>
          (classItem.entries || []).some((entry) =>
            entry.source_draft_id === draftId
            || String(entry.source_file || entry.source_pdf || entry.source_image || '').startsWith(evidencePrefix)
          )
        )
      );
      const itemId = previous?.item_id ?? existingData.events.reduce(
        (maximum, event) => Math.max(maximum, Number(event.item_id) || 0), 0
      ) + 1;
      const events = previous
        ? existingData.events
        : [...existingData.events, { ...newEvent, item_id: itemId }];
      const summary = {
        ...(existingData.summary || {}),
        total_items: events.length,
        total_entries: events.reduce(
          (total, event) => total + (event.classes || []).reduce(
            (classTotal, classItem) => classTotal + (classItem.entries || []).length, 0
          ), 0
        ),
      };
      try {
        publishAttempted = true;
        const published = await publishYearToGithub(token, {
          year, summary, events, expectedHead: head,
          commitMessageSuffix: `manual result ${draftId}: ${draft.event_name}`,
          binaryFiles: [
            { path: sourceRepoPath, content: sourceBuffer },
            { path: previewRepoPath, content: previewBuffer },
          ],
        });
        result = { ...published, itemId };
        break;
      } catch (error) {
        if (error.code !== 'GITHUB_CONFLICT' || attempt === 2) throw error;
      }
    }
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(draftRef);
      if (snapshot.data()?.publish_lease_id !== leaseId) {
        throw new HttpsError('aborted', 'สถานะรายการเปลี่ยนแล้ว กรุณาตรวจสถานะและลองต่อ');
      }
      transaction.update(draftRef, {
        status: DRAFT_STATUS.PUBLISHED,
        published_at: new Date(),
        published_item_id: result.itemId,
        published_source_path: sourceRepoPath,
        published_preview_path: previewRepoPath,
        github_commits: result.commits,
        published_commit_sha: result.commitSha,
        publish_environment: PUBLISH_ENVIRONMENT,
        publish_lease_id: null,
        publish_lease_until: null,
        error: null,
      });
    });
    return { success: true, year, itemId: result.itemId, commits: result.commits, environment: PUBLISH_ENVIRONMENT };
  } catch (error) {
    // If a GitHub response was lost, retain an immutable publishing draft.
    // Retrying reconciles by draft ID before adding any result.
    await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(draftRef);
      if (snap.data()?.publish_lease_id !== leaseId) return;
      transaction.update(draftRef, {
        status: publishAttempted ? DRAFT_STATUS.PUBLISHING : DRAFT_STATUS.READY_FOR_REVIEW,
        publish_lease_id: null,
        publish_lease_until: null,
        error: String(error.message || error),
      });
    }).catch(() => {}); // An unreleased lease expires after the invocation ends.
    if (error instanceof HttpsError) throw error;
    throw new HttpsError('internal', `เผยแพร่ไม่สำเร็จ กรุณาตรวจสถานะและลองต่อ: ${error.message}`);
  }
}

module.exports = { publishYearHandler, validHighlight, safeFileName };
