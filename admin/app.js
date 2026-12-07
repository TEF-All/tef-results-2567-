// TEF Results Admin — manual metadata + PDF or image evidence workflow.
// No OCR, text extraction, or automatic result-table parsing is performed.

const FIREBASE_SDK_VERSION = '10.13.2';
const firebaseBase = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;

const { initializeApp } = await import(`${firebaseBase}/firebase-app.js`);
const {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} = await import(`${firebaseBase}/firebase-auth.js`);
const {
  getFirestore, doc, getDoc, getDocs, setDoc, collection, query, orderBy, limit, startAfter,
  onSnapshot, updateDoc, serverTimestamp, runTransaction,
} = await import(`${firebaseBase}/firebase-firestore.js`);
const {
  getStorage, ref, uploadBytes, getDownloadURL,
} = await import(`${firebaseBase}/firebase-storage.js`);
const { getFunctions, httpsCallable } = await import(`${firebaseBase}/firebase-functions.js`);

const firebaseConfig = await fetch('/__/firebase/init.json').then((response) => response.json());
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const storage = getStorage(app);
const functions = getFunctions(app, 'asia-southeast1');
const publishYearFn = httpsCallable(functions, 'publishYear');

const $ = (id) => document.getElementById(id);
const viewSignedOut = $('viewSignedOut');
const viewNotAllowed = $('viewNotAllowed');
const viewMain = $('viewMain');
const userBox = $('userBox');

let currentUser = null;
let currentDraftId = null;
const publishingDrafts = new Set();
let currentDraftUnsub = null;
let draftListUnsub = null;
const draftCache = new Map();
const DRAFT_PAGE_SIZE = 40;
let draftPageCursor = null;
let draftPageHasMore = true;
let draftListInitialized = false;
let draftListLoading = false;
let draftListGeneration = 0;
let draftOlderRequested = false;
let entryDirty = false;
let pdfjsLib = null;
let pdfDocument = null;
let sourceFile = null;
let sourceType = null;
let renderSequence = 0;
let highlightBox = null;
let dragStart = null;
let editingDraft = null;
let editorBusy = false;
let evidenceRendering = false;
let pageRenderTask = Promise.resolve();
let reviewDirty = false;
let reviewEditVersion = 0;
let reviewFieldsDraftId = null;
let reviewRenderSequence = 0;

function updateEditorControls() {
  for (const control of $('uploadForm').querySelectorAll('input, select, button')) {
    control.disabled = editorBusy;
  }
  $('fFile').disabled = editorBusy || evidenceRendering || Boolean(editingDraft);
  $('fFile').required = !editingDraft && !sourceFile;
  $('continueEntryOption').hidden = Boolean(editingDraft);
  $('btnCancelEdit').disabled = editorBusy || evidenceRendering;
  $('btnUpload').disabled = editorBusy || evidenceRendering;
  if (!editorBusy) updatePageButtons();
  $('btnUpload').textContent = editingDraft
    ? 'บันทึกการแก้ไขฉบับร่างนี้'
    : 'บันทึกข้อมูลและอัปโหลดหลักฐาน';
  $('entryHeading').textContent = editingDraft ? 'แก้ไขฉบับร่างเดิม' : 'ผลการแข่งขันใหม่';
  $('editingNotice').hidden = !editingDraft;
  const reviewLocked = Boolean(editingDraft) || editorBusy || publishingDrafts.has(currentDraftId);
  const canEdit = $('reviewPanel').dataset.editable === 'true';
  $('btnSaveEdits').disabled = reviewLocked || !canEdit;
  $('btnEditEvidence').disabled = reviewLocked || !canEdit;
  for (const control of $('reviewPanel').querySelectorAll('input, select')) {
    control.disabled = reviewLocked || !canEdit;
  }
  $('btnConfirmImport').disabled = reviewLocked || $('btnConfirmImport').dataset.allowed !== 'true';
}

function resetEditor() {
  editingDraft = null;
  editorBusy = false;
  evidenceRendering = false;
  renderSequence++;
  pdfDocument = null;
  sourceFile = null;
  sourceType = null;
  $('uploadForm').reset();
  entryDirty = false;
  $('retainedEvidence').hidden = true;
  $('duplicateWarning').hidden = true;
  $('fYear').value = '2569';
  $('pdfSetup').hidden = true;
  clearHighlight();
  updateEditorControls();
}

$('btnCancelEdit').addEventListener('click', resetEditor);
$('uploadForm').addEventListener('input', () => {
  entryDirty = true;
  updateDuplicateWarning();
});
$('uploadForm').addEventListener('change', () => {
  entryDirty = true;
  updateDuplicateWarning();
});
for (const id of ['draftSearch', 'draftYearFilter', 'draftStatusFilter']) {
  $(id).addEventListener(id === 'draftSearch' ? 'input' : 'change', renderDraftList);
}
$('btnLoadMoreDrafts').addEventListener('click', loadMoreDrafts);
window.addEventListener('beforeunload', (event) => {
  if (!reviewDirty && !entryDirty && !editingDraft) return;
  event.preventDefault();
  event.returnValue = '';
});
for (const control of $('reviewPanel').querySelectorAll('input, select')) {
  control.addEventListener('input', () => {
    reviewDirty = true;
    reviewEditVersion++;
  });
}

