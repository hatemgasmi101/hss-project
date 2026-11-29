const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const STATUS_LABELS = {
  new: "مضافة",
  viewed: "تم الاطلاع عليها",
  follow_up: "تحتاج متابعة",
  complete: "مكتملة",
};
const INVOICE_FIELDS = "files(id,name,mimeType,createdTime,modifiedTime,size,appProperties),nextPageToken";

const loginCard = document.getElementById("loginCard");
const workspace = document.getElementById("workspace");
const loginForm = document.getElementById("loginForm");
const loginButton = document.getElementById("loginButton");
const invoiceStaffName = document.getElementById("invoiceStaffName");
const invoiceRows = document.getElementById("invoiceRows");
const statusFilter = document.getElementById("statusFilter");
const dateFilter = document.getElementById("dateFilter");
const sourceCanvas = document.getElementById("sourceCanvas");
const scanCanvas = document.getElementById("scanCanvas");
const cameraCaptureInput = document.getElementById("cameraCaptureInput");
const startCameraButton = document.getElementById("startCameraButton");
const retakeButton = document.getElementById("retakeButton");
const retryUploadButton = document.getElementById("retryUploadButton");
const captureMeta = document.getElementById("captureMeta");
const agendaCalendarDays = document.getElementById("agendaCalendarDays");
const agendaEvents = document.getElementById("agendaEvents");
const agendaForm = document.getElementById("agendaForm");
const agendaFormTitle = document.getElementById("agendaFormTitle");
const agendaFormMessage = document.getElementById("agendaFormMessage");
const agendaSaveEntryButton = document.getElementById("saveAgendaEntry");
const agendaSavePdfButton = document.getElementById("saveAgendaPdf");
const agendaCancelEditButton = document.getElementById("cancelAgendaEdit");

let accessToken = "";
let tokenClient;
let rootFolderId = "";
let agendaFolderId = "";
let agendaDataFileId = "";
let invoices = [];
let agendaEntries = [];
let agendaSelectedDate = localDate(new Date());
let agendaDisplayMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
let agendaEditingId = "";
let openCvPromise;
let openCv;
let capturedAt = "";
let scanImageBlob;

function showMessage(elementId, text, success = false) {
  const element = document.getElementById(elementId);
  element.textContent = text;
  element.classList.toggle("success", success);
}

function setLoggedIn(loggedIn) {
  loginCard.hidden = loggedIn;
  workspace.hidden = !loggedIn;
}

function displayError(error) {
  return error instanceof Error ? error.message : "حدث خطأ غير متوقع.";
}

function loadOpenCv() {
  if (openCv) return Promise.resolve(openCv);
  if (openCvPromise) return openCvPromise;

  openCvPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "./vendor/opencv.js";
    script.async = true;
    script.onload = async () => {
      try {
        const module = await window.cv;
        if (!module?.Mat || !module.findContours || !module.warpPerspective) {
          throw new Error("تعذر تهيئة محرك المسح المحلي.");
        }
        openCv = module;
        resolve(module);
      } catch (error) {
        reject(error);
      }
    };
    script.onerror = () => reject(new Error("تعذر تحميل مكتبة المسح المحلي."));
    document.head.append(script);
  }).catch((error) => {
    openCvPromise = undefined;
    throw error;
  });

  return openCvPromise;
}

function orderCorners(points) {
  const sortedByY = [...points].sort((a, b) => a.y - b.y);
  const top = sortedByY.slice(0, 2).sort((a, b) => a.x - b.x);
  const bottom = sortedByY.slice(2).sort((a, b) => a.x - b.x);
  return [top[0], top[1], bottom[1], bottom[0]];
}

function distance(first, second) {
  return Math.hypot(first.x - second.x, first.y - second.y);
}

function detectDocumentCorners(cv, source) {
  const scale = Math.min(1, 1000 / Math.max(source.cols, source.rows));
  const width = Math.max(1, Math.round(source.cols * scale));
  const height = Math.max(1, Math.round(source.rows * scale));
  let resized;
  let gray;
  let blurred;
  let edges;
  let contours;
  let hierarchy;

  try {
    resized = new cv.Mat();
    gray = new cv.Mat();
    blurred = new cv.Mat();
    edges = new cv.Mat();
    contours = new cv.MatVector();
    hierarchy = new cv.Mat();

    cv.resize(source, resized, new cv.Size(width, height), 0, 0, cv.INTER_AREA);
    cv.cvtColor(resized, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);
    cv.Canny(blurred, edges, 50, 150);
    cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

    let bestArea = width * height * 0.12;
    let bestPoints;
    for (let index = 0; index < contours.size(); index += 1) {
      const contour = contours.get(index);
      let approx;
      try {
        const perimeter = cv.arcLength(contour, true);
        approx = new cv.Mat();
        cv.approxPolyDP(contour, approx, perimeter * 0.02, true);
        const area = Math.abs(cv.contourArea(approx));
        if (approx.rows !== 4 || area <= bestArea || !cv.isContourConvex(approx)) continue;

        const values = approx.data32S;
        const points = [];
        for (let pointIndex = 0; pointIndex < values.length; pointIndex += 2) {
          points.push({
            x: values[pointIndex] / scale,
            y: values[pointIndex + 1] / scale,
          });
        }
        if (points.length !== 4) continue;

        bestArea = area;
        bestPoints = orderCorners(points);
      } finally {
        contour.delete();
        approx?.delete();
      }
    }

    return bestPoints;
  } finally {
    resized?.delete();
    gray?.delete();
    blurred?.delete();
    edges?.delete();
    contours?.delete();
    hierarchy?.delete();
  }
}

function processDocument(cv, inputCanvas, outputCanvas) {
  const source = cv.imread(inputCanvas);
  let points;
  let sourcePoints;
  let destinationPoints;
  let transform;
  let warped;
  let enhanced;
  try {
    points = detectDocumentCorners(cv, source);
    let scannedImage = source;
    let detected = Boolean(points);

    if (points) {
      const [topLeft, topRight, bottomRight, bottomLeft] = points;
      const targetWidth = Math.max(
        distance(topLeft, topRight),
        distance(bottomLeft, bottomRight),
      );
      const targetHeight = Math.max(
        distance(topLeft, bottomLeft),
        distance(topRight, bottomRight),
      );
      const outputScale = Math.min(1, 3000 / Math.max(targetWidth, targetHeight));
      const width = Math.max(1, Math.round(targetWidth * outputScale));
      const height = Math.max(1, Math.round(targetHeight * outputScale));

      sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, points.flatMap((point) => [point.x, point.y]));
      destinationPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [
        0, 0,
        width - 1, 0,
        width - 1, height - 1,
        0, height - 1,
      ]);
      transform = cv.getPerspectiveTransform(sourcePoints, destinationPoints);
      warped = new cv.Mat();
      cv.warpPerspective(
        source,
        warped,
        transform,
        new cv.Size(width, height),
        cv.INTER_CUBIC,
        cv.BORDER_REPLICATE,
        new cv.Scalar(),
      );
      scannedImage = warped;
    } else {
      const outputScale = Math.min(1, 3000 / Math.max(source.cols, source.rows));
      if (outputScale < 1) {
        warped = new cv.Mat();
        cv.resize(
          source,
          warped,
          new cv.Size(
            Math.round(source.cols * outputScale),
            Math.round(source.rows * outputScale),
          ),
          0,
          0,
          cv.INTER_AREA,
        );
        scannedImage = warped;
      }
    }

    enhanced = new cv.Mat();
    cv.convertScaleAbs(scannedImage, enhanced, 1.06, 2);
    cv.imshow(outputCanvas, enhanced);
    return { detected, width: outputCanvas.width, height: outputCanvas.height };
  } finally {
    source.delete();
    sourcePoints?.delete();
    destinationPoints?.delete();
    transform?.delete();
    warped?.delete();
    enhanced?.delete();
  }
}

async function loadGoogleIdentity() {
  if (window.google?.accounts?.oauth2) return;

  await new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error("تعذر تحميل تسجيل الدخول من Google."));
    document.head.append(script);
  });
}

