// ============================================================
// NEGATIVE DETAIL  (standalone add-on - touches NO existing function)
//
// Purpose: builds the "Negative Detail" sheet used by the dashboard's
// "Why negative?" popup. For every employee and week it lists the
// individual items that lowered the FMS / Time score:
//   - Late      : Actual date-time is after the Planned date-time
//   - Not done  : Actual date-time is blank
// with Project, Material, Stage, Planned and Actual date-time.
//
// Source sheets (add more entries to NEG_SOURCES when needed):
//   Purchase IMS : Project = column B, Material Name = column C.
//   Stage layout (same rule as the scoring engine): row 2 holds the stage
//   name above its Planned column; Actual is the next column; the
//   responsible employee is written in the column before Planned.
//
// Output sheet "Negative Detail":
//   A Employee | B Week | C Sheet | D Project | E Material | F Stage |
//   G Planned | H Actual | I Status | J Updated On
// It is pushed to the Supabase table fms_negative_detail.
//
// Setup
// 1. Paste this file into the spreadsheet's Apps Script project.
// 2. Script Properties SUPABASE_URL and SUPABASE_KEY must already be set
//    (same ones used by pending_backlog.gs).
// 3. Run NEG_run() once to test. Then run NEG_installTrigger() once: the
//    sheet is rebuilt every day at about 6 AM (after the backlog).
// ============================================================

const NEG_SHEET_NAME = "Negative Detail";

const NEG_SUPABASE_TABLE = "fms_negative_detail";

// Current week + previous weeks kept in the sheet.
const NEG_WEEKS = 8;

const NEG_SOURCES = [
  { sheet: "Purchase IMS", projectCol: 2, materialCol: 3 }
];

const NEG_HEADERS = [
  "Employee", "Week", "Sheet", "Project", "Material",
  "Stage", "Planned", "Actual", "Status", "Updated On"
];

const NEG_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];


function NEG_weekLabel_(start, end) {
  return NEG_MONTHS[start.getMonth()] + " " + start.getDate()
    + " – "
    + NEG_MONTHS[end.getMonth()] + " " + end.getDate()
    + ", " + end.getFullYear();
}


// [{ label, start, end }], newest first.
function NEG_weeks_() {
  const today = new Date();
  const dow = today.getDay();
  const monday = new Date(today);
  monday.setDate(today.getDate() - (dow === 0 ? 6 : dow - 1));
  monday.setHours(0, 0, 0, 0);

  const weeks = [];

  for (let i = 0; i < NEG_WEEKS; i++) {
    const start = new Date(monday);
    start.setDate(monday.getDate() - 7 * i);

    const end = new Date(start);
    end.setDate(start.getDate() + 6);
    end.setHours(23, 59, 59, 999);

    weeks.push({ label: NEG_weekLabel_(start, end), start: start, end: end });
  }

  return weeks;
}


function NEG_toDate_(value) {
  if (value === "" || value === null || value === undefined) return null;

  const d = value instanceof Date ? value : new Date(value);

  return isNaN(d.getTime()) ? null : d;
}


function NEG_format_(date) {
  return Utilities.formatDate(
    date, Session.getScriptTimeZone(), "dd/MM/yyyy hh:mm a"
  );
}


function NEG_text_(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/\s+/g, " ")
    .trim();
}


function NEG_assignee_(value) {
  if (typeof MDB_getDynamicAssigneeName_ === "function") {
    return NEG_text_(MDB_getDynamicAssigneeName_(value));
  }
  return NEG_text_(value);
}


// All late / not-done rows of one source sheet for the given weeks.
function NEG_collectSource_(source, weeks, updatedOn) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(source.sheet);

  if (!sheet) return [];

  const data = sheet.getDataRange().getValues();

  if (data.length < 6) return [];

  // Header row: the row whose first cell is TIMESTAMP (rows 1-10).
  let headerIndex = 4;

  for (let r = 0; r < Math.min(10, data.length); r++) {
    if (NEG_text_(data[r][0]).toUpperCase() === "TIMESTAMP") {
      headerIndex = r;
      break;
    }
  }

  const whatRow = data[1] || [];
  const blocks = [];

  for (let c = 1; c < whatRow.length; c++) {
    const stage = NEG_text_(whatRow[c]);

    if (stage && c - 1 >= 0) blocks.push({ col: c, stage: stage });
  }

  const rows = [];

  for (let r = headerIndex + 1; r < data.length; r++) {
    const line = data[r];

    if (typeof MDB_isExcludedProjectRow_ === "function"
        && MDB_isExcludedProjectRow_(source.sheet, line)) {
      continue;
    }

    const project = NEG_text_(line[source.projectCol - 1]);
    const material = NEG_text_(line[source.materialCol - 1]);

    blocks.forEach(function(block) {
      const employee = NEG_assignee_(line[block.col - 1]);

      if (!employee) return;

      const planned = NEG_toDate_(line[block.col]);

      if (!planned) return;

      const actual = NEG_toDate_(line[block.col + 1]);

      let status = "";

      if (!actual) status = "Not done";
      else if (actual > planned) status = "Late";
      else return;

      weeks.forEach(function(week) {
        if (planned < week.start || planned > week.end) return;

        rows.push([
          employee,
          week.label,
          source.sheet,
          project,
          material,
          block.stage,
          NEG_format_(planned),
          actual ? NEG_format_(actual) : "",
          status,
          updatedOn
        ]);
      });
    });
  }

  return rows;
}