function showOnly(view) {
  [viewSignedOut, viewNotAllowed, viewMain].forEach((candidate) => {
    candidate.style.display = candidate === view ? 'block' : 'none';
  });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[character]));
}

function setStatus(message, kind = '') {
  const element = $('uploadStatus');
  element.textContent = message;
  element.className = `status-message ${kind}`.trim();
}

function statusLabel(status) {
  return ({
    uploading: 'กำลังอัปโหลด',
    ready_for_review: 'รอตรวจทาน',
    publishing: 'กำลังเผยแพร่',
    published: 'เผยแพร่แล้ว',
    error: 'มีข้อผิดพลาด',
    uploaded: 'ข้อมูลเดิม',
    processing: 'ข้อมูลเดิม',
  })[status] || status || 'ไม่ทราบสถานะ';
}

$('btnSignIn').addEventListener('click', () => signInWithPopup(auth, new GoogleAuthProvider()));
$('btnSignOut2').addEventListener('click', () => signOut(auth));

onAuthStateChanged(auth, async (user) => {
  currentUser = user;
  if (!user) {
    if (draftListUnsub) draftListUnsub();
    if (currentDraftUnsub) currentDraftUnsub();
    draftListGeneration++;
    draftCache.clear();
    currentDraftId = null;
    reviewDirty = false;
    resetEditor();
    showOnly(viewSignedOut);
    userBox.innerHTML = '';
    return;
  }

  const adminSnap = await getDoc(doc(db, 'admin_users', user.uid));
  if (!adminSnap.exists() || adminSnap.data().allowed !== true) {
    $('uidDisplay').textContent = user.uid;
    showOnly(viewNotAllowed);
    return;
  }

  userBox.innerHTML = `<span>${escapeHtml(user.displayName || user.email)}</span><button id="btnSignOut" class="btn">ออกจากระบบ</button>`;
  $('btnSignOut').addEventListener('click', () => signOut(auth));
  showOnly(viewMain);
  watchDraftList();
});