function requestGoogleAccess() {
  const clientId = window.HATEM_PDF_CONFIG?.googleClientId || "";
  if (!clientId || clientId.startsWith("YOUR_")) {
    throw new Error("يجب إعداد معرّف Google OAuth قبل تشغيل التطبيق.");
  }

  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: DRIVE_SCOPE,
    callback: handleGoogleToken,
  });
  tokenClient.requestAccessToken({ prompt: "" });
}

async function handleGoogleToken(response) {
  if (response.error || !response.access_token) {
    showMessage("loginMessage", response.error_description || "لم يكتمل تسجيل الدخول إلى Google.");
    loginButton.disabled = false;
    return;
  }

  accessToken = response.access_token;
  try {
    rootFolderId = await findOrCreateRootFolder();
    agendaFolderId = await findOrCreateAgendaFolder();
    await loadInvoices();
    await loadAgendaEntries();
    setLoggedIn(true);
  } catch (error) {
    accessToken = "";
    rootFolderId = "";
    agendaFolderId = "";
    agendaDataFileId = "";
    setLoggedIn(false);
    showMessage("loginMessage", displayError(error));
  } finally {
    loginButton.disabled = false;
  }
}

async function driveRequest(path, options = {}) {
  if (!accessToken) throw new Error("انتهت جلسة Google. أعد الاتصال بالحساب.");

  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${accessToken}`);
  const response = await fetch(path, { ...options, headers });
  if (!response.ok) {
    let message = `تعذر إكمال الطلب (${response.status}).`;
    try {
      const result = await response.json();
      const apiError = result.error || {};
      const storageFull = apiError.errors?.some(
        (item) => item.reason === "storageQuotaExceeded",
      );
      message = storageFull
        ? "امتلأت مساحة Google Drive المتاحة. أفرغ مساحة ثم أعد المحاولة؛ لن يتم تفعيل أي ترقية مدفوعة."
        : apiError.message || message;
    } catch {
      message = `تعذر إكمال الطلب (${response.status}).`;
    }

    if (response.status === 401) {
      accessToken = "";
      rootFolderId = "";
      agendaFolderId = "";
      agendaDataFileId = "";
      setLoggedIn(false);
      showMessage("loginMessage", "انتهت جلسة Google. اتصل بالحساب مجددًا.");
    }
    throw new Error(message);
  }
  return response;
}

async function driveJson(path, options) {
  const response = await driveRequest(path, options);
  return response.json();
}

function escapeDriveQueryValue(value) {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function findOrCreateFolder(propertyKey, propertyValue, name, parentId) {
  const conditions = [
    "mimeType = 'application/vnd.google-apps.folder'",
    "trashed = false",
    `appProperties has { key='${propertyKey}' and value='${propertyValue}' }`,
  ];
  if (parentId) {
    conditions.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
  }

  const search = new URLSearchParams({
    q: conditions.join(" and "),
    spaces: "drive",
    pageSize: "100",
    fields: "files(id,name,appProperties)",
  });
  const result = await driveJson(`${DRIVE_API}/files?${search}`);
  if (result.files?.length) return result.files[0].id;

  // Fallback: match by exact folder name at the same parent level, so an
  // existing folder (renamed manually by the user) is reused instead of
  // creating a duplicate one next to it.
  const nameConditions = [
    "mimeType = 'application/vnd.google-apps.folder'",
    "trashed = false",
    `name = '${escapeDriveQueryValue(name)}'`,
  ];
  if (parentId) {
    nameConditions.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
  } else {
    nameConditions.push("'root' in parents");
  }
  const nameSearch = new URLSearchParams({
    q: nameConditions.join(" and "),
    spaces: "drive",
    pageSize: "10",
    fields: "files(id,name)",
  });
  const nameResult = await driveJson(`${DRIVE_API}/files?${nameSearch}`);
  if (nameResult.files?.length) return nameResult.files[0].id;

  const metadata = {
    name,
    mimeType: "application/vnd.google-apps.folder",
    appProperties: { [propertyKey]: propertyValue },
  };
  if (parentId) metadata.parents = [parentId];

  const created = await driveJson(`${DRIVE_API}/files?fields=id`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(metadata),
  });
  return created.id;
}

async function findOrCreateRootFolder() {
  return findOrCreateFolder(
    "invoicesRoot",
    "v1",
    "فواتير",
    undefined
  );
}

async function findOrCreateAgendaFolder() {
  return findOrCreateFolder(
    "appointmentNotes",
    "v1",
    "ملاحظات",
    undefined
  );
}

async function findOrCreateAgendaDataFile() {
  const search = new URLSearchParams({
    q: [
      `'${escapeDriveQueryValue(agendaFolderId)}' in parents`,
      "trashed = false",
      "appProperties has { key='hatemPdfKind' and value='agenda_data' }",
    ].join(" and "),
    spaces: "drive",
    pageSize: "10",
    fields: "files(id,name)",
  });
  const result = await driveJson(`${DRIVE_API}/files?${search}`);
  if (result.files?.length) return result.files[0].id;

  const boundary = `hss_agenda_${crypto.randomUUID().replace(/-/g, "")}`;
  const metadata = {
    name: "HSS-agenda-data.json",
    mimeType: "application/json",
    parents: [agendaFolderId],
    appProperties: { hatemPdfKind: "agenda_data" },
  };
  const contents = JSON.stringify({ version: 1, entries: [] }, null, 2);
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
    contents,
    `\r\n--${boundary}--`,
  ], { type: `multipart/related; boundary=${boundary}` });
  const response = await driveRequest(
    `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
  );
  const created = await response.json();
  return created.id;
}

async function loadAgendaEntries() {
  agendaDataFileId = await findOrCreateAgendaDataFile();
  const response = await driveRequest(
    `${DRIVE_API}/files/${encodeURIComponent(agendaDataFileId)}?alt=media`,
  );
  const data = await response.json();
  if (
    data.version !== 1
    || !Array.isArray(data.entries)
    || !data.entries.every((entry) => (
      entry
      && typeof entry.id === "string"
      && typeof entry.title === "string"
      && /^\d{4}-\d{2}-\d{2}$/.test(entry.date)
      && typeof entry.time === "string"
      && typeof entry.workers === "string"
      && typeof entry.notes === "string"
    ))
  ) {
    throw new Error("تعذر قراءة بيانات Agenda من Google Drive.");
  }
  agendaEntries = data.entries;
  renderAgenda();
}

async function saveAgendaEntries(entries) {
  if (!agendaDataFileId) throw new Error("ملف Agenda غير جاهز في Google Drive.");
  await driveRequest(
    `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(agendaDataFileId)}?uploadType=media`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: 1, entries }, null, 2),
    },
  );

  // Create and upload professional PDF summary
  try {
    const pdf = await createAgendaTablePdf(entries);
    await uploadAgendaTablePdf(pdf);
  } catch (error) {
    console.error("تعذر تحديث ملف الـ PDF الاحترافي للمواعيد", error);
  }
}

async function uploadAgendaTablePdf(file) {
  // Find or create "جدول المواعيد.pdf" in the agendaFolderId
  const query = `'${escapeDriveQueryValue(agendaFolderId)}' in parents and name = 'جدول المواعيد.pdf' and trashed = false`;
  const search = new URLSearchParams({ q: query, spaces: "drive", pageSize: "1", fields: "files(id)" });
  const result = await driveJson(`${DRIVE_API}/files?${search}`);
  const existingId = result.files?.length ? result.files[0].id : null;

  const boundary = `hss_agenda_table_${crypto.randomUUID().replace(/-/g, "")}`;
  const metadata = {
    name: "جدول المواعيد.pdf",
    mimeType: "application/pdf",
    ...(existingId ? {} : { parents: [agendaFolderId] }),
  };

  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
    file,
    `\r\n--${boundary}--`,
  ], { type: `multipart/related; boundary=${boundary}` });

  await driveRequest(
    `${DRIVE_UPLOAD_API}/files${existingId ? `/${encodeURIComponent(existingId)}` : ""}?uploadType=multipart&fields=id`,
    {
      method: existingId ? "PATCH" : "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
  );
}

