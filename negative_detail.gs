// ============================================================
// NEGATIVE DETAIL  (separate file - does not change the scoring code)
//
// Builds the "Negative Detail" tab: one row for every item that is
// LATE or NOT DONE, for the CURRENT and PREVIOUS week only, for every
// employee and every source sheet. The tab is rebuilt on each run, so
// older weeks drop out automatically. The same rows are pushed to the
// Supabase table fms_negative_detail for the dashboard "Why negative?" popup.
//
// It re-uses the scoring helpers (MDB_*), so the rules match the score:
//   Purchase IMS / WO IMS  -> employee is read one column before the stage
//   Purchase FMS           -> Project / Type of Bill routing
//   Help Ticket            -> pending tickets only
//   Demand Follow-up       -> steps whose action fields are not all YES
//   Amritaya Demand/Booking/Planning -> column B filter
//   Purchase IMS           -> excluded projects are skipped
//
// Run NEG_run() once, then NEG_installTrigger() for the daily refresh.
// ============================================================

const NEG_SHEET_NAME = "Negative Detail";
const NEG_SUPABASE_TABLE = "fms_negative_detail";

// Columns A-J (pushed as col_a .. col_j).
const NEG_HEADERS = [
  "Employee", "Week", "Sheet", "Project", "Material",
  "Stage", "Planned", "Actual", "Status", "Updated On"
];

// Which source columns (1-based) hold the Project and the Item/Material text.
// Default: Project = column B, Item = column C. Change per sheet when needed.
const NEG_DEFAULT_COLS = { project: 2, item: 3 };

const NEG_SHEET_COLS = {
  "Purchase IMS":  { project: 2, item: 3 },
  "WO IMS":        { project: 2, item: 3 },
  "Purchase FMS":  { project: 8, item: 3 }
};

// Same list as the scoring engine.
const NEG_FILTER_SHEETS = [
  "Amritaya Demand FMS",
  "Amritaya Booking FMS",
  "Amritaya Demand Planning"
];


function NEG_weeks_() {
  const cur = getCurrentWeekBounds();
  const prev = MDB_getPreviousWeekBounds_();

  return [cur, prev].map(function(b) {
    return {
      start: b.weekStart,
      end: b.weekEnd,
      label: MDB_formatWeekLabel(b.weekStart, b.weekEnd)
    };
  });
}


function NEG_format_(date) {
  return Utilities.formatDate(
    date, Session.getScriptTimeZone(), "dd/MM/yyyy hh:mm a"
  );
}


function NEG_text_(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/\s+/g, " ").trim();
}


function NEG_cell_(row, col1Based) {
  if (!col1Based) return "";
  return NEG_text_(row[col1Based - 1]);
}


function NEG_cols_(sheetName) {
  return NEG_SHEET_COLS[sheetName] || NEG_DEFAULT_COLS;
}


