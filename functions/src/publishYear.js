const { HttpsError } = require('firebase-functions/v2/https');
const { requireAdmin } = require('./auth');
const { publishYearToGithub, getFile } = require('./githubPublish');
const { DRAFT_STATUS, DISCIPLINES } = require('./schema');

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
  await requireAdmin(db, context);

  const { draftId } = data || {};
  if (!draftId || typeof draftId !== 'string') {
    throw new HttpsError('invalid-argument', 'ต้องระบุ draftId');
  }

  const draftRef = db.collection('drafts').doc(draftId);
  const draftSnap = await draftRef.get();
  if (!draftSnap.exists) throw new HttpsError('not-found', `ไม่พบ draft ${draftId}`);
  const draft = draftSnap.data();

  if (draft.status === DRAFT_STATUS.PUBLISHED) {
    throw new HttpsError('failed-precondition', 'รายการนี้เผยแพร่ไปแล้ว');
  }
  validateDraft(draft);

  const token = githubTokenSecret.value();
  if (!token) {
    throw new HttpsError('failed-precondition', 'ยังไม่ได้ตั้งค่า GITHUB_TOKEN secret');
  }

  const year = String(draft.year);
  const jsonPath = `tef_master_data_${year}.json`;
  let existing;
  try {
    existing = await getFile(token, jsonPath);
  } catch (error) {
    throw new HttpsError('internal', `อ่านข้อมูลเดิมไม่สำเร็จ: ${error.message}`);
  }
  const existingData = existing
    ? JSON.parse(existing.content)
    : { summary: { total_items: 0, total_entries: 0 }, events: [] };
  const nextItemId = (existingData.events || []).reduce(
    (maximum, event) => Math.max(maximum, Number(event.item_id) || 0),
    0
  ) + 1;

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
  const sourceRepoPath = `${evidenceRoot}/${safeFileName(draft.source_file, isImage ? 'source.jpg' : 'source.pdf')}`;
  const previewRepoPath = `${evidenceRoot}/page-${sourcePage}.jpg`;
  const originalEntry = draft.entries[0];
  const highlight = originalEntry.source_highlight || { page: sourcePage, ...draft.highlight_box };
  const display = originalEntry.official_value?.display
    || originalEntry.score_display
    || originalEntry.r1_score
    || null;

  const publishedEntry = {
    ...originalEntry,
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
    review_status: 'manually_entered',
  };

  const newEvent = {
    item_id: nextItemId,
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

  const events = [...(existingData.events || []), newEvent];
  const summary = {
    total_items: events.length,
    total_entries: events.reduce(
      (total, event) => total + (event.classes || []).reduce(
        (classTotal, classItem) => classTotal + (classItem.entries || []).length,
        0
      ),
      0
    ),
  };

  let commits;
  try {
    ({ commits } = await publishYearToGithub(token, {
      year,
      summary,
      events,
      commitMessageSuffix: `manual result ${draftId}: ${draft.event_name}`,
      binaryFiles: [
        { path: sourceRepoPath, content: sourceBuffer },
        { path: previewRepoPath, content: previewBuffer },
      ],
    }));
  } catch (error) {
    throw new HttpsError('internal', `เผยแพร่ไม่สำเร็จ: ${error.message}`);
  }

  await draftRef.update({
    status: DRAFT_STATUS.PUBLISHED,
    published_at: new Date(),
    published_item_id: nextItemId,
    published_source_path: sourceRepoPath,
    published_preview_path: previewRepoPath,
    github_commits: commits,
    error: null,
  });

  return { success: true, year, itemId: nextItemId, commits };
}

module.exports = { publishYearHandler, validHighlight, safeFileName };