function formatDate(value) {
  return new Intl.DateTimeFormat("ar-TN", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function localDate(value) {
  const date = new Date(value);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function makeInvoiceImageFileName(value) {
  const date = new Date(value);
  const twoDigits = (part) => String(part).padStart(2, "0");
  return `HSS-invoice-${date.getFullYear()}${twoDigits(date.getMonth() + 1)}${twoDigits(date.getDate())}-${twoDigits(date.getHours())}${twoDigits(date.getMinutes())}${twoDigits(date.getSeconds())}.jpg`;
}

function dateFromLocal(value) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function agendaMonthLabel(date) {
  return new Intl.DateTimeFormat("ar-TN", {
    month: "long",
    year: "numeric",
  }).format(date);
}

function agendaDateLabel(value) {
  return new Intl.DateTimeFormat("ar-TN", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(dateFromLocal(value));
}

function entriesForDate(date) {
  return agendaEntries
    .filter((entry) => entry.date === date)
    .sort((first, second) => first.time.localeCompare(second.time));
}

function entriesForMonth(date) {
  const prefix = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-`;
  return agendaEntries
    .filter((entry) => entry.date.startsWith(prefix))
    .sort((first, second) => first.date.localeCompare(second.date) || first.time.localeCompare(second.time));
}

function renderAgenda() {
  const agendaDateInput = document.getElementById("agendaDate");
  if (!agendaDateInput.value) agendaDateInput.value = agendaSelectedDate;
  const weekdays = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  const weekdayContainer = document.getElementById("agendaWeekdays");
  weekdayContainer.replaceChildren();
  for (const weekday of weekdays) {
    const label = document.createElement("div");
    label.className = "calendar-weekday";
    label.textContent = weekday;
    weekdayContainer.append(label);
  }

  const year = agendaDisplayMonth.getFullYear();
  const month = agendaDisplayMonth.getMonth();
  const firstDay = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const gridStart = new Date(year, month, 1 - firstDay.getDay());
  const rowCount = Math.ceil((firstDay.getDay() + daysInMonth) / 7);
  const today = localDate(new Date());
  document.getElementById("agendaMonthLabel").textContent = agendaMonthLabel(firstDay);

  const calendarFragment = document.createDocumentFragment();
  for (let index = 0; index < rowCount * 7; index += 1) {
    const date = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + index);
    const dateValue = localDate(date);
    const dayEntries = entriesForDate(dateValue);
    const dayButton = document.createElement("button");
    dayButton.type = "button";
    dayButton.className = "calendar-day";
    if (date.getMonth() !== month) dayButton.classList.add("outside");
    if (dateValue === today) dayButton.classList.add("today");
    if (dateValue === agendaSelectedDate) dayButton.classList.add("selected");
    dayButton.setAttribute("aria-label", `${agendaDateLabel(dateValue)}، ${dayEntries.length} مواعيد`);

    const dayNumber = document.createElement("span");
    dayNumber.className = "calendar-day-number";
    dayNumber.textContent = new Intl.NumberFormat("ar-TN").format(date.getDate());
    dayButton.append(dayNumber);
    if (dayEntries.length) {
      const count = document.createElement("span");
      count.className = "calendar-day-count";
      count.textContent = `${dayEntries.length} موعد`;
      dayButton.append(count);
      const preview = document.createElement("span");
      preview.className = "calendar-day-preview";
      preview.textContent = dayEntries[0].title;
      dayButton.append(preview);
    }
    dayButton.addEventListener("click", () => {
      agendaSelectedDate = dateValue;
      if (date.getMonth() !== month) {
        agendaDisplayMonth = new Date(date.getFullYear(), date.getMonth(), 1);
      }
      document.getElementById("agendaDate").value = dateValue;
      renderAgenda();
    });
    calendarFragment.append(dayButton);
  }
  agendaCalendarDays.replaceChildren(calendarFragment);

  const monthEntries = entriesForMonth(firstDay);
  const activeDays = new Set(monthEntries.map((entry) => entry.date));
  const workers = new Set(
    monthEntries.flatMap((entry) => entry.workers.split(/[,\n،]+/).map((name) => name.trim()).filter(Boolean)),
  );
  document.getElementById("agendaMonthCount").textContent = String(monthEntries.length);
  document.getElementById("agendaDaysCount").textContent = String(activeDays.size);
  document.getElementById("agendaWorkersCount").textContent = String(workers.size);

  document.getElementById("selectedAgendaDateLabel").textContent = agendaDateLabel(agendaSelectedDate);
  const dayEntries = entriesForDate(agendaSelectedDate);
  document.getElementById("selectedAgendaSummary").textContent = dayEntries.length
    ? `${dayEntries.length} موعد في هذا اليوم`
    : "أضف مواعيد وأسماء العاملين يدويًا لهذا اليوم.";
  document.getElementById("agendaEmptyState").hidden = dayEntries.length > 0;
  const eventsFragment = document.createDocumentFragment();
  for (const entry of dayEntries) {
    const card = document.createElement("article");
    card.className = "agenda-event";
    const heading = document.createElement("div");
    heading.className = "agenda-event-heading";
    const title = document.createElement("h3");
    title.textContent = entry.title;
    const time = document.createElement("span");
    time.className = "status";
    time.textContent = entry.time;
    heading.append(title, time);

    const meta = document.createElement("p");
    meta.className = "agenda-event-meta";
    meta.textContent = `العاملون: ${entry.workers}`;
    card.append(heading, meta);
    if (entry.notes) {
      const notes = document.createElement("p");
      notes.className = "agenda-event-note";
      notes.textContent = `ملاحظات: ${entry.notes}`;
      card.append(notes);
    }

    const actions = document.createElement("div");
    actions.className = "agenda-event-actions";
    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.className = "secondary";
    editButton.textContent = "تعديل";
    editButton.addEventListener("click", () => startAgendaEdit(entry));
    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "secondary";
    deleteButton.textContent = "حذف";
    deleteButton.addEventListener("click", () => deleteAgendaEntry(entry, deleteButton));
    actions.append(editButton, deleteButton);
    card.append(actions);
    eventsFragment.append(card);
  }
  agendaEvents.replaceChildren(eventsFragment);
}

function startAgendaEdit(entry) {
  agendaEditingId = entry.id;
  document.getElementById("agendaWorkTitle").value = entry.title;
  document.getElementById("agendaDate").value = entry.date;
  document.getElementById("agendaTime").value = entry.time;
  document.getElementById("agendaWorkers").value = entry.workers;
  document.getElementById("agendaNotes").value = entry.notes;
  agendaSelectedDate = entry.date;
  agendaDisplayMonth = new Date(dateFromLocal(entry.date).getFullYear(), dateFromLocal(entry.date).getMonth(), 1);
  agendaFormTitle.textContent = "تعديل الموعد";
  agendaSaveEntryButton.textContent = "حفظ التعديلات";
  agendaCancelEditButton.hidden = false;
  showMessage("agendaFormMessage", "");
  renderAgenda();
  document.getElementById("agendaWorkTitle").focus();
}

function resetAgendaForm() {
  agendaEditingId = "";
  agendaForm.reset();
  document.getElementById("agendaDate").value = agendaSelectedDate;
  agendaFormTitle.textContent = "إضافة موعد يدوي";
  agendaSaveEntryButton.textContent = "حفظ الموعد في Google Drive";
  agendaCancelEditButton.hidden = true;
}

async function deleteAgendaEntry(entry, button) {
  if (!window.confirm(`هل تريد حذف موعد «${entry.title}»؟`)) return;
  button.disabled = true;
  const nextEntries = agendaEntries.filter((candidate) => candidate.id !== entry.id);
  try {
    await saveAgendaEntries(nextEntries);
    agendaEntries = nextEntries;
    if (agendaEditingId === entry.id) resetAgendaForm();
    renderAgenda();
    showMessage("agendaFormMessage", "تم حذف الموعد.", true);
  } catch (error) {
    showMessage("agendaFormMessage", displayError(error));
    button.disabled = false;
  }
}

async function saveAgendaForm(event) {
  event.preventDefault();
  if (!agendaForm.checkValidity()) {
    showMessage("agendaFormMessage", "أكمل عنوان العمل والتاريخ والوقت وأسماء العاملين قبل الحفظ.");
    agendaForm.reportValidity();
    return;
  }
  const entry = {
    id: agendaEditingId || crypto.randomUUID(),
    title: document.getElementById("agendaWorkTitle").value.trim(),
    date: document.getElementById("agendaDate").value,
    time: document.getElementById("agendaTime").value,
    workers: document.getElementById("agendaWorkers").value.trim(),
    notes: document.getElementById("agendaNotes").value.trim(),
  };
  if (!entry.title || !entry.date || !entry.time || !entry.workers) {
    showMessage("agendaFormMessage", "أكمل عنوان العمل والتاريخ والوقت وأسماء العاملين.");
    return;
  }

  agendaSaveEntryButton.disabled = true;
  showMessage("agendaFormMessage", "جارٍ حفظ الموعد في Google Drive...");
  const nextEntries = agendaEditingId
    ? agendaEntries.map((existing) => (existing.id === agendaEditingId ? entry : existing))
    : [...agendaEntries, entry];
  try {
    await saveAgendaEntries(nextEntries);
    agendaEntries = nextEntries;
    agendaSelectedDate = entry.date;
    const selectedDate = dateFromLocal(entry.date);
    agendaDisplayMonth = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1);
    resetAgendaForm();
    renderAgenda();
    showMessage("agendaFormMessage", "تم حفظ الموعد وملاحظاته في Google Drive وعرضه في Agenda.", true);
  } catch (error) {
    showMessage("agendaFormMessage", displayError(error));
  } finally {
    agendaSaveEntryButton.disabled = false;
  }
}

function roundedRect(context, x, y, width, height, radius, fill, stroke) {
  const corner = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(x + corner, y);
  context.arcTo(x + width, y, x + width, y + height, corner);
  context.arcTo(x + width, y + height, x, y + height, corner);
  context.arcTo(x, y + height, x, y, corner);
  context.arcTo(x, y, x + width, y, corner);
  context.closePath();
  if (fill) {
    context.fillStyle = fill;
    context.fill();
  }
  if (stroke) {
    context.strokeStyle = stroke;
    context.lineWidth = 2;
    context.stroke();
  }
}

function makeReportCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = 1240;
  canvas.height = 1754;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("تعذر تجهيز صفحات تقرير Agenda.");
  context.fillStyle = "#071321";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.direction = "rtl";
  context.textAlign = "right";
  context.textBaseline = "alphabetic";
  return { canvas, context };
}

function drawReportHeader(context, title, subtitle) {
  const gradient = context.createLinearGradient(64, 50, 1176, 370);
  gradient.addColorStop(0, "#101d32");
  gradient.addColorStop(0.65, "#183858");
  gradient.addColorStop(1, "#126d70");
  roundedRect(context, 56, 48, 1128, 320, 38, gradient, "#ffffff24");
  roundedRect(context, 92, 82, 120, 120, 28, "#102b3c", "#7df5df70");
  context.fillStyle = "#8bf4dd";
  context.font = "800 42px Tahoma, Arial, sans-serif";
  context.textAlign = "center";
  context.fillText("HSS", 152, 154);
  context.textAlign = "right";
  context.fillStyle = "#84ecdc";
  context.font = "700 24px Tahoma, Arial, sans-serif";
  context.fillText("HIGH SECURITY SYSTEM", 1138, 112);
  context.fillStyle = "#ffffff";
  context.font = "800 48px Tahoma, Arial, sans-serif";
  context.fillText(title, 1138, 218, 920);
  context.fillStyle = "#d6e5f1";
  context.font = "30px Tahoma, Arial, sans-serif";
  context.fillText(subtitle, 1138, 282);
}

function wrapReportText(context, text, maxWidth) {
  const lines = [];
  for (const paragraph of String(text).split(/\r?\n/)) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && context.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

function drawAgendaMonthPage(monthDate, entries) {
  const { canvas, context } = makeReportCanvas();
  const monthLabel = agendaMonthLabel(monthDate);
  drawReportHeader(context, "جدول المواعيد والملاحظات", monthLabel);

  const activeDays = new Set(entries.map((entry) => entry.date));
  const workers = new Set(
    entries.flatMap((entry) => entry.workers.split(/[,\n،]+/).map((name) => name.trim()).filter(Boolean)),
  );
  const statCards = [
    { label: "المواعيد", value: entries.length, color: "#c7f36b" },
    { label: "أيام العمل", value: activeDays.size, color: "#ff9a82" },
    { label: "العاملون", value: workers.size, color: "#70ded1" },
  ];
  statCards.forEach((stat, index) => {
    const x = 56 + index * 382;
    roundedRect(context, x, 402, 360, 132, 24, "#101f31", "#ffffff18");
    context.textAlign = "right";
    context.fillStyle = "#b9c9d2";
    context.font = "700 26px Tahoma, Arial, sans-serif";
    context.fillText(stat.label, x + 326, 448);
    context.fillStyle = stat.color;
    context.font = "800 48px Tahoma, Arial, sans-serif";
    context.fillText(String(stat.value), x + 326, 506);
  });

  const x = 56;
  const gridWidth = 1128;
  const cellWidth = gridWidth / 7;
  const gridY = 592;
  const weekdayHeight = 68;
  const firstDay = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1);
  const daysInMonth = new Date(monthDate.getFullYear(), monthDate.getMonth() + 1, 0).getDate();
  const weekCount = Math.ceil((firstDay.getDay() + daysInMonth) / 7);
  const cellHeight = Math.min(174, 940 / weekCount);
  const weekdays = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  for (let column = 0; column < 7; column += 1) {
    const visualColumn = 6 - column;
    const cellX = x + visualColumn * cellWidth;
    roundedRect(context, cellX, gridY, cellWidth - 3, weekdayHeight, 10, "#14283a");
    context.fillStyle = "#c5d5df";
    context.font = "700 20px Tahoma, Arial, sans-serif";
    context.textAlign = "center";
    context.fillText(weekdays[column], cellX + cellWidth / 2, gridY + 43);
  }

  const start = new Date(firstDay.getFullYear(), firstDay.getMonth(), 1 - firstDay.getDay());
  for (let index = 0; index < weekCount * 7; index += 1) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
    const dateValue = localDate(date);
    const visualColumn = 6 - (index % 7);
    const row = Math.floor(index / 7);
    const cellX = x + visualColumn * cellWidth;
    const cellY = gridY + weekdayHeight + row * cellHeight;
    const insideMonth = date.getMonth() === monthDate.getMonth();
    roundedRect(
      context,
      cellX,
      cellY,
      cellWidth - 3,
      cellHeight - 3,
      8,
      insideMonth ? "#0c1b2a" : "#091724",
      "#263f52",
    );
    context.textAlign = "right";
    context.fillStyle = insideMonth ? "#eff5f7" : "#718697";
    context.font = "800 24px Tahoma, Arial, sans-serif";
    context.fillText(
      new Intl.NumberFormat("ar-TN").format(date.getDate()),
      cellX + cellWidth - 18,
      cellY + 34,
    );
    const dayEntries = entries.filter((entry) => entry.date === dateValue);
    dayEntries.slice(0, 3).forEach((entry, entryIndex) => {
      const lineY = cellY + 70 + entryIndex * 30;
      context.fillStyle = ["#c7f36b", "#ff9a82", "#70ded1"][entryIndex % 3];
      context.beginPath();
      context.arc(cellX + cellWidth - 18, lineY - 7, 5, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "#c3d0d8";
      context.font = "20px Tahoma, Arial, sans-serif";
      const title = entry.title.length > 23 ? `${entry.title.slice(0, 22)}…` : entry.title;
      context.fillText(title, cellX + cellWidth - 32, lineY, cellWidth - 46);
    });
    if (dayEntries.length > 3) {
      context.fillStyle = "#c7f36b";
      context.font = "700 18px Tahoma, Arial, sans-serif";
      context.fillText(`+${dayEntries.length - 3} مواعيد`, cellX + cellWidth - 18, cellY + cellHeight - 14);
    }
  }

  context.textAlign = "right";
  context.fillStyle = entries.length ? "#b9c9d2" : "#c7f36b";
  context.font = "26px Tahoma, Arial, sans-serif";
  context.fillText(
    entries.length ? "التفاصيل والملاحظات في الصفحات التالية." : "لا توجد مواعيد مسجلة لهذا الشهر.",
    1140,
    1690,
  );
  return canvas;
}

function drawAgendaEntryPages(entry) {
  const { canvas, context } = makeReportCanvas();
  drawReportHeader(context, entry.title, agendaDateLabel(entry.date));

  // (1-4) بطاقات التفاصيل: عنوان العمل، التاريخ، الوقت، أسماء العاملين
  const details = [
    { label: "1. عنوان العمل", value: entry.title, color: "#c7f36b" },
    { label: "2. التاريخ", value: agendaDateLabel(entry.date), color: "#70ded1" },
    { label: "3. الوقت", value: entry.time, color: "#ff9a82" },
    { label: "4. أسماء العاملين", value: entry.workers, color: "#70ded1" },
  ];

  const cardY = 414;
  const cardGap = 18;
  const cardHeight = 96;
  details.forEach((item, index) => {
    const y = cardY + index * (cardHeight + cardGap);
    roundedRect(context, 56, y, 1128, cardHeight, 18, "#101f31", "#ffffff20");

    // شريط لوني صغير على يمين البطاقة
    context.fillStyle = item.color;
    roundedRect(context, 1130, y + 18, 10, cardHeight - 36, 5, item.color, null);

    // التسمية
    context.textAlign = "right";
    context.fillStyle = "#8fa6b8";
    context.font = "700 24px Tahoma, Arial, sans-serif";
    context.fillText(item.label, 1108, y + 36);

    // القيمة (مع قصّ النصوص الطويلة)
    context.fillStyle = "#eff5f7";
    context.font = "800 32px Tahoma, Arial, sans-serif";
    const valueLines = wrapReportText(context, String(item.value || "—"), 960);
    valueLines.slice(0, 2).forEach((line, lineIndex) => {
      context.fillText(line, 1108, y + 56 + lineIndex * 34);
    });
  });

  // (5) بطاقة الملاحظات الكبيرة
  const noteText = entry.notes || "لا توجد ملاحظات لهذا الموعد.";
  context.font = "30px Tahoma, Arial, sans-serif";
  const lines = wrapReportText(context, noteText, 1010);
  const pages = [];
  const linesPerPage = 16;

  if (!lines.length) {
    roundedRect(context, 56, 940, 1128, 690, 28, "#0c1b2a", "#304a5e");
    context.textAlign = "right";
    context.fillStyle = "#ff9a82";
    context.font = "800 32px Tahoma, Arial, sans-serif";
    context.fillText("5. ملاحظات العمل أو الموقع", 1136, 998);
    context.fillStyle = "#68798a";
    context.font = "30px Tahoma, Arial, sans-serif";
    context.fillText("لا توجد ملاحظات لهذا الموعد.", 1136, 1060);
    context.fillStyle = "#84ecdc";
    context.font = "22px Tahoma, Arial, sans-serif";
    context.fillText("HIGH SECURITY SYSTEM  •  HSS", 1136, 1702);
    pages.push(canvas);
    return pages;
  }

  for (let offset = 0; offset < lines.length; offset += linesPerPage) {
    const pageLines = lines.slice(offset, offset + linesPerPage);
    const isContinuation = offset > 0;
    const pageCanvas = isContinuation ? makeReportCanvas() : { canvas, context };
    const pageContext = pageCanvas.context;
    if (isContinuation) {
      drawReportHeader(pageContext, "ملاحظات الموعد", entry.title);
    }

    const noteY = isContinuation ? 414 : 940;
    const noteHeight = isContinuation ? 1140 : 690;
    roundedRect(pageContext, 56, noteY, 1128, noteHeight, 28, "#0c1b2a", "#304a5e");

    pageContext.textAlign = "right";
    pageContext.fillStyle = "#ff9a82";
    pageContext.font = "800 32px Tahoma, Arial, sans-serif";
    pageContext.fillText(
      isContinuation ? "5. ملاحظات العمل أو الموقع — تكملة" : "5. ملاحظات العمل أو الموقع",
      1136,
      noteY + 56,
    );

    // خط فاصل رقيق تحت العنوان
    pageContext.fillStyle = "#2b4257";
    pageContext.fillRect(96, noteY + 78, 1048, 2);

    pageContext.fillStyle = "#e4edf4";
    pageContext.font = "30px Tahoma, Arial, sans-serif";
    pageLines.forEach((line, lineIndex) => {
      pageContext.fillText(line, 1136, noteY + 130 + lineIndex * 38, 1040);
    });

    pageContext.fillStyle = "#84ecdc";
    pageContext.font = "22px Tahoma, Arial, sans-serif";
    pageContext.fillText("HIGH SECURITY SYSTEM  •  HSS", 1136, 1702);
    pages.push(pageCanvas.canvas);
  }
  return pages;
}

/* ---------- جدول مواعيد منسّق (مستند مرجعي يُحدَّث تلقائياً داخل Drive) ---------- */
function makePrintCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = 1240;
  canvas.height = 1754;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("تعذر تجهيز صفحة الجدول.");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.direction = "rtl";
  context.textAlign = "right";
  context.textBaseline = "alphabetic";
  return { canvas, context };
}

function drawPrintHeader(context, subtitle) {
  // شريط علوي داكن
  const gradient = context.createLinearGradient(56, 60, 1184, 300);
  gradient.addColorStop(0, "#101d32");
  gradient.addColorStop(0.6, "#183858");
  gradient.addColorStop(1, "#126d70");
  roundedRect(context, 56, 60, 1128, 250, 28, gradient, null);

  roundedRect(context, 1000, 100, 140, 140, 26, "#0d2438", "#7df5df70");
  context.fillStyle = "#8bf4dd";
  context.font = "800 46px Tahoma, Arial, sans-serif";
  context.textAlign = "center";
  context.fillText("HSS", 1070, 192);

  context.textAlign = "right";
  context.fillStyle = "#84ecdc";
  context.font = "700 26px Tahoma, Arial, sans-serif";
  context.fillText("HIGH SECURITY SYSTEM", 960, 130);

  context.fillStyle = "#ffffff";
  context.font = "800 54px Tahoma, Arial, sans-serif";
  context.fillText("جدول المواعيد وأسماء العاملين", 960, 205);

  context.fillStyle = "#c9dbe8";
  context.font = "28px Tahoma, Arial, sans-serif";
  context.fillText(subtitle, 960, 262);
}

function drawPrintTable(context, canvas, entries, startIndex, showHeader, tableTop) {
  const right = 1184;
  const left = 56;
  const width = right - left;
  const columns = [
    { label: "التاريخ", widthRatio: 0.17 },
    { label: "الوقت", widthRatio: 0.11 },
    { label: "عنوان العمل", widthRatio: 0.24 },
    { label: "العاملون", widthRatio: 0.22 },
    { label: "ملاحظات", widthRatio: 0.26 },
  ];
  let cursor = right;
  const columnGeom = columns.map((col) => {
    const w = width * col.widthRatio;
    const geom = { ...col, x: cursor, w };
    cursor -= w;
    return geom;
  });

  let y = tableTop;
  if (showHeader) {
    roundedRect(context, left, y, width, 62, 12, "#183858", null);
    context.fillStyle = "#e9f2f8";
    context.font = "800 24px Tahoma, Arial, sans-serif";
    context.textAlign = "center";
    columnGeom.forEach((col) => {
      context.fillText(col.label, col.x - col.w / 2, y + 40);
    });
    y += 62;
  }

  const rowPadding = 14;
  const lineHeight = 30;
  const minRowHeight = 66;
  const bottomLimit = canvas.height - 90;
  const drawn = [];

  for (let index = startIndex; index < entries.length; index += 1) {
    const entry = entries[index];
    const cellTexts = [
      agendaDateLabel(entry.date),
      entry.time,
      entry.title,
      entry.workers,
      entry.notes || "—",
    ];
    context.font = "24px Tahoma, Arial, sans-serif";
    const cellLines = cellTexts.map((text, columnIndex) => (
      wrapReportText(context, String(text), columnGeom[columnIndex].w - 24)
    ));
    const maxLines = cellLines.reduce((max, lines) => Math.max(max, lines.length), 1);
    const rowHeight = Math.max(minRowHeight, maxLines * lineHeight + rowPadding * 2);

    if (y + rowHeight > bottomLimit) break;

    const zebra = (index - startIndex) % 2 === 0;
    context.fillStyle = zebra ? "#f7fafc" : "#ffffff";
    context.fillRect(left, y, width, rowHeight);

    context.fillStyle = "#dbe5ec";
    context.fillRect(left, y + rowHeight - 1, width, 1);

    context.textAlign = "right";
    columnGeom.forEach((col, columnIndex) => {
      const isTime = columnIndex === 1;
      context.fillStyle = isTime ? "#126d70" : "#1b2a38";
      context.font = isTime
        ? "800 26px Tahoma, Arial, sans-serif"
        : "24px Tahoma, Arial, sans-serif";
      cellLines[columnIndex].forEach((line, lineIndex) => {
        context.fillText(
          line,
          col.x - 12,
          y + rowPadding + lineHeight - 8 + lineIndex * lineHeight,
          col.w - 24,
        );
      });
    });

    context.fillStyle = "#e3ebf1";
    let vx = right;
    for (let c = 0; c < columnGeom.length - 1; c += 1) {
      vx -= columnGeom[c].w;
      context.fillRect(vx - 1, y, 1, rowHeight);
    }

    y += rowHeight;
    drawn.push(index);
  }

  return { nextIndex: startIndex + drawn.length, bottomY: y };
}

async function createAgendaTablePdf(entries) {
  const pages = [];
  const now = new Date();
  const sorted = [...entries].sort(
    (a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time),
  );
  const monthLabel = new Intl.DateTimeFormat("ar-TN", { month: "long", year: "numeric" }).format(now);

  let index = 0;
  let pageNumber = 0;

  if (!sorted.length) {
    const { canvas, context } = makePrintCanvas();
    drawPrintHeader(context, `${monthLabel}  •  عدد المواعيد: 0`);
    context.textAlign = "center";
    context.fillStyle = "#7d8d9b";
    context.font = "34px Tahoma, Arial, sans-serif";
    context.fillText("لا توجد مواعيد مسجلة بعد.", 620, 760);
    context.fillStyle = "#9aa8b4";
    context.font = "20px Tahoma, Arial, sans-serif";
    context.fillText(
      `HIGH SECURITY SYSTEM  •  تم التحديث: ${formatDate(now)}`,
      620,
      1716,
    );
    pages.push(canvas);
    return pdfFromCanvases(pages);
  }

  while (index < sorted.length) {
    const { canvas, context } = makePrintCanvas();
    drawPrintHeader(
      context,
      pageNumber === 0
        ? `${monthLabel}  •  عدد المواعيد: ${sorted.length}`
        : `تكملة الجدول  •  ${monthLabel}`,
    );
    const showHeader = pageNumber === 0;
    const { nextIndex } = drawPrintTable(context, canvas, sorted, index, showHeader, showHeader ? 380 : 350);

    context.textAlign = "center";
    context.fillStyle = "#9aa8b4";
    context.font = "20px Tahoma, Arial, sans-serif";
    context.fillText(
      `HIGH SECURITY SYSTEM  •  تم التحديث: ${formatDate(now)}  •  صفحة ${pageNumber + 1}`,
      620,
      1716,
    );
    pages.push(canvas);

    if (nextIndex <= index) break; // أمان: لا تقدم => أوقف
    index = nextIndex;
    pageNumber += 1;
  }

  return pdfFromCanvases(pages);
}


  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("تعذر تحويل صفحة Agenda إلى صورة داخل PDF."));
        return;
      }
      blob.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)), reject);
    }, "image/jpeg", 0.82);
  });
}

function asciiBytes(value) {
  return new TextEncoder().encode(value);
}

function joinBytes(chunks) {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

async function createAgendaPdf(monthDate, entries) {
  const pageCanvases = [drawAgendaMonthPage(monthDate, entries)];
  for (const entry of entries) pageCanvases.push(...drawAgendaEntryPages(entry));
  return pdfFromCanvases(pageCanvases);
}

async function pdfFromCanvases(pageCanvases) {
  const pageImages = [];
  for (const canvas of pageCanvases) {
    pageImages.push({
      width: canvas.width,
      height: canvas.height,
      bytes: await canvasToJpeg(canvas),
    });
  }

  const objectCount = 2 + pageImages.length * 3;
  const chunks = [asciiBytes("%PDF-1.4\n")];
  const offsets = [0];
  let byteLength = chunks[0].length;
  const addObject = (number, parts) => {
    offsets[number] = byteLength;
    const objectParts = [asciiBytes(`${number} 0 obj\n`), ...parts, asciiBytes("\nendobj\n")];
    for (const part of objectParts) {
      chunks.push(part);
      byteLength += part.length;
    }
  };
  const pageReferences = pageImages.map((_, index) => `${3 + index * 3} 0 R`).join(" ");
  addObject(1, [asciiBytes("<< /Type /Catalog /Pages 2 0 R >>")]);
  addObject(2, [asciiBytes(`<< /Type /Pages /Kids [${pageReferences}] /Count ${pageImages.length} >>`)]);

  pageImages.forEach((image, index) => {
    const pageNumber = 3 + index * 3;
    const imageNumber = pageNumber + 1;
    const contentNumber = pageNumber + 2;
    const content = asciiBytes("q\n595 0 0 842 0 0 cm\n/Im0 Do\nQ");
    addObject(pageNumber, [asciiBytes(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im0 ${imageNumber} 0 R >> >> /Contents ${contentNumber} 0 R >>`,
    )]);
    addObject(imageNumber, [
      asciiBytes(
        `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.bytes.length} >>\nstream\n`,
      ),
      image.bytes,
      asciiBytes("\nendstream"),
    ]);
    addObject(contentNumber, [
      asciiBytes(`<< /Length ${content.length} >>\nstream\n`),
      content,
      asciiBytes("\nendstream"),
    ]);
  });

  const xrefOffset = byteLength;
  let xref = `xref\n0 ${objectCount + 1}\n0000000000 65535 f \n`;
  for (let number = 1; number <= objectCount; number += 1) {
    xref += `${String(offsets[number]).padStart(10, "0")} 00000 n \n`;
  }
  chunks.push(asciiBytes(
    `${xref}trailer\n<< /Size ${objectCount + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`,
  ));
  return new Blob([joinBytes(chunks)], { type: "application/pdf" });
}

