# ระบบอัปโหลด PDF และกรอกผลการแข่งขันด้วยมือ

> เอกสารนี้แทนที่เวิร์กโฟลว์ OCR เดิม ระบบปัจจุบันไม่อ่านหรือแยกข้อความ/ตารางจาก PDF อัตโนมัติ

## ขั้นตอนใช้งาน

1. ผู้ดูแลเข้าสู่ระบบที่ Firebase Hosting ด้วยบัญชีที่อยู่ใน `admin_users`
2. กรอกปี รายการแข่งขัน ประเภทกีฬา Class ชื่อนักกีฬา และอันดับ พร้อมข้อมูลเสริมถ้ามี
3. เลือกไฟล์ PDF ระบบแสดงแต่ละหน้าด้วย PDF.js ในเบราว์เซอร์
4. เลือกหน้าที่มีชื่อนักกีฬาและลากกรอบให้ครอบตำแหน่งชื่อ
5. ระบบอัปโหลด PDF ต้นฉบับและภาพ JPEG ของหน้าที่เลือกไป Firebase Storage แล้วสร้าง draft ใน Firestore
6. ผู้ดูแลตรวจตัวอย่างและกดเผยแพร่
7. Cloud Function `publishYear` นำ PDF, JPEG และ metadata ที่กรอกแล้วไปเก็บใน GitHub repository พร้อมอัปเดตไฟล์ข้อมูลของปีนั้น
8. หน้า GitHub Pages ค้นชื่อนักกีฬาได้ และปุ่ม “ดูหลักฐาน” จะแสดงหน้าต้นฉบับพร้อมกรอบไฮไลต์ที่บันทึกไว้ รวมถึงพิมพ์พร้อมไฮไลต์ได้

## โครงสร้างข้อมูลหลักฐานต่อรายการ

```json
{
  "athlete": "ชื่อนักกีฬา",
  "rank": 1,
  "source_pdf": "source_documents/2569/<draft-id>/source.pdf",
  "source_page": 2,
  "source_preview_image": "source_documents/2569/<draft-id>/page-2.jpg",
  "source_highlight": {
    "page": 2,
    "x": 0.12,
    "y": 0.36,
    "width": 0.42,
    "height": 0.045
  }
}
```

ค่า `x`, `y`, `width`, `height` เป็นสัดส่วน 0–1 เทียบกับขนาดหน้ากระดาษ จึงแสดงผลได้ตรงตำแหน่งทั้งหน้าจอขนาดใหญ่ มือถือ และงานพิมพ์

## ความเข้ากันได้กับข้อมูลเดิม

- ข้อมูลปี 2567 และ 2569 ที่มีอยู่เดิมไม่ถูกแก้หรือลบ
- รายการเดิมยังค้นหาและแสดงตารางได้ตามปกติ
- รายการเดิมที่ไม่มี `source_preview_image` หรือ `source_highlight` จะแจ้งว่าไม่มีภาพ/ตำแหน่งไฮไลต์ และยังเปิด PDF เดิมได้ถ้ามีไฟล์จริงอยู่ใน repository
- draft ที่สร้างจาก OCR เดิมจะไม่สามารถเผยแพร่ด้วยฟังก์ชันใหม่ ต้องสร้างรายการด้วยแบบฟอร์มกรอกมือเพื่อให้มีหลักฐานครบ

## Backend ที่ใช้งาน

- Firebase Authentication + Firestore allowlist
- Firebase Storage เก็บ PDF และ JPEG ชั่วคราวก่อนเผยแพร่
- Cloud Function `publishYear` เพียงฟังก์ชันเดียว
- GitHub Pages เป็น public site แบบ static

ไม่มี dependency `@google-cloud/vision`, `pdf-parse`, `ocr.js`, `tableParser.js` หรือ `extractDraft`

## Deploy

```text
firebase deploy --only functions,hosting,firestore:rules,storage --force
```

ต้องมี `GITHUB_TOKEN` secret เดิมที่มีสิทธิ์ Contents: read/write ใน repository `TEF-All/tef-results-2567-`

## Publication reliability and isolated testing

The callable now publishes the original evidence, preview, yearly JSON/JS and
HTML changes in one Git commit. A non-fast-forward branch update rebuilds from
the latest snapshot, with at most three attempts. A draft ID is retained in the
published record, so a retry after a lost response reconciles the existing
record. Draft content is locked while publishing. The server owns publication
status and a four-minute lease, longer than the callable's three-minute timeout.

GitHub acceptance is distinct from a completed Pages deployment. The Admin
success message requests a public-page check after Pages updates.

Server configuration is read from environment variables, never from a callable
request:

- `TEF_PUBLISH_ENVIRONMENT`: `production`, `test`, `staging` or `development`.
- `TEF_GITHUB_OWNER`, `TEF_GITHUB_REPO`, `TEF_GITHUB_BRANCH`: target repository.
- Production project `tef-result` retains its existing default target.
- Emulators and Firebase projects other than `tef-result` require all three
  target variables and reject the production repository's `main` branch,
  including when the environment was explicitly labelled production.

For integration testing use a separate Firebase project, Storage bucket, GitHub
token scoped to the test destination, and a test repository or branch. Configure
the test viewer to load its own published data. Production data for 2567 remains
an archive and is rejected by this callable.

Run `npm ci`, `npm run lint` and `npm test` inside `functions/`.
The tests simulate lost GitHub responses, Firestore finalization failure,
concurrent drafts, immutable snapshot conflicts and protected test targets.
They use synthetic records and mock GitHub, and do not publish results.

Deploy Hosting, Functions and Firestore rules as a coordinated release.
The updated Admin delegates status changes to the callable, and the updated
rules reserve publishing metadata for the server. Verify login, draft saving,
test publication, viewer evidence and printing in the isolated environment
before a production rollout.

## Search, review metadata and continued entry

The public search normalizes Unicode and repeated whitespace, while preserving
the source spelling in displayed results. Load more shows another 300 matching
rows. The print action identifies its scope as the displayed rows, while CSV
includes all matching records for the selected year and filters. Changing the
year, query or filters clears previously selected evidence.

Public review status is read from published entry metadata. Local browser
confirmation is no longer treated as an official review. Existing
`reviewed` flags are displayed as published, `manually_entered` identifies manual
entry, and missing review metadata remains unspecified. A new confirmed publish
sets `review_status` and `reviewed_at` on the public record. Reviewer UID stays in
Firestore. Manual official values are displayed as entered, without adding a
percent sign or deriving a pass status from the sport.

The Admin loads recent drafts in pages of 40. Search, filters and duplicate
warnings describe the loaded scope. Selecting another draft with unsaved edits
asks whether to discard them. Continued entry retains the PDF, event and class,
but clears personal fields and the highlight, so each athlete requires a new
box. Firestore's ordered query includes documents with `created_at`; older
documents without that field require a separate archive inventory.

The standalone rules suite is `functions/test/firestoreRules.integration.cjs`.
It requires `firebase` and `@firebase/rules-unit-testing`, a local emulator on
127.0.0.1 and project `demo-tef-test`. It is separate from the ordinary unit
test command so running `npm test` does not require an emulator.