function NEG_getConfig_() {
  if (typeof SupabaseSync_getConfig === "function") {
    return SupabaseSync_getConfig();
  }

  const props = PropertiesService.getScriptProperties();

  const baseUrl = String(props.getProperty("SUPABASE_URL") || "")
    .trim().replace(/\/+$/, "");

  const key = String(
    props.getProperty("SUPABASE_KEY")
    || props.getProperty("SUPABASE_SERVICE_ROLE_KEY")
    || props.getProperty("SUPABASE_SERVICE_KEY")
    || ""
  ).trim();

  if (!baseUrl || !key) {
    throw new Error(
      "Supabase settings missing. Add Script Properties SUPABASE_URL and "
      + "SUPABASE_KEY (service_role key) in Project Settings."
    );
  }

  return { baseUrl: baseUrl, key: key };
}


function NEG_pushToSupabase_(sheet) {
  const config = NEG_getConfig_();

  const lastRow = Math.max(sheet.getLastRow(), 1);

  const values = sheet
    .getRange(1, 1, lastRow, NEG_HEADERS.length)
    .getDisplayValues();

  const letters = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];

  const records = values.map(function(row, i) {
    const record = { sheet_row: i + 1 };

    letters.forEach(function(letter, k) {
      record["col_" + letter] = String(row[k] || "");
    });

    return record;
  });

  const headers = {
    apikey: config.key,
    Authorization: "Bearer " + config.key
  };

  const CHUNK = 500;

  for (let i = 0; i < records.length; i += CHUNK) {
    const res = UrlFetchApp.fetch(
      config.baseUrl + "/rest/v1/" + NEG_SUPABASE_TABLE + "?on_conflict=sheet_row",
      {
        method: "post",
        contentType: "application/json",
        headers: Object.assign({
          Prefer: "resolution=merge-duplicates,return=minimal"
        }, headers),
        payload: JSON.stringify(records.slice(i, i + CHUNK)),
        muteHttpExceptions: true
      }
    );

    if (res.getResponseCode() >= 300) {
      throw new Error(
        "Supabase insert failed (" + res.getResponseCode() + "): "
        + res.getContentText().slice(0, 300)
      );
    }
  }

  // Remove rows that are no longer in the sheet.
  const del = UrlFetchApp.fetch(
    config.baseUrl + "/rest/v1/" + NEG_SUPABASE_TABLE + "?sheet_row=gt." + lastRow,
    {
      method: "delete",
      headers: Object.assign({ Prefer: "return=minimal" }, headers),
      muteHttpExceptions: true
    }
  );

  if (del.getResponseCode() >= 300) {
    throw new Error(
      "Supabase cleanup failed (" + del.getResponseCode() + "): "
      + del.getContentText().slice(0, 300)
    );
  }
}


// Entry point: builds the sheet and pushes it to Supabase.
function NEG_run() {
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(30000)) {
    throw new Error("Another Negative Detail run is in progress.");
  }

  try {
    const weeks = NEG_weeks_();

    const updatedOn = Utilities.formatDate(
      new Date(), Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm"
    );

    let rows = [];

    NEG_SOURCES.forEach(function(source) {
      rows = rows.concat(NEG_collectSource_(source, weeks, updatedOn));
    });

    // Stable order: employee, newest week first, planned time.
    const weekOrder = {};
    weeks.forEach(function(w, i) { weekOrder[w.label] = i; });

    rows.sort(function(a, b) {
      return a[0].localeCompare(b[0])
        || (weekOrder[a[1]] - weekOrder[b[1]])
        || String(a[5]).localeCompare(String(b[5]))
        || String(a[6]).localeCompare(String(b[6]));
    });

    const ss = SpreadsheetApp.getActiveSpreadsheet();

    // Build in a temporary sheet, then swap, so the live tab is never half-built.
    const tempName = NEG_SHEET_NAME + " (building)";

    let temp = ss.getSheetByName(tempName);

    if (temp) ss.deleteSheet(temp);

    temp = ss.insertSheet(tempName);

    const all = [NEG_HEADERS].concat(rows);

    temp.getRange(1, 1, all.length, NEG_HEADERS.length).setNumberFormat("@");
    temp.getRange(1, 1, all.length, NEG_HEADERS.length).setValues(all);
    temp.getRange(1, 1, 1, NEG_HEADERS.length)
      .setFontWeight("bold").setBackground("#1a3f6f").setFontColor("#ffffff");
    temp.setFrozenRows(1);

    const old = ss.getSheetByName(NEG_SHEET_NAME);

    if (old) ss.deleteSheet(old);

    temp.setName(NEG_SHEET_NAME);

    SpreadsheetApp.flush();

    NEG_pushToSupabase_(temp);

    const message = "Negative Detail updated: " + rows.length + " row(s).";

    console.log(message);

    try { ss.toast(message, "Negative Detail", 8); } catch (e) {}

    return message;
  } finally {
    lock.releaseLock();
  }
}


function NEG_installTrigger() {
  NEG_removeTrigger();

  ScriptApp.newTrigger("NEG_run")
    .timeBased()
    .everyDays(1)
    .atHour(6)
    .create();

  try {
    SpreadsheetApp.getActiveSpreadsheet()
      .toast("Daily trigger set: Negative Detail rebuilds at about 6 AM.", "Negative Detail", 8);
  } catch (e) {}
}


function NEG_removeTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === "NEG_run") ScriptApp.deleteTrigger(t);
  });
}