function makeAgendaPdfName(monthDate) {
  const month = `${monthDate.getFullYear()}-${String(monthDate.getMonth() + 1).padStart(2, "0")}`;
  const timestamp = new Date().toISOString().replace(/[-:]/g, "");
  return `HSS-Agenda-${month}-${timestamp}.pdf`;
}

async function uploadAgendaPdf(file, fileName, monthKey) {
  const boundary = `hss_agenda_pdf_${crypto.randomUUID().replace(/-/g, "")}`;
  const metadata = {
    name: fileName,
    mimeType: "application/pdf",
    parents: [agendaFolderId],
    appProperties: {
      hatemPdfKind: "agenda_report",
      agendaMonth: monthKey,
    },
  };
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
    file,
    `\r\n--${boundary}--`,
  ], { type: `multipart/related; boundary=${boundary}` });
  await driveRequest(
    `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
  );
}

async function saveAgendaReport() {
  agendaSavePdfButton.disabled = true;
  try {
    const entries = entriesForMonth(agendaDisplayMonth);
    showMessage("agendaFormMessage", "جارٍ إعداد تقرير PDF للشهر...");
    const pdf = await createAgendaPdf(agendaDisplayMonth, entries);
    if (pdf.size > MAX_FILE_SIZE) {
      throw new Error("تقرير PDF أكبر من 10 ميغابايت. قلّل عدد التفاصيل أو أعد المحاولة.");
    }
    const monthKey = `${agendaDisplayMonth.getFullYear()}-${String(agendaDisplayMonth.getMonth() + 1).padStart(2, "0")}`;
    await uploadAgendaPdf(pdf, makeAgendaPdfName(agendaDisplayMonth), monthKey);
    showMessage(
      "agendaFormMessage",
      `تم حفظ تقرير PDF للشهر في Google Drive (${entries.length} موعد).`,
      true,
    );
  } catch (error) {
    showMessage("agendaFormMessage", displayError(error));
  } finally {
    agendaSavePdfButton.disabled = false;
  }
}

function drawImageToCanvas(image, canvas) {
  const scale = Math.min(1, 4000 / Math.max(image.width, image.height));
  canvas.width = Math.max(1, Math.round(image.width * scale));
  canvas.height = Math.max(1, Math.round(image.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("تعذر تجهيز صورة الفاتورة على هذا الهاتف.");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
}

async function drawPhotoToCanvas(file, canvas) {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);
    try {
      drawImageToCanvas(bitmap, canvas);
    } finally {
      bitmap.close();
    }
    return;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.addEventListener("load", resolve, { once: true });
      image.addEventListener("error", () => reject(new Error("تعذر قراءة الصورة الملتقطة.")), { once: true });
      image.src = objectUrl;
    });
    drawImageToCanvas(image, canvas);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function canvasToJpegBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob || blob.type !== "image/jpeg") {
        reject(new Error("تعذر تجهيز صورة الفاتورة بصيغة JPEG."));
        return;
      }
      resolve(blob);
    }, "image/jpeg", quality);
  });
}

async function createInvoiceImage(canvas) {
  for (const quality of [0.94, 0.88, 0.82]) {
    const image = await canvasToJpegBlob(canvas, quality);
    if (image.size <= MAX_FILE_SIZE) return image;
  }
  throw new Error("حجم صورة الفاتورة يتجاوز 10 ميغابايت حتى بعد ضغطها بجودة عالية. أعد التصوير.");
}

function makeCell(text) {
  const cell = document.createElement("td");
  cell.textContent = text;
  return cell;
}

function mapDriveInvoice(file) {
  const properties = file.appProperties || {};
  const staffName = typeof properties.staffName === "string" && properties.staffName.trim()
    ? properties.staffName.trim()
    : "غير محدد";
  return {
    id: file.id,
    fileName: file.name,
    contentType: file.mimeType,
    size: Number(file.size || 0),
    staffName,
    status: STATUS_LABELS[properties.status] ? properties.status : "new",
    captureAt: properties.capturedAt || file.createdTime,
    createdAt: file.createdTime,
    createdBy: staffName,
    updatedAt: file.modifiedTime,
    updatedBy: typeof properties.updatedByName === "string" ? properties.updatedByName : "",
    appProperties: properties,
  };
}

async function listDriveInvoices() {
  const query = [
    `'${escapeDriveQueryValue(rootFolderId)}' in parents`,
    "trashed = false",
    "appProperties has { key='hatemPdfKind' and value='invoice' }",
  ].join(" and ");
  const files = [];
  let pageToken = "";

  do {
    const search = new URLSearchParams({
      q: query,
      spaces: "drive",
      pageSize: "100",
      orderBy: "createdTime desc",
      fields: INVOICE_FIELDS,
    });
    if (pageToken) search.set("pageToken", pageToken);
    const result = await driveJson(`${DRIVE_API}/files?${search}`);
    files.push(...(result.files || []));
    pageToken = result.nextPageToken || "";
  } while (pageToken);

  return files.map(mapDriveInvoice);
}

function renderInvoices() {
  const status = statusFilter.value;
  const date = dateFilter.value;
  const filtered = invoices.filter((invoice) => {
    return (!status || invoice.status === status)
      && (!date || localDate(invoice.captureAt) === date);
  });

  invoiceRows.replaceChildren();
  document.getElementById("invoiceCount").textContent = String(invoices.length);
  document.getElementById("invoiceArchiveCount").textContent = `الإجمالي: ${invoices.length}`;
  document.getElementById("emptyState").hidden = filtered.length !== 0;

  for (const invoice of filtered) {
    const row = document.createElement("tr");
    row.append(makeCell(formatDate(invoice.captureAt)));
    row.append(makeCell(invoice.fileName));
    row.append(makeCell(invoice.createdBy));
    const lastUpdate = invoice.updatedBy
      ? `${formatDate(invoice.updatedAt)} - ${invoice.updatedBy}`
      : "—";
    row.append(makeCell(lastUpdate));

    const statusCell = document.createElement("td");
    const statusSelect = document.createElement("select");
    for (const [value, label] of Object.entries(STATUS_LABELS)) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = value === invoice.status;
      statusSelect.append(option);
    }
    statusSelect.setAttribute("aria-label", `حالة ${invoice.fileName}`);
    statusSelect.addEventListener("change", () => updateStatus(invoice, statusSelect));
    statusCell.append(statusSelect);
    row.append(statusCell);

    const actionCell = document.createElement("td");
    const driveLink = document.createElement("a");
    driveLink.className = "drive-link";
    driveLink.href = `https://drive.google.com/file/d/${encodeURIComponent(invoice.id)}/view`;
    driveLink.target = "_blank";
    driveLink.rel = "noopener noreferrer";
    driveLink.textContent = "فتح في Google Drive";
    actionCell.append(driveLink);
    row.append(actionCell);
    invoiceRows.append(row);
  }
}