async function loadPdfJs() {
  if (pdfjsLib) return pdfjsLib;
  const version = '4.10.38';
  pdfjsLib = await import(`https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${version}/pdf.min.mjs`);
  pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${version}/pdf.worker.min.mjs`;
  return pdfjsLib;
}

$('fFile').addEventListener('change', async () => {
  if (editingDraft || editorBusy) return;
  const file = $('fFile').files[0];
  if (!file) return;
  try {
    editorBusy = true;
    updateEditorControls();
    await openEvidenceFile(file);
    setStatus('เปิดหลักฐานแล้ว กรุณาลากกรอบบนชื่อนักกีฬา');
  } catch (error) {
    resetEditor();
    setStatus(`เปิดหลักฐานไม่สำเร็จ ${error.message || error}`, 'error');
  } finally {
    editorBusy = false;
    updateEditorControls();
  }
});

async function openEvidenceFile(file, pageNumber = 1, savedBox = null) {
  $('retainedEvidence').hidden = true;
  if (file.size > 25 * 1024 * 1024) throw new Error('ไฟล์ใหญ่เกิน 25 MB');
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  const imageTypes = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
  const type = isPdf ? 'pdf' : imageTypes[file.type];
  if (!type) throw new Error('รองรับไฟล์ PDF, JPG, PNG หรือ WebP');
  pdfDocument = null;
  sourceFile = file;
  sourceType = type;
  clearHighlight();
  if (isPdf) {
    const library = await loadPdfJs();
    pdfDocument = await library.getDocument({ data: await file.arrayBuffer() }).promise;
  }
  $('fSourcePage').max = String(pdfDocument?.numPages || 1);
  $('fSourcePage').value = String(pageNumber);
  $('pageTotal').textContent = `/ ${pdfDocument?.numPages || 1}`;
  $('pdfPageControls').hidden = !isPdf;
  $('pdfSetup').hidden = false;
  if (isPdf) await renderPdfPage(pageNumber);
  else await renderImage(file);
  if (savedBox) {
    highlightBox = { x: savedBox.x, y: savedBox.y, width: savedBox.width, height: savedBox.height };
    paintHighlight($('highlightBox'), highlightBox);
    $('highlightStatus').textContent = 'ตำแหน่งไฮไลต์ที่บันทึกไว้';
    $('highlightStatus').classList.add('ready');
  }
}

async function editDraftEvidence(draftId) {
  if (editingDraft || editorBusy || currentDraftId !== draftId) return;
  if (entryDirty && !window.confirm('แบบฟอร์มผลใหม่มีข้อมูลที่ยังไม่ได้บันทึก ต้องการแทนที่ด้วยฉบับร่างที่เลือกหรือไม่')) return;
  editorBusy = true;
  updateEditorControls();
  try {
    await saveEdits(draftId);
    const snapshot = await getDoc(doc(db, 'drafts', draftId));
    if (!snapshot.exists() || snapshot.data().status !== 'ready_for_review') {
      throw new Error('ฉบับร่างนี้ยังไม่พร้อมแก้ไข');
    }
    const draft = snapshot.data();
    const entry = draft.entries[0];
    editingDraft = { id: draftId, draft };
    $('editingDescription').textContent = `กำลังแก้ฉบับร่าง ${draftId} ของ ${entry.athlete} กรุณาบันทึกหรือยกเลิกก่อนเผยแพร่`;
    const fields = {
      fYear: draft.year, fDiscipline: draft.discipline, fEventName: draft.event_name,
      fClassName: draft.class_name, fEventDate: draft.event_date, fAthlete: entry.athlete,
      fRank: entry.rank, fBib: entry.bib, fHorse: entry.horse, fClub: entry.club,
      fResult: entry.official_value?.display ?? entry.score_display ?? entry.r1_score,
    };
    for (const [id, value] of Object.entries(fields)) $(id).value = value ?? '';
    const sourceUrl = await getDownloadURL(ref(storage, draft.storage_path));
    const response = await fetch(sourceUrl);
    if (!response.ok) throw new Error('ดาวน์โหลดหลักฐานเดิมไม่สำเร็จ');
    const file = new File([await response.blob()], draft.source_file, {
      type: draft.source_type === 'pdf' ? 'application/pdf' : response.headers.get('content-type'),
    });
    await openEvidenceFile(file, draft.source_page || entry.source_page || 1,
      entry.source_highlight || draft.highlight_box);
    $('uploadForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
    setStatus('เปิดฉบับร่างเดิมแล้ว เลือกหน้าและปรับกรอบ จากนั้นกดบันทึกการแก้ไข');
  } catch (error) {
    resetEditor();
    setStatus(`เปิดแก้ไขไม่สำเร็จ ${error.message || error}`, 'error');
  } finally {
    editorBusy = false;
    updateEditorControls();
  }
}

async function renderImage(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1600 / bitmap.width, 2200 / bitmap.height);
    const canvas = $('pdfCanvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d', { alpha: false }).drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    clearHighlight();
  } finally {
    bitmap.close();
  }
}

function renderPdfPage(requestedPage) {
  if (!pdfDocument) return Promise.resolve();
  const documentToRender = pdfDocument;
  const pageNumber = Math.max(1, Math.min(documentToRender.numPages, Number(requestedPage) || 1));
  const sequence = ++renderSequence;
  evidenceRendering = true;
  clearHighlight();
  updateEditorControls();
  pageRenderTask = pageRenderTask.catch(() => {}).then(async () => {
    if (sequence !== renderSequence) return;
    const page = await documentToRender.getPage(pageNumber);
    if (sequence !== renderSequence) return;
    const naturalViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(1.75, 980 / naturalViewport.width);
    const viewport = page.getViewport({ scale });
    const canvas = $('pdfCanvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport }).promise;
    if (sequence !== renderSequence) return;
    $('fSourcePage').value = String(pageNumber);
    clearHighlight();
    updatePageButtons();
  }).finally(() => {
    if (sequence === renderSequence) {
      evidenceRendering = false;
      updateEditorControls();
    }
  });
  return pageRenderTask;
}

function updatePageButtons() {
  const page = Number($('fSourcePage').value) || 1;
  $('btnPrevPage').disabled = !pdfDocument || page <= 1;
  $('btnNextPage').disabled = !pdfDocument || page >= pdfDocument.numPages;
}

function changeEvidencePage(pageNumber) {
  renderPdfPage(pageNumber).catch((error) => {
    setStatus(`เปิดหน้าหลักฐานไม่ได้ ${error.message || error} กรุณาเลือกหน้าใหม่ก่อนลากกรอบ`, 'error');
  });
}

$('btnPrevPage').addEventListener('click', () => changeEvidencePage(Number($('fSourcePage').value) - 1));
$('btnNextPage').addEventListener('click', () => changeEvidencePage(Number($('fSourcePage').value) + 1));
$('fSourcePage').addEventListener('change', () => changeEvidencePage($('fSourcePage').value));
$('btnClearHighlight').addEventListener('click', clearHighlight);

function pointOnCanvas(event) {
  const canvas = $('pdfCanvas');
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(rect.width, event.clientX - rect.left)),
    y: Math.max(0, Math.min(rect.height, event.clientY - rect.top)),
    width: rect.width,
    height: rect.height,
  };
}

$('pdfStage').addEventListener('pointerdown', (event) => {
  if (!sourceFile || editorBusy || evidenceRendering || event.button !== 0) return;
  event.preventDefault();
  dragStart = pointOnCanvas(event);
  $('pdfStage').setPointerCapture(event.pointerId);
  updateHighlightFromDrag(dragStart, dragStart);
});

$('pdfStage').addEventListener('pointermove', (event) => {
  if (!dragStart) return;
  updateHighlightFromDrag(dragStart, pointOnCanvas(event));
});

function finishHighlight(event) {
  if (!dragStart) return;
  updateHighlightFromDrag(dragStart, pointOnCanvas(event));
  dragStart = null;
  if (!highlightBox || highlightBox.width < 0.01 || highlightBox.height < 0.005) {
    clearHighlight();
  }
}

$('pdfStage').addEventListener('pointerup', finishHighlight);
$('pdfStage').addEventListener('pointercancel', () => {
  dragStart = null;
});

function updateHighlightFromDrag(start, end) {
  const x = Math.min(start.x, end.x) / start.width;
  const y = Math.min(start.y, end.y) / start.height;
  const width = Math.abs(end.x - start.x) / start.width;
  const height = Math.abs(end.y - start.y) / start.height;
  highlightBox = { x, y, width, height };
  entryDirty = true;
  paintHighlight($('highlightBox'), highlightBox);
  $('highlightStatus').textContent = width >= 0.01 && height >= 0.005
    ? 'บันทึกตำแหน่งไฮไลต์แล้ว'
    : 'ลากกรอบให้กว้างและสูงกว่านี้อีกเล็กน้อย';
  $('highlightStatus').classList.toggle('ready', width >= 0.01 && height >= 0.005);
}

function paintHighlight(element, box) {
  if (!box) {
    element.hidden = true;
    return;
  }
  element.hidden = false;
  element.style.left = `${box.x * 100}%`;
  element.style.top = `${box.y * 100}%`;
  element.style.width = `${box.width * 100}%`;
  element.style.height = `${box.height * 100}%`;
}

function clearHighlight() {
  highlightBox = null;
  paintHighlight($('highlightBox'), null);
  $('highlightStatus').textContent = 'ยังไม่ได้กำหนดตำแหน่งไฮไลต์';
  $('highlightStatus').classList.remove('ready');
}

function canvasToJpeg(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('สร้างภาพตัวอย่างหลักฐานไม่สำเร็จ'));
    }, 'image/jpeg', 0.9);
  });
}

$('uploadForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!currentUser || editorBusy || evidenceRendering) return;
  if (!sourceFile || !sourceType) {
    setStatus('กรุณาเลือกและเปิดไฟล์หลักฐานก่อน', 'error');
    return;
  }
  if (!highlightBox || highlightBox.width < 0.01 || highlightBox.height < 0.005) {
    setStatus('กรุณาลากกรอบบนชื่อนักกีฬาในหลักฐานก่อนบันทึก', 'error');
    return;
  }

  if (editingDraft) {
    await saveDraftEvidence();
    return;
  }
  const duplicates = updateDuplicateWarning();
  if (duplicates.length && !window.confirm(`พบผลที่อาจซ้ำ ${duplicates.length} ฉบับจากรายการที่โหลดแล้ว ต้องการบันทึกฉบับร่างใหม่อีกฉบับหรือไม่`)) return;
  const continueEntry = $('fContinueEntry').checked;
  editorBusy = true;
  updateEditorControls();
  const draftId = crypto.randomUUID();
  const pageNumber = Number($('fSourcePage').value);
  const storagePath = `uploads/${draftId}/source.${sourceType}`;
  const previewStoragePath = `uploads/${draftId}/page-${pageNumber}.jpg`;

  try {
    setStatus('กำลังเตรียมภาพหน้าหลักฐาน...');
    const previewBlob = await canvasToJpeg($('pdfCanvas'));

    await setDoc(doc(db, 'drafts', draftId), {
      workflow: sourceType === 'pdf' ? 'manual_pdf_evidence' : 'manual_image_evidence',
      year: $('fYear').value,
      discipline: $('fDiscipline').value,
      event_name: $('fEventName').value.trim(),
      class_name: $('fClassName').value.trim(),
      event_date: $('fEventDate').value || null,
      source_file: sourceFile.name,
      source_type: sourceType,
      source_page: pageNumber,
      storage_path: storagePath,
      preview_storage_path: previewStoragePath,
      highlight_box: highlightBox,
      status: 'uploading',
      created_by: currentUser.uid,
      created_at: serverTimestamp(),
      entries: [buildManualEntry(pageNumber)],
    });

    setStatus('กำลังอัปโหลดไฟล์และภาพหน้าหลักฐาน...');
    await Promise.all([
      uploadBytes(ref(storage, storagePath), sourceFile, { contentType: sourceType === 'pdf' ? 'application/pdf' : sourceFile.type }),
      uploadBytes(ref(storage, previewStoragePath), previewBlob, { contentType: 'image/jpeg' }),
    ]);

    await updateDoc(doc(db, 'drafts', draftId), {
      status: 'ready_for_review',
      uploaded_at: serverTimestamp(),
      error: null,
    });

    renderDraftList();
    entryDirty = false;
    if (continueEntry) {
      prepareNextEntry();
      setStatus('บันทึกฉบับร่างแล้ว กรอกคนถัดไปและลากกรอบชื่อใหม่ก่อนบันทึก', 'success');
      $('fAthlete').focus();
    } else {
      resetEditor();
      setStatus('บันทึกสำเร็จ กรุณาตรวจตัวอย่างด้านล่างก่อนเผยแพร่', 'success');
      openDraft(draftId);
    }
  } catch (error) {
    setStatus(`บันทึกไม่สำเร็จ: ${error.message || error}`, 'error');
    try {
      await updateDoc(doc(db, 'drafts', draftId), {
        status: 'error', error: String(error.message || error),
      });
    } catch (_) {
      // The draft may not have been created yet.
    }
  } finally {
    editorBusy = false;
    updateEditorControls();
  }
});

function prepareNextEntry() {
  for (const id of ['fAthlete', 'fRank', 'fBib', 'fHorse', 'fClub', 'fResult']) $(id).value = '';
  clearHighlight();
  entryDirty = false;
  $('duplicateWarning').hidden = true;
  $('retainedEvidence').textContent = `ใช้เอกสารเดิม ${sourceFile.name} หน้า ${$('fSourcePage').value} กรุณาลากกรอบชื่อคนถัดไป`;
  $('retainedEvidence').hidden = false;
  $('fFile').required = false;
}

function normalizedValue(value) {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function updateDuplicateWarning() {
  const athlete = normalizedValue($('fAthlete').value);
  const matches = [];
  if (athlete) {
    for (const [id, draft] of draftCache) {
      if (id === editingDraft?.id) continue;
      if (String(draft.year ?? '') !== $('fYear').value
        || normalizedValue(draft.event_name) !== normalizedValue($('fEventName').value)
        || normalizedValue(draft.class_name) !== normalizedValue($('fClassName').value)
        || normalizedValue(draft.discipline) !== normalizedValue($('fDiscipline').value)) continue;
      if ((Array.isArray(draft.entries) ? draft.entries : []).some((entry) => normalizedValue(entry.athlete) === athlete
        && normalizedValue(entry.horse) === normalizedValue($('fHorse').value))) matches.push(id);
    }
  }
  $('duplicateWarning').hidden = !matches.length;
  $('duplicateWarning').textContent = matches.length
    ? `พบผลที่อาจซ้ำ ${matches.length} ฉบับ เมื่อเทียบชื่อ ม้า ปี รายการ ประเภท และ Class ใน ${draftCache.size} ฉบับที่โหลดแล้ว กรุณาตรวจรายการเดิมก่อนบันทึก`
    : '';
  return matches;
}

async function saveDraftEvidence() {
  const editing = editingDraft;
  const pageNumber = Number($('fSourcePage').value);
  const box = { ...highlightBox };
  const entry = { ...editing.draft.entries[0], ...buildManualEntry(pageNumber) };
  const metadata = {
    year: $('fYear').value, discipline: $('fDiscipline').value,
    event_name: $('fEventName').value.trim(), class_name: $('fClassName').value.trim(),
    event_date: $('fEventDate').value || null,
  };
  editorBusy = true;
  updateEditorControls();
  const previewPath = `uploads/${editing.id}/page-${pageNumber}-${crypto.randomUUID()}.jpg`;
  try {
    const preview = await canvasToJpeg($('pdfCanvas'));
    await uploadBytes(ref(storage, previewPath), preview, { contentType: 'image/jpeg' });
    await runTransaction(db, async (transaction) => {
      const draftRef = doc(db, 'drafts', editing.id);
      const snapshot = await transaction.get(draftRef);
      const draft = snapshot.data();
      if (!snapshot.exists() || draft.status !== 'ready_for_review') {
        throw new Error('สถานะฉบับร่างเปลี่ยนแล้ว กรุณาเปิดรายการใหม่');
      }
      if (draft.preview_storage_path !== editing.draft.preview_storage_path
        || JSON.stringify(draft.entries) !== JSON.stringify(editing.draft.entries)
        || draft.edited_at?.toMillis() !== editing.draft.edited_at?.toMillis()) {
        throw new Error('มีการแก้ไขฉบับร่างจากที่อื่น กรุณาเปิดรายการใหม่');
      }
      transaction.update(draftRef, {
        ...metadata, source_page: pageNumber, highlight_box: box,
        preview_storage_path: previewPath, entries: [entry], edited_at: serverTimestamp(),
      });
    });
    resetEditor();
    reviewDirty = false;
    openDraft(editing.id);
    setStatus('บันทึกหน้าและกรอบในฉบับร่างเดิมแล้ว กรุณาตรวจภาพก่อนเผยแพร่', 'success');
  } catch (error) {
    resetEditor();
    setStatus(`บันทึกการแก้ไขไม่ได้ ${error.message || error} กรุณาเปิดฉบับร่างเพื่อตรวจข้อมูลที่บันทึกไว้`, 'error');
  } finally {
    editorBusy = false;
    updateEditorControls();
  }
}

function buildManualEntry(pageNumber) {
  const display = $('fResult').value.trim() || null;
  return {
    rank: Number($('fRank').value),
    bib: $('fBib').value.trim() || null,
    athlete: $('fAthlete').value.trim(),
    name_as_printed: $('fAthlete').value.trim(),
    horse: $('fHorse').value.trim() || null,
    club: $('fClub').value.trim() || null,
    discipline: $('fDiscipline').value,
    status: null,
    r1_score: display,
    score_display: display,
    official_value: { display },
    source_file: sourceFile.name,
    source_page: pageNumber,
    source_highlight: { page: pageNumber, ...highlightBox },
    needs_review: false,
    review_status: 'manually_entered',
  };
}

function watchDraftList() {
  if (draftListUnsub) draftListUnsub();
  const generation = ++draftListGeneration;
  draftCache.clear();
  draftPageCursor = null;
  draftPageHasMore = true;
  draftListInitialized = false;
  draftOlderRequested = false;
  draftListLoading = true;
  $('draftListError').textContent = '';
  renderDraftList();
  const draftsQuery = query(collection(db, 'drafts'), orderBy('created_at', 'desc'), limit(DRAFT_PAGE_SIZE));
  draftListUnsub = onSnapshot(draftsQuery, (snapshot) => {
    if (generation !== draftListGeneration) return;
    for (const draftSnapshot of snapshot.docs) draftCache.set(draftSnapshot.id, draftSnapshot.data());
    if (!draftPageCursor && snapshot.docs.length) draftPageCursor = snapshot.docs[snapshot.docs.length - 1];
    if (!draftOlderRequested) draftPageHasMore = snapshot.size === DRAFT_PAGE_SIZE;
    if (!draftListInitialized) draftListLoading = false;
    draftListInitialized = true;
    $('draftListError').textContent = '';
    renderDraftList();
  }, (error) => {
    if (generation !== draftListGeneration) return;
    draftListLoading = false;
    $('draftListError').textContent = `โหลดรายการล่าสุดไม่ได้ ${error.message || error}`;
    renderDraftList();
  });
}

async function loadMoreDrafts() {
  if (draftListLoading) return;
  if (!draftListInitialized) {
    watchDraftList();
    return;
  }
  if (!draftPageHasMore || !draftPageCursor) return;
  const generation = draftListGeneration;
  draftListLoading = true;
  draftOlderRequested = true;
  $('draftListError').textContent = '';
  renderDraftList();
  try {
    const snapshot = await getDocs(query(collection(db, 'drafts'), orderBy('created_at', 'desc'),
      startAfter(draftPageCursor), limit(DRAFT_PAGE_SIZE)));
    if (generation !== draftListGeneration) return;
    for (const draftSnapshot of snapshot.docs) draftCache.set(draftSnapshot.id, draftSnapshot.data());
    if (snapshot.docs.length) draftPageCursor = snapshot.docs[snapshot.docs.length - 1];
    draftPageHasMore = snapshot.size === DRAFT_PAGE_SIZE;
  } catch (error) {
    if (generation === draftListGeneration) $('draftListError').textContent = `โหลดเพิ่มไม่ได้ ${error.message || error} กดโหลดเพิ่มเพื่อลองอีกครั้ง`;
  } finally {
    if (generation === draftListGeneration) {
      draftListLoading = false;
      renderDraftList();
    }
  }
}

function draftStatusKey(draft) {
  if (!draft.status) return 'missing';
  if (!['manual_pdf_evidence', 'manual_image_evidence'].includes(draft.workflow)
    && draft.status !== 'published') return 'legacy';
  return ['uploading', 'ready_for_review', 'publishing', 'published', 'error'].includes(draft.status)
    ? draft.status : 'other';
}

function matchesDraftFilters(draft, search, year, status) {
  if (year && String(draft.year ?? '') !== (year === 'missing' ? '' : year)) return false;
  if (status && draftStatusKey(draft) !== status) return false;
  const text = [draft.event_name, draft.class_name, draft.discipline, draft.source_file,
    ...(Array.isArray(draft.entries) ? draft.entries : []).map((entry) => [entry.athlete, entry.horse, entry.bib].join(' '))].join(' ');
  return normalizedValue(text).includes(normalizedValue(search));
}

function renderDraftList() {
  const yearSelect = $('draftYearFilter');
  const selectedYear = yearSelect.value;
  const years = [...new Set([...draftCache.values()].map((draft) => String(draft.year ?? '')).filter(Boolean))].sort().reverse();
  yearSelect.innerHTML = '<option value="">ทุกปี</option>'
    + years.map((year) => `<option value="${escapeHtml(year)}">${escapeHtml(year)}</option>`).join('')
    + '<option value="missing">ไม่ระบุปี</option>';
  yearSelect.value = selectedYear;
  const list = $('draftList');
  list.innerHTML = '';
  const visible = [...draftCache].filter(([, draft]) => matchesDraftFilters(draft,
    $('draftSearch').value, yearSelect.value, $('draftStatusFilter').value));
  visible.sort((a, b) => (b[1].created_at?.toMillis?.() || 0) - (a[1].created_at?.toMillis?.() || 0)
    || b[0].localeCompare(a[0]));
  for (const [id, draft] of visible) {
    const entry = Array.isArray(draft.entries) ? draft.entries[0] : null;
    const key = draftStatusKey(draft);
    const displayStatus = key === 'legacy' ? 'ข้อมูลเดิม' : key === 'missing' ? 'ไม่ระบุสถานะ' : statusLabel(draft.status);
    const item = document.createElement('li');
    item.className = id === currentDraftId ? 'active' : '';
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.setAttribute('aria-current', String(id === currentDraftId));
    item.innerHTML = `<div><strong>${escapeHtml(entry?.athlete || draft.event_name || '(ไม่มีชื่อ)')}</strong>
      <span>${escapeHtml(draft.event_name || '')} · ${escapeHtml(draft.class_name || draft.discipline || '')}</span></div>
      <span class="status-badge ${escapeHtml(draft.status)}">${escapeHtml(displayStatus)}</span>`;
    item.addEventListener('click', () => openDraft(id));
    item.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openDraft(id); }
    });
    list.appendChild(item);
  }
  if (!visible.length) list.innerHTML = `<li class="empty-list">${draftListLoading ? 'กำลังโหลดรายการ' : 'ไม่พบรายการในข้อมูลที่โหลด ลองเปลี่ยนตัวกรองหรือโหลดเพิ่ม'}</li>`;
  $('draftListScope').textContent = `แสดง ${visible.length} จาก ${draftCache.size} ฉบับที่โหลด ค้นและกรองเฉพาะรายการที่โหลดแล้ว เรียงตามวันที่สร้าง`;
  const loadButton = $('btnLoadMoreDrafts');
  loadButton.disabled = draftListLoading || (draftListInitialized && !draftPageHasMore);
  loadButton.textContent = draftListLoading ? 'กำลังโหลด...' : !draftListInitialized
    ? 'ลองโหลดรายการอีกครั้ง' : draftPageHasMore ? 'โหลดเพิ่ม 40 รายการ' : 'โหลดถึงรายการสุดท้ายที่มีวันที่สร้างแล้ว';
  updateDuplicateWarning();
}

function openDraft(draftId) {
  if (currentDraftId !== draftId) {
    if (editorBusy) { setStatus('กรุณารอการบันทึกหรือเปิดหลักฐานให้เสร็จก่อนเปลี่ยนรายการ'); return; }
    if ((reviewDirty || editingDraft) && !window.confirm('มีการแก้ไขฉบับร่างที่ยังไม่ได้บันทึก ต้องการยกเลิกการแก้ไขแล้วเปิดรายการอื่นหรือไม่')) return;
    if (editingDraft) resetEditor();
    reviewDirty = false;
    reviewEditVersion++;
    reviewFieldsDraftId = null;
  }
  currentDraftId = draftId;
  renderDraftList();
  if (currentDraftUnsub) currentDraftUnsub();
  $('reviewPanel').style.display = 'block';
  $('reviewPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  currentDraftUnsub = onSnapshot(doc(db, 'drafts', draftId), (snapshot) => {
    if (snapshot.exists()) renderReview(draftId, snapshot.data());
  });
}

async function renderReview(draftId, draft) {
  if (currentDraftId !== draftId) return;
  const sequence = ++reviewRenderSequence;
  draftCache.set(draftId, draft);
  renderDraftList();
  const entry = Array.isArray(draft.entries) ? draft.entries[0] || {} : {};
  const isManualWorkflow = ['manual_pdf_evidence', 'manual_image_evidence'].includes(draft.workflow);
  $('reviewTitle').textContent = entry.athlete || draft.event_name || '(ไม่มีชื่อ)';
  $('reviewMeta').textContent = `ปี ${draft.year || '-'} · หน้า ${entry.source_page || draft.source_page || '-'} · ${statusLabel(draft.status)}` +
    (isManualWorkflow ? '' : ' · ข้อมูล OCR เดิม เผยแพร่ด้วยระบบใหม่นี้ไม่ได้');
  if (reviewFieldsDraftId !== draftId || !reviewDirty) {
  $('rEventName').value = draft.event_name || '';
  $('rClassName').value = draft.class_name || draft.event_name || '';
  $('rDiscipline').value = draft.discipline || entry.discipline || 'Jumping';
  $('rAthlete').value = entry.athlete || '';
  $('rRank').value = entry.rank ?? '';
  $('rResult').value = entry.official_value?.display ?? entry.score_display ?? entry.r1_score ?? '';

    reviewFieldsDraftId = draftId;
  }

  $('btnSaveEdits').onclick = () => saveEdits(draftId).catch((error) => setStatus(`บันทึกข้อความไม่ได้ ${error.message || error}`, 'error'));
  $('btnEditEvidence').onclick = () => editDraftEvidence(draftId);
  $('btnConfirmImport').onclick = () => confirmImport(draftId);
  const locked = draft.status === 'published' || draft.status === 'publishing' || !isManualWorkflow
    || publishingDrafts.has(draftId);
  $('btnSaveEdits').disabled = locked || Boolean(editingDraft) || editorBusy;
  $('btnEditEvidence').disabled = locked || draft.status !== 'ready_for_review' || Boolean(editingDraft) || editorBusy;
  for (const control of $('reviewPanel').querySelectorAll('input, select')) {
    control.disabled = locked || Boolean(editingDraft) || editorBusy;
  }
  $('reviewPanel').dataset.editable = String(!locked && draft.status === 'ready_for_review');
  $('btnConfirmImport').dataset.status = draft.status;
  $('btnConfirmImport').dataset.allowed = String(isManualWorkflow && ['ready_for_review', 'publishing'].includes(draft.status));
  $('btnConfirmImport').disabled = !['ready_for_review', 'publishing'].includes(draft.status)
    || !isManualWorkflow || publishingDrafts.has(draftId) || Boolean(editingDraft) || editorBusy;
  $('btnConfirmImport').textContent = draft.status === 'published'
    ? 'เผยแพร่แล้ว'
    : (draft.status === 'publishing'
      ? 'ตรวจสถานะและลองต่อ'
      : (isManualWorkflow ? 'เผยแพร่ไปหน้าค้นหา' : 'ข้อมูลเดิม — กรุณาสร้างใหม่'));

  const evidence = $('reviewEvidence');
  const note = $('reviewEvidenceNote');
  evidence.hidden = true;
  note.textContent = '';
  if (!draft.preview_storage_path) {
    note.textContent = isManualWorkflow
      ? 'รายการนี้ไม่มีภาพหน้าหลักฐานที่บันทึกไว้'
      : 'รายการ OCR เดิมไม่มีภาพหน้าและตำแหน่งไฮไลต์ กรุณาสร้างรายการใหม่ด้วยแบบฟอร์มด้านบน';
    return;
  }

  try {
    const imageUrl = await getDownloadURL(ref(storage, draft.preview_storage_path));
    if (currentDraftId !== draftId || sequence !== reviewRenderSequence) return;
    const image = $('reviewImage');
    image.src = imageUrl;
    $('reviewHighlightName').textContent = entry.athlete || 'ชื่อนักกีฬา';
    const box = entry.source_highlight || draft.highlight_box;
    paintHighlight($('reviewHighlight'), box);
    evidence.hidden = false;
    note.textContent = box ? 'กรอบสีเหลืองนี้จะปรากฏในหน้าค้นหาและงานพิมพ์' : 'ยังไม่มีตำแหน่งไฮไลต์สำหรับรายการนี้';
  } catch (error) {
    if (currentDraftId === draftId && sequence === reviewRenderSequence) {
      note.textContent = `เปิดภาพหลักฐานไม่สำเร็จ ${error.message || error}`;
    }
  }
}

function captureReviewEdits() {
  return {
    event_name: $('rEventName').value.trim(), class_name: $('rClassName').value.trim(),
    discipline: $('rDiscipline').value, athlete: $('rAthlete').value.trim(),
    rank: Number($('rRank').value), display: $('rResult').value.trim() || null,
  };
}

async function saveEdits(draftId, values = captureReviewEdits(), editVersion = reviewEditVersion) {
  if (currentDraftId !== draftId) throw new Error('กรุณาเปิดฉบับร่างที่ต้องการแก้ไข');
  const snapshot = await getDoc(doc(db, 'drafts', draftId));
  if (!snapshot.exists()) throw new Error('ไม่พบฉบับร่าง');
  const draft = snapshot.data();
  if (draft.status !== 'ready_for_review') throw new Error('ฉบับร่างนี้แก้ข้อความไม่ได้ในขณะนี้');
  const entries = Array.isArray(draft.entries) ? [...draft.entries] : [];
  const current = entries[0] || {};
  entries[0] = {
    ...current, athlete: values.athlete, name_as_printed: values.athlete,
    rank: values.rank, discipline: values.discipline,
    r1_score: values.display, score_display: values.display,
    official_value: { ...(current.official_value || {}), display: values.display },
    needs_review: false, review_status: 'manually_entered',
  };
  await updateDoc(doc(db, 'drafts', draftId), {
    event_name: values.event_name, class_name: values.class_name,
    discipline: values.discipline, entries, edited_at: serverTimestamp(),
  });
  if (currentDraftId === draftId && editVersion === reviewEditVersion) reviewDirty = false;
}

async function confirmImport(draftId) {
  if (publishingDrafts.has(draftId) || editingDraft || editorBusy || currentDraftId !== draftId) return;
  const values = captureReviewEdits();
  const editVersion = reviewEditVersion;
  publishingDrafts.add(draftId);
  updateEditorControls();
  const button = $('btnConfirmImport');
  button.disabled = true;
  button.textContent = 'กำลังส่งข้อมูล...';
  try {
    const snapshot = await getDoc(doc(db, 'drafts', draftId));
    if (!snapshot.exists()) throw new Error('ไม่พบรายการที่ต้องการเผยแพร่');
    const draft = snapshot.data();
    if (draft.status === 'ready_for_review') {
      if (currentDraftId !== draftId) throw new Error('เปลี่ยนฉบับร่างแล้ว กรุณาเลือกเผยแพร่อีกครั้ง');
      await saveEdits(draftId, values, editVersion);
    }
    const athlete = draft.status === 'ready_for_review'
      ? values.athlete
      : draft.entries?.[0]?.athlete || '';
    const result = await publishYearFn({ draftId });
    const environment = result.data.environment
      || (firebaseConfig.projectId === 'tef-result' ? 'production' : 'staging');
    if (environment !== 'production') {
      setStatus(`ส่งข้อมูลไป GitHub ของระบบทดสอบแล้ว ปี ${result.data.year} รายการที่ ${result.data.itemId} กรุณาตรวจปลายทางทดสอบ`, 'success');
      return;
    }
    setStatus(`ส่งข้อมูลปี ${result.data.year} รายการที่ ${result.data.itemId} ไป GitHub แล้ว · รอ GitHub Pages อัปเดตก่อนตรวจผลบนเว็บผู้ชม `, 'success');
    const link = document.createElement('a');
    link.href = `https://tef-all.github.io/tef-results-2567-/?year=${encodeURIComponent(result.data.year)}&athlete=${encodeURIComponent(athlete)}`;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'ตรวจผลบนเว็บผู้ชม';
    $('uploadStatus').appendChild(link);
  } catch (error) {
    setStatus(`ยังยืนยันผลการเผยแพร่ไม่ได้: ${error.message || error} · กดเผยแพร่หรือตรวจสถานะและลองต่อเพื่อดำเนินการกับรายการเดิม`, 'error');
  } finally {
    publishingDrafts.delete(draftId);
    if (currentDraftId === draftId) {
      try {
        const snapshot = await getDoc(doc(db, 'drafts', draftId));
        if (snapshot.exists() && currentDraftId === draftId) {
          await renderReview(draftId, snapshot.data());
        }
      } catch (_) {
        if (currentDraftId === draftId) {
          updateEditorControls();
          button.textContent = 'ตรวจสถานะและลองต่อ';
        }
      }
    }
  }
}