// All negative / late rows of ONE employee for ONE week.
function NEG_collectEmployee_(employeeName, week, updatedOn) {
  const out = [];
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const taskData = MDB_cachedTaskData_(ss);
  const wanted = String(employeeName).trim().toLowerCase();

  function add_(sheetName, project, item, stage, plannedText, actualText, status) {
    out.push([
      employeeName, week.label, sheetName, project, item,
      stage, plannedText, actualText, status, updatedOn
    ]);
  }

  // Sheets / filters of this employee (same as the scoring engine).
  const sheetFilterMap = {};

  for (let i = 0; i < taskData.length; i++) {
    const sheetName = taskData[i][0] ? String(taskData[i][0]).trim() : "";
    const whoRaw = taskData[i][2] ? String(taskData[i][2]).trim() : "";

    if (!whoRaw) continue;

    extractNamesWithFilter(whoRaw).forEach(function(person) {
      if (String(person.name || "").trim().toLowerCase() !== wanted) return;

      if (!sheetFilterMap[sheetName]) sheetFilterMap[sheetName] = [];

      person.filters.forEach(function(f) {
        if (!sheetFilterMap[sheetName].includes(f)) sheetFilterMap[sheetName].push(f);
      });
    });
  }

  Object.keys(sheetFilterMap).forEach(function(sheetName) {
    const sheet = ss.getSheetByName(sheetName);
    if (!sheet) return;

    // ---------------- Help Ticket ----------------
    if (MDB_isHelpTicketSheet_(sheetName)) {
      if (sheet.getLastRow() < 2 || sheet.getLastColumn() < 9) return;

      MDB_cachedValues_(sheet, 9).slice(1).forEach(function(row) {
        if (!MDB_helpTicketAssignedToEmployee_(row[2], employeeName)) return;

        const planned = MDB_helpTicketToDate_(row[6]);
        if (!planned || planned < week.start || planned > week.end) return;

        const status = String(row[8] || "").trim().toLowerCase();
        if (!(status === "pending" || status.startsWith("pending "))) return;

        add_(sheetName, "", NEG_text_(row[5]), "Help Ticket" + (row[0] ? " " + NEG_text_(row[0]) : ""),
          NEG_format_(planned), "", "Not done");
      });

      return;
    }

    // ---------------- Demand Follow-up ----------------
    if (MDB_isDemandFollowUpSheet_(sheetName)) {
      if (!MDB_DFU_isRoutedEmployee_(employeeName)) return;
      if (sheet.getLastRow() < 5) return;

      const stages = MDB_DFU_getStages_(sheet);
      const data = MDB_cachedValues_(sheet);

      stages.forEach(function(stage) {
        if (!MDB_DFU_row3AllowsEmployee_(stage.whoText, employeeName)) return;

        for (let r = 4; r < data.length; r++) {
          const row = data[r];
          const routed = MDB_DFU_getEmployeeForBuilding_(row[1]);

          if (!routed || routed.toLowerCase() !== wanted) continue;

          const planned = MDB_helpTicketToDate_(row[stage.planDateCol]);
          if (!planned || planned < week.start || planned > week.end) continue;

          const allYes = stage.actionCols.length > 0 && stage.actionCols.every(function(col) {
            return MDB_DFU_normalize_(row[col]) === "YES";
          });

          if (allYes) continue;

          add_(sheetName, NEG_text_(row[1]),
            NEG_text_(row[2]) + (row[3] ? " | " + NEG_text_(row[3]) : ""),
            stage.taskName, NEG_format_(planned), "", "Not done");
        }
      });

      return;
    }

    // ---------------- All other sheets ----------------
    if (sheet.getLastRow() < 16 || sheet.getLastColumn() < 1) return;

    const allData = MDB_cachedValues_(sheet);
    const headerRowIndex = MDB_findDataHeaderRowIndex(allData);
    if (headerRowIndex === -1) return;

    const headerRow = allData[headerRowIndex];
    const whoRow = allData[2];
    const whatRow = allData[1];

    const applyFilter = NEG_FILTER_SHEETS.includes(sheetName);
    const isDynamic = MDB_isDynamicAssigneeSheet_(sheetName);
    const isPurchaseFMS = MDB_isPurchaseFMSSheet_(sheetName);
    const cols = NEG_cols_(sheetName);

    const specialColumns = (isDynamic || isPurchaseFMS)
      ? MDB_getDynamicSourceColumnsForEmployee_(taskData, sheetName, employeeName)
      : new Set();

    for (let c = 0; c < whatRow.length; c++) {
      let matchEntry = null;

      if (isDynamic || isPurchaseFMS) {
        if (!specialColumns.has(c + 1)) continue;
        matchEntry = { filters: [] };
      } else {
        const whoVal = whoRow[c] ? String(whoRow[c]).trim() : "";
        if (!whoVal) continue;

        matchEntry = extractNamesWithFilter(whoVal).find(function(p) {
          return String(p.name || "").trim().toLowerCase() === wanted;
        });

        if (!matchEntry) continue;
      }

      const taskName = whatRow[c] ? String(whatRow[c]).trim() : "Unknown";

      let plannedCol = -1;
      let actualCol = -1;

      for (let pc = c; pc < Math.min(c + 15, sheet.getLastColumn()); pc++) {
        const header = headerRow[pc] ? String(headerRow[pc]).trim().toLowerCase() : "";

        if (plannedCol === -1 && header.includes("planned")) plannedCol = pc;
        if (actualCol === -1 && header.includes("actual")) actualCol = pc;
        if (plannedCol !== -1 && actualCol !== -1) break;
      }

      if (plannedCol === -1 || actualCol === -1) continue;

      for (let r = headerRowIndex + 1; r < allData.length; r++) {
        const row = allData[r];

        if (MDB_isExcludedProjectRow_(sheetName, row)) continue;

        if (isDynamic) {
          if (c - 1 < 0) continue;
          const who = MDB_getDynamicAssigneeName_(row[c - 1]);
          if (!who || who.toLowerCase() !== wanted) continue;
        }

        if (isPurchaseFMS) {
          const who = MDB_getPurchaseFMSRowAssignee_(taskName, row);
          if (!who || who.toLowerCase() !== wanted) continue;
        }

        if (applyFilter && matchEntry.filters.length > 0) {
          const colB = row[1] ? String(row[1]).trim().toUpperCase() : "";
          const ok = matchEntry.filters.some(function(f) { return colB === f.toUpperCase(); });
          if (!ok) continue;
        }

        const plannedVal = row[plannedCol];
        if (!plannedVal || plannedVal === "") continue;

        const plannedDate = new Date(plannedVal);
        if (isNaN(plannedDate.getTime())) continue;
        if (plannedDate < week.start || plannedDate > week.end) continue;

        const actualVal = row[actualCol];
        let status = "";
        let actualText = "";

        if (actualVal && actualVal !== "") {
          const actualDate = new Date(actualVal);
          if (isNaN(actualDate.getTime())) continue;
          if (!(actualDate > plannedDate)) continue;   // on time -> positive

          status = "Late";
          actualText = NEG_format_(actualDate);
        } else {
          status = "Not done";
        }

        add_(sheetName, NEG_cell_(row, cols.project), NEG_cell_(row, cols.item),
          taskName, NEG_format_(plannedDate), actualText, status);
      }
    }
  });

  return out;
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


// Entry point: rebuilds the "Negative Detail" tab for the CURRENT and PREVIOUS
// week only, then pushes it to Supabase. Older weeks are dropped on every run.
function NEG_run() {
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(30000)) {
    throw new Error("Another Negative Detail run is in progress.");
  }

  try {
    const started = Date.now();
    MDB_resetExecutionCache_();

    const weeks = NEG_weeks_();
    const employees = MDB_getEmployeeNames_();

    const updatedOn = Utilities.formatDate(
      new Date(), Session.getScriptTimeZone(), "dd/MM/yyyy HH:mm"
    );

    let rows = [];

    employees.forEach(function(name) {
      if (Date.now() - started > 5 * 60 * 1000) {
        throw new Error("Stopped after 5 minutes (time limit). Nothing was changed.");
      }

      weeks.forEach(function(week) {
        rows = rows.concat(NEG_collectEmployee_(name, week, updatedOn));
      });
    });

    const weekOrder = {};
    weeks.forEach(function(w, i) { weekOrder[w.label] = i; });

    rows.sort(function(a, b) {
      return a[0].localeCompare(b[0])
        || (weekOrder[a[1]] - weekOrder[b[1]])
        || a[2].localeCompare(b[2])
        || a[5].localeCompare(b[5]);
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

    const message = "Negative Detail updated: " + rows.length + " row(s) for "
      + weeks.map(function(w) { return w.label; }).join(" and ") + ".";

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


function NEG_installWeeklyTrigger() {
  NEG_removeTrigger();

  ScriptApp.newTrigger("NEG_run")
    .timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY)
    .atHour(9)
    .create();

  try {
    SpreadsheetApp.getActiveSpreadsheet()
      .toast("Weekly trigger set: every Monday at about 9 AM.", "Negative Detail", 8);
  } catch (e) {}
}


function NEG_removeTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === "NEG_run") ScriptApp.deleteTrigger(t);
  });
}