async function loadInvoices() {
  showMessage("listMessage", "");
  try {
    invoices = await listDriveInvoices();
    renderInvoices();
  } catch (error) {
    showMessage("listMessage", displayError(error));
  }
}

async function updateStatus(invoice, select) {
  select.disabled = true;
  const updatedBy = invoiceStaffName.value.trim() || "غير محدد";
  const appProperties = {
    ...invoice.appProperties,
    status: select.value,
    updatedByName: updatedBy,
  };
  try {
    const updated = await driveJson(`${DRIVE_API}/files/${encodeURIComponent(invoice.id)}?fields=id,appProperties,modifiedTime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appProperties }),
    });
    invoice.status = select.value;
    invoice.updatedAt = updated.modifiedTime;
    invoice.updatedBy = updatedBy;
    invoice.appProperties = updated.appProperties;
    showMessage("listMessage", "تم تحديث الحالة.", true);
  } catch (error) {
    showMessage("listMessage", displayError(error));
    select.value = invoice.status;
  } finally {
    select.disabled = false;
  }
}

async function uploadInvoice(file, fileName, staffName, captureTime) {
  const boundary = `hatem_pdf_${crypto.randomUUID().replace(/-/g, "")}`;
  const metadata = {
    name: fileName,
    mimeType: file.type,
    parents: [rootFolderId],
    appProperties: {
      hatemPdfKind: "invoice",
      staffName,
      status: "new",
      capturedAt: captureTime,
    },
  };
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: ${file.type}\r\n\r\n`,
    file,
    `\r\n--${boundary}--`,
  ], { type: `multipart/related; boundary=${boundary}` });
  const fields = "id,name,mimeType,createdTime,modifiedTime,size,appProperties";
  const response = await driveRequest(
    `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=${encodeURIComponent(fields)}`,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
  );
  return mapDriveInvoice(await response.json());
}

