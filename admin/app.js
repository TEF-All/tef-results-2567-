// TEF Results Admin — manual metadata + PDF or image evidence workflow.
// No OCR, text extraction, or automatic result-table parsing is performed.

const FIREBASE_SDK_VERSION = '10.13.2';
const firebaseBase = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;

const { initializeApp } = await import(`${firebaseBase}/firebase-app.js`);
const {
  getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} = await import(`${firebaseBase}/firebase-auth.js`);
const {
  getFirestore, doc, getDoc, setDoc, collection, query, orderBy, limit,
  onSnapshot, updateDoc, serverTimestamp,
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
let currentDraftUnsub = null;
let draftListUnsub = null;
let pdfjsLib = null;
let pdfDocument = null;
let sourceFile = null;
let sourceType = null;
let renderSequence = 0;
let highlightBox = null;
let dragStart = null;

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
  const file = $('fFile').files[0];
  pdfDocument = null;
  sourceFile = null;
  sourceType = null;
  clearHighlight();
  $('pdfSetup').hidden = true;

  if (!file) return;
  if (file.size > 25 * 1024 * 1024) {
    setStatus('ไฟล์ใหญ่เกิน 25 MB กรุณาเลือกไฟล์ใหม่', 'error');
    $('fFile').value = '';
    return;
  }
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  const imageTypes = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
  const imageType = imageTypes[file.type];
  if (!isPdf && !imageType) {
    setStatus('รองรับไฟล์ PDF, JPG, PNG หรือ WebP', 'error');
    $('fFile').value = '';
    return;
  }

  try {
    setStatus('กำลังเปิดตัวอย่างหลักฐาน...');
    sourceFile = file;
    sourceType = isPdf ? 'pdf' : imageType;
    if (isPdf) {
      const library = await loadPdfJs();
      const bytes = await file.arrayBuffer();
      pdfDocument = await library.getDocument({ data: bytes }).promise;
    }
    $('fSourcePage').max = String(pdfDocument?.numPages || 1);
    $('fSourcePage').value = '1';
    $('pageTotal').textContent = `/ ${pdfDocument?.numPages || 1}`;
    $('pdfPageControls').hidden = !isPdf;
    $('pdfSetup').hidden = false;
    if (isPdf) await renderPdfPage(1);
    else await renderImage(file);
    setStatus('เปิดหลักฐานแล้ว กรุณาลากกรอบบนชื่อนักกีฬา');
  } catch (error) {
    sourceFile = null;
    sourceType = null;
    $('pdfSetup').hidden = true;
    setStatus(`เปิดหลักฐานไม่สำเร็จ: ${error.message || error}`, 'error');
    $('fFile').value = '';
  }
});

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

async function renderPdfPage(requestedPage) {
  if (!pdfDocument) return;
  const pageNumber = Math.max(1, Math.min(pdfDocument.numPages, Number(requestedPage) || 1));
  $('fSourcePage').value = String(pageNumber);
  const sequence = ++renderSequence;
  const page = await pdfDocument.getPage(pageNumber);
  const naturalViewport = page.getViewport({ scale: 1 });
  const scale = Math.min(1.75, 980 / naturalViewport.width);
  const viewport = page.getViewport({ scale });
  const canvas = $('pdfCanvas');
  const context = canvas.getContext('2d', { alpha: false });
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  await page.render({ canvasContext: context, viewport }).promise;
  if (sequence !== renderSequence) return;
  clearHighlight();
  updatePageButtons();
}

function updatePageButtons() {
  const page = Number($('fSourcePage').value) || 1;
  $('btnPrevPage').disabled = !pdfDocument || page <= 1;
  $('btnNextPage').disabled = !pdfDocument || page >= pdfDocument.numPages;
}

$('btnPrevPage').addEventListener('click', () => renderPdfPage(Number($('fSourcePage').value) - 1));
$('btnNextPage').addEventListener('click', () => renderPdfPage(Number($('fSourcePage').value) + 1));
$('fSourcePage').addEventListener('change', () => renderPdfPage($('fSourcePage').value));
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
  if (!sourceFile || event.button !== 0) return;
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
  if (!currentUser) return;
  if (!sourceFile || !sourceType) {
    setStatus('กรุณาเลือกและเปิดไฟล์หลักฐานก่อน', 'error');
    return;
  }
  if (!highlightBox || highlightBox.width < 0.01 || highlightBox.height < 0.005) {
    setStatus('กรุณาลากกรอบบนชื่อนักกีฬาในหลักฐานก่อนบันทึก', 'error');
    return;
  }

  const button = $('btnUpload');
  button.disabled = true;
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

    setStatus('บันทึกสำเร็จ กรุณาตรวจตัวอย่างด้านล่างก่อนเผยแพร่', 'success');
    $('uploadForm').reset();
    $('fYear').value = '2569';
    $('pdfSetup').hidden = true;
    pdfDocument = null;
    sourceFile = null;
    sourceType = null;
    clearHighlight();
    openDraft(draftId);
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
    button.disabled = false;
  }
});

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
  const draftsQuery = query(collection(db, 'drafts'), orderBy('created_at', 'desc'), limit(40));
  draftListUnsub = onSnapshot(draftsQuery, (snapshot) => {
    const list = $('draftList');
    list.innerHTML = '';
    snapshot.forEach((draftSnapshot) => {
      const draft = draftSnapshot.data();
      const entry = Array.isArray(draft.entries) ? draft.entries[0] : null;
      const displayStatus = ['manual_pdf_evidence', 'manual_image_evidence'].includes(draft.workflow) || draft.status === 'published'
        ? statusLabel(draft.status)
        : 'ข้อมูล OCR เดิม';
      const item = document.createElement('li');
      item.className = draftSnapshot.id === currentDraftId ? 'active' : '';
      item.innerHTML = `
        <div><strong>${escapeHtml(entry?.athlete || draft.event_name || '(ไม่มีชื่อ)')}</strong>
        <span>${escapeHtml(draft.event_name || '')} · ${escapeHtml(draft.class_name || draft.discipline || '')}</span></div>
        <span class="status-badge ${escapeHtml(draft.status)}">${escapeHtml(displayStatus)}</span>`;
      item.addEventListener('click', () => openDraft(draftSnapshot.id));
      list.appendChild(item);
    });
    if (!list.children.length) {
      list.innerHTML = '<li class="empty-list">ยังไม่มีรายการที่บันทึก</li>';
    }
  });
}