function clearScan() {
  cameraCaptureInput.value = "";
  scanImageBlob = undefined;
  capturedAt = "";
  sourceCanvas.width = 0;
  sourceCanvas.height = 0;
  scanCanvas.width = 0;
  scanCanvas.height = 0;
  captureMeta.hidden = true;
  captureMeta.textContent = "";
  retakeButton.hidden = true;
  retryUploadButton.hidden = true;
  retryUploadButton.disabled = false;
  startCameraButton.hidden = false;
  startCameraButton.disabled = false;
}

async function uploadCapturedImage() {
  if (!scanImageBlob || !capturedAt) {
    throw new Error("التقط الفاتورة وجهّز الصورة أولًا.");
  }
  const staffName = invoiceStaffName.value.trim();
  if (!staffName) {
    invoiceStaffName.focus();
    throw new Error("اكتب اسم العامل يدويًا قبل حفظ الفاتورة.");
  }

  const invoice = await uploadInvoice(
    scanImageBlob,
    makeInvoiceImageFileName(capturedAt),
    staffName,
    capturedAt,
  );
  invoices.unshift(invoice);
  renderInvoices();
  clearScan();
  showMessage("scanMessage", "تم حفظ صورة الفاتورة في Google Drive. ستجدها في الأرشيف مع رابط فتح مباشر.", true);
}

startCameraButton.addEventListener("click", () => {
  if (!invoiceStaffName.value.trim()) {
    invoiceStaffName.focus();
    showMessage("scanMessage", "اكتب اسم العامل يدويًا قبل تصوير الفاتورة.");
    return;
  }
  clearScan();
  showMessage("scanMessage", "جارٍ فتح كاميرا الهاتف...");
  cameraCaptureInput.click();
});

cameraCaptureInput.addEventListener("change", async () => {
  const file = cameraCaptureInput.files?.[0];
  cameraCaptureInput.value = "";
  if (!file) return;
  if (file.type && !file.type.startsWith("image/")) {
    showMessage("scanMessage", "الملف الملتقط ليس صورة صالحة.");
    return;
  }

  startCameraButton.disabled = true;
  retakeButton.hidden = true;
  retryUploadButton.hidden = true;
  capturedAt = new Date().toISOString();
  showMessage("scanMessage", "جارٍ اكتشاف حدود الورقة وتحسين الصورة محليًا...");
  try {
    const [cv] = await Promise.all([
      loadOpenCv(),
      drawPhotoToCanvas(file, sourceCanvas),
    ]);
    openCv = cv;
    const result = processDocument(openCv, sourceCanvas, scanCanvas);
    scanImageBlob = await createInvoiceImage(scanCanvas);
    captureMeta.textContent = `وقت الالتقاط: ${formatDate(capturedAt)}`;
    captureMeta.hidden = false;
    startCameraButton.hidden = true;
    showMessage(
      "scanMessage",
      `${result.detected ? "تم تصحيح منظور الفاتورة." : "لم تُكتشف حدود الورقة، فاستُخدمت الصورة كاملة."} جارٍ حفظ صورة الفاتورة في Google Drive...`,
    );
    await uploadCapturedImage();
  } catch (error) {
    if (scanImageBlob && capturedAt) {
      startCameraButton.hidden = true;
      retakeButton.hidden = false;
      retryUploadButton.hidden = false;
    } else {
      capturedAt = "";
      scanImageBlob = undefined;
      captureMeta.hidden = true;
      retakeButton.hidden = true;
      retryUploadButton.hidden = true;
      startCameraButton.hidden = false;
    }
    showMessage("scanMessage", displayError(error));
  } finally {
    startCameraButton.disabled = false;
  }
});