function openDraft(draftId) {
  currentDraftId = draftId;
  if (currentDraftUnsub) currentDraftUnsub();
  $('reviewPanel').style.display = 'block';
  $('reviewPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  currentDraftUnsub = onSnapshot(doc(db, 'drafts', draftId), (snapshot) => {
    if (snapshot.exists()) renderReview(draftId, snapshot.data());
  });
}

async function renderReview(draftId, draft) {
  const entry = Array.isArray(draft.entries) ? draft.entries[0] || {} : {};
  const isManualWorkflow = ['manual_pdf_evidence', 'manual_image_evidence'].includes(draft.workflow);
  $('reviewTitle').textContent = entry.athlete || draft.event_name || '(ไม่มีชื่อ)';
  $('reviewMeta').textContent = `ปี ${draft.year || '-'} · หน้า ${entry.source_page || draft.source_page || '-'} · ${statusLabel(draft.status)}` +
    (isManualWorkflow ? '' : ' · ข้อมูล OCR เดิม เผยแพร่ด้วยระบบใหม่นี้ไม่ได้');
  $('rEventName').value = draft.event_name || '';
  $('rClassName').value = draft.class_name || draft.event_name || '';
  $('rDiscipline').value = draft.discipline || entry.discipline || 'Jumping';
  $('rAthlete').value = entry.athlete || '';
  $('rRank').value = entry.rank ?? '';
  $('rResult').value = entry.official_value?.display || entry.score_display || entry.r1_score || '';

  $('btnSaveEdits').onclick = () => saveEdits(draftId);
  $('btnConfirmImport').onclick = () => confirmImport(draftId);
  const locked = draft.status === 'published' || draft.status === 'publishing' || !isManualWorkflow;
  $('btnSaveEdits').disabled = locked;
  $('btnConfirmImport').disabled = draft.status !== 'ready_for_review' || !isManualWorkflow;
  $('btnConfirmImport').textContent = draft.status === 'published'
    ? 'เผยแพร่แล้ว'
    : (isManualWorkflow ? 'เผยแพร่ไปหน้าค้นหา' : 'ข้อมูลเดิม — กรุณาสร้างใหม่');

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
    if (currentDraftId !== draftId) return;
    const image = $('reviewImage');
    image.src = imageUrl;
    $('reviewHighlightName').textContent = entry.athlete || 'ชื่อนักกีฬา';
    const box = entry.source_highlight || draft.highlight_box;
    paintHighlight($('reviewHighlight'), box);
    evidence.hidden = false;
    note.textContent = box ? 'กรอบสีเหลืองนี้จะปรากฏในหน้าค้นหาและงานพิมพ์' : 'ยังไม่มีตำแหน่งไฮไลต์สำหรับรายการนี้';
  } catch (error) {
    note.textContent = `เปิดภาพหลักฐานไม่สำเร็จ: ${error.message || error}`;
  }
}

async function saveEdits(draftId) {
  const snapshot = await getDoc(doc(db, 'drafts', draftId));
  if (!snapshot.exists()) return;
  const draft = snapshot.data();
  const entries = Array.isArray(draft.entries) ? [...draft.entries] : [];
  const current = entries[0] || {};
  const display = $('rResult').value.trim() || null;
  entries[0] = {
    ...current,
    athlete: $('rAthlete').value.trim(),
    name_as_printed: $('rAthlete').value.trim(),
    rank: Number($('rRank').value),
    discipline: $('rDiscipline').value,
    r1_score: display,
    score_display: display,
    official_value: { ...(current.official_value || {}), display },
    needs_review: false,
    review_status: 'manually_entered',
  };
  await updateDoc(doc(db, 'drafts', draftId), {
    event_name: $('rEventName').value.trim(),
    class_name: $('rClassName').value.trim(),
    discipline: $('rDiscipline').value,
    entries,
    edited_at: serverTimestamp(),
  });
}

async function confirmImport(draftId) {
  const button = $('btnConfirmImport');
  button.disabled = true;
  button.textContent = 'กำลังเผยแพร่...';
  try {
    await saveEdits(draftId);
    await updateDoc(doc(db, 'drafts', draftId), { status: 'publishing' });
    const result = await publishYearFn({ draftId });
    setStatus(`เผยแพร่สำเร็จ: ปี ${result.data.year} รายการที่ ${result.data.itemId} · เว็บผลแข่งอาจใช้เวลาสักครู่ในการอัปเดต `, 'success');
    const link = document.createElement('a');
    link.href = `https://tef-all.github.io/tef-results-2567-/?year=${encodeURIComponent(result.data.year)}&athlete=${encodeURIComponent($('rAthlete').value.trim())}`;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'เปิดผลที่เผยแพร่';
    $('uploadStatus').appendChild(link);
  } catch (error) {
    await updateDoc(doc(db, 'drafts', draftId), {
      status: 'ready_for_review', error: String(error.message || error),
    });
    setStatus(`เผยแพร่ไม่สำเร็จ: ${error.message || error}`, 'error');
  } finally {
    button.textContent = 'เผยแพร่ไปหน้าค้นหา';
  }
}