retakeButton.addEventListener("click", () => {
  clearScan();
  showMessage("scanMessage", "جارٍ فتح كاميرا الهاتف...");
  cameraCaptureInput.click();
});

retryUploadButton.addEventListener("click", async () => {
  retryUploadButton.disabled = true;
  showMessage("scanMessage", "جارٍ إعادة محاولة حفظ الصورة في Google Drive...");
  try {
    await uploadCapturedImage();
  } catch (error) {
    showMessage("scanMessage", displayError(error));
  } finally {
    retryUploadButton.disabled = false;
  }
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginButton.disabled = true;
  showMessage("loginMessage", "");
  try {
    await loadGoogleIdentity();
    requestGoogleAccess();
  } catch (error) {
    loginButton.disabled = false;
    showMessage("loginMessage", displayError(error));
  }
});

statusFilter.addEventListener("change", renderInvoices);
dateFilter.addEventListener("change", renderInvoices);
document.getElementById("invoiceMetric").addEventListener("click", () => {
  document.getElementById("invoiceArchive").scrollIntoView({ behavior: "smooth", block: "start" });
});
document.getElementById("agendaMetric").addEventListener("click", () => {
  document.getElementById("agendaSection").scrollIntoView({ behavior: "smooth", block: "start" });
});
document.getElementById("workdaysMetric").addEventListener("click", () => {
  const firstAppointment = entriesForMonth(agendaDisplayMonth)[0];
  if (firstAppointment) {
    agendaSelectedDate = firstAppointment.date;
    document.getElementById("agendaDate").value = agendaSelectedDate;
    renderAgenda();
    document.getElementById("selectedAgendaDateLabel").scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  document.getElementById("agendaWorkTitle").scrollIntoView({ behavior: "smooth", block: "center" });
  document.getElementById("agendaWorkTitle").focus({ preventScroll: true });
});
document.getElementById("workersMetric").addEventListener("click", () => {
  document.getElementById("agendaWorkers").scrollIntoView({ behavior: "smooth", block: "center" });
  window.setTimeout(() => document.getElementById("agendaWorkers").focus({ preventScroll: true }), 250);
});
document.getElementById("previousAgendaMonth").addEventListener("click", () => {
  agendaDisplayMonth = new Date(
    agendaDisplayMonth.getFullYear(),
    agendaDisplayMonth.getMonth() - 1,
    1,
  );
  agendaSelectedDate = localDate(agendaDisplayMonth);
  document.getElementById("agendaDate").value = agendaSelectedDate;
  renderAgenda();
});
document.getElementById("nextAgendaMonth").addEventListener("click", () => {
  agendaDisplayMonth = new Date(
    agendaDisplayMonth.getFullYear(),
    agendaDisplayMonth.getMonth() + 1,
    1,
  );
  agendaSelectedDate = localDate(agendaDisplayMonth);
  document.getElementById("agendaDate").value = agendaSelectedDate;
  renderAgenda();
});
document.getElementById("agendaDate").addEventListener("change", (event) => {
  if (!event.currentTarget.value) return;
  agendaSelectedDate = event.currentTarget.value;
  const selectedDate = dateFromLocal(agendaSelectedDate);
  agendaDisplayMonth = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1);
  renderAgenda();
});
agendaForm.addEventListener("invalid", () => {
  showMessage("agendaFormMessage", "أكمل عنوان العمل والتاريخ والوقت وأسماء العاملين قبل الحفظ.");
}, true);
agendaForm.addEventListener("submit", saveAgendaForm);
agendaSavePdfButton.addEventListener("click", saveAgendaReport);
agendaCancelEditButton.addEventListener("click", () => {
  resetAgendaForm();
  showMessage("agendaFormMessage", "");
});
document.getElementById("refreshButton").addEventListener("click", async () => {
  await loadInvoices();
  try {
    await loadAgendaEntries();
  } catch (error) {
    showMessage("agendaFormMessage", displayError(error));
  }
});
document.getElementById("logoutButton").addEventListener("click", () => {
  clearScan();
  accessToken = "";
  rootFolderId = "";
  agendaFolderId = "";
  agendaDataFileId = "";
  invoices = [];
  agendaEntries = [];
  resetAgendaForm();
  showMessage("listMessage", "");
  renderInvoices();
  renderAgenda();
  setLoggedIn(false);
  showMessage("loginMessage", "تم قطع اتصال التطبيق بحساب Google.", true);
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((error) => {
      console.error("Could not register the app service worker", error);
    });
  });
}
