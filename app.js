const STORAGE_KEY = "calendar_payroll_v1";

const MIN_WAGE_BY_YEAR = {
  2023: 9620,
  2024: 9860,
  2025: 10030,
  2026: 10320,
  2027: 10700,
};

const WEEKDAY_NAMES = ["일요일", "월요일", "화요일", "수요일", "목요일", "금요일", "토요일"];

const DEFAULT_STATE = () => {
  const now = new Date();
  return {
    viewYear: now.getFullYear(),
    viewMonth: now.getMonth(), // 0-indexed
    selectedDate: formatDateKey(now),
    activeWorkerId: "w1",
    taxMode: "3.3",
    alwaysShowPreview: false,
    workers: [
      {
        id: "w1",
        name: "근무자 1",
        useCustomWage: false,
        customWage: getMinWageForYear(now.getFullYear()),
        records: {}, // { "YYYY-MM-DD": { minutes: number, absent: boolean } }
      },
    ],
  };
};

let state = loadState();
let toastTimer = null;

// --- Date & Formatting Helpers ---
function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatDateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseDateKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function getMinWageForYear(year) {
  return MIN_WAGE_BY_YEAR[year] ?? 10320;
}

function formatWon(amount) {
  return `${Math.round(amount).toLocaleString("ko-KR")}원`;
}

function formatDuration(totalMinutes) {
  const hrs = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `${hrs}시간 ${pad2(mins)}분`;
}

function formatShortDuration(totalMinutes) {
  const hrs = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (mins === 0) return `${hrs}시간`;
  return `${hrs}h ${mins}m`;
}

// --- Storage ---
function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_STATE();
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.workers) || parsed.workers.length === 0) {
      return DEFAULT_STATE();
    }
    return parsed;
  } catch {
    return DEFAULT_STATE();
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.warn("Failed to save state:", e);
  }
}

function getActiveWorker() {
  let worker = state.workers.find((w) => w.id === state.activeWorkerId);
  if (!worker) {
    worker = state.workers[0];
    state.activeWorkerId = worker.id;
  }
  return worker;
}

function getHourlyRateForDate(worker, date) {
  if (worker.useCustomWage && Number(worker.customWage) > 0) {
    return Number(worker.customWage);
  }
  return getMinWageForYear(date.getFullYear());
}

// --- Payroll Calculation ---
function getCalendarWeeks(year, month) {
  const firstOfMonth = new Date(year, month, 1);
  const lastOfMonth = new Date(year, month + 1, 0);

  const startDate = new Date(firstOfMonth);
  startDate.setDate(firstOfMonth.getDate() - firstOfMonth.getDay()); // Sunday

  const endDate = new Date(lastOfMonth);
  endDate.setDate(lastOfMonth.getDate() + (6 - lastOfMonth.getDay())); // Saturday

  const weeks = [];
  const cursor = new Date(startDate);
  while (cursor <= endDate) {
    const days = [];
    for (let i = 0; i < 7; i++) {
      days.push(new Date(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }
    weeks.push(days);
  }
  return weeks;
}

function calculateMonthPayroll(worker, year, month) {
  const weeks = getCalendarWeeks(year, month);
  let totalMonthMinutes = 0;
  let totalWorkDays = 0;
  let totalBasePay = 0;
  let totalHolidayPay = 0;

  const weeklySummaries = weeks.map((days, index) => {
    const firstOfMonth = new Date(year, month, 1);
    const lastOfMonth = new Date(year, month + 1, 0);

    const prevDays = days.filter((d) => d < firstOfMonth);
    const currDays = days.filter((d) => d.getFullYear() === year && d.getMonth() === month);
    const nextDays = days.filter((d) => d > lastOfMonth);

    const sumDays = (arr) => {
      let mins = 0;
      let pay = 0;
      let absent = false;
      arr.forEach((d) => {
        const rec = worker.records[formatDateKey(d)];
        const m = rec?.minutes || 0;
        if (rec?.absent) absent = true;
        mins += m;
        pay += Math.round((m / 60) * getHourlyRateForDate(worker, d));
      });
      return { mins, pay, absent };
    };

    const prevStats = sumDays(prevDays);
    const currStats = sumDays(currDays);
    const fullStats = sumDays(days);

    currDays.forEach((d) => {
      const rec = worker.records[formatDateKey(d)];
      if ((rec?.minutes || 0) > 0) totalWorkDays += 1;
    });
    totalMonthMinutes += currStats.mins;
    const monthBasePayInWeek = currStats.pay;
    totalBasePay += monthBasePayInWeek;

    const isLastWeekSplit = nextDays.length > 0;
    const isFirstWeekSplit = prevDays.length > 0;

    let displayStart = days[0];
    let displayEnd = days[6];
    let weekMinutes = fullStats.mins;
    let hasAbsent = fullStats.absent;
    let qualifiesHours = false;
    let qualifies = false;
    let weekHolidayPay = 0;

    if (isLastWeekSplit && currDays.length > 0) {
      // Last week of the month: calculate up to the last day of the month
      displayStart = currDays[0];
      displayEnd = currDays[currDays.length - 1];
      weekMinutes = currStats.mins;
      hasAbsent = currStats.absent;
      qualifiesHours = weekMinutes >= 900;
      qualifies = qualifiesHours && !hasAbsent;
      if (qualifies) {
        const rate = getHourlyRateForDate(worker, displayEnd);
        const cappedHours = Math.min(weekMinutes, 2400) / 60;
        weekHolidayPay = Math.round((cappedHours / 40) * 8 * rate);
      }
    } else {
      // Full week (or first week spanning previous month -> current month)
      qualifiesHours = fullStats.mins >= 900;
      qualifies = qualifiesHours && !fullStats.absent;
      if (qualifies) {
        const rate = getHourlyRateForDate(worker, days[6]);
        const cappedHours = Math.min(fullStats.mins, 2400) / 60;
        const fullWeekHolidayPay = Math.round((cappedHours / 40) * 8 * rate);

        let prevHolidayPay = 0;
        if (isFirstWeekSplit && prevStats.mins >= 900 && !prevStats.absent) {
          const prevRate = getHourlyRateForDate(worker, prevDays[prevDays.length - 1]);
          const prevCapped = Math.min(prevStats.mins, 2400) / 60;
          prevHolidayPay = Math.round((prevCapped / 40) * 8 * prevRate);
        }
        weekHolidayPay = Math.max(0, fullWeekHolidayPay - prevHolidayPay);
      }
    }

    totalHolidayPay += weekHolidayPay;

    return {
      weekNumber: index + 1,
      days,
      displayStart,
      displayEnd,
      weekMinutes,
      monthBasePayInWeek,
      weekHolidayPay,
      qualifies,
      qualifiesHours,
      hasAbsent,
      isWeekOwnedByMonth: true,
    };
  });

  const grossPay = totalBasePay + totalHolidayPay;
  let taxRate = 0;
  let taxLabel = "세전 (공제 없음)";
  if (state.taxMode === "3.3") {
    taxRate = 0.033;
    taxLabel = "3.3% 공제 후";
  } else if (state.taxMode === "4ins") {
    taxRate = 0.094;
    taxLabel = "4대보험 공제 후";
  }

  const taxAmount = Math.round(grossPay * taxRate);
  const netPay = grossPay - taxAmount;

  return {
    weeks: weeklySummaries,
    totalMonthMinutes,
    totalWorkDays,
    totalBasePay,
    totalHolidayPay,
    grossPay,
    taxAmount,
    netPay,
    taxLabel,
  };
}

// --- Statement Text Builder ---
function buildStatementText(worker, year, month, payroll) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  const ym = `${year}년 ${month + 1}월`;
  const lines = [
    `[${ym} 급여 정산 명세서]`,
    `성명: ${worker.name}`,
    `지급일: ${year}년 ${month + 1}월 ${lastDay}일`,
    `────────────────────`,
    `• 총 근무일수: ${payroll.totalWorkDays}일`,
    `• 총 근무시간: ${formatDuration(payroll.totalMonthMinutes)}`,
    `• ① 기본급 합계: ${formatWon(payroll.totalBasePay)}`,
  ];

  if (payroll.totalHolidayPay > 0) {
    lines.push(`• ② 주휴수당 합계: ${formatWon(payroll.totalHolidayPay)}`);
  }

  lines.push(
    `• 세전 총 급여: ${formatWon(payroll.grossPay)}`,
    `• 공제액 (${payroll.taxLabel}): -${formatWon(payroll.taxAmount)}`,
    `────────────────────`,
    `▶ 실수령액: ${formatWon(payroll.netPay)}`,
    ``,
    `[주차별 요약]`
  );

  payroll.weeks.forEach((w) => {
    const start = w.displayStart || w.days[0];
    const end = w.displayEnd || w.days[6];
    const rangeStr = `${start.getMonth() + 1}/${start.getDate()}~${end.getMonth() + 1}/${end.getDate()}`;
    const extraParts = [];
    if (w.hasAbsent) {
      extraParts.push("결근");
    } else if (w.weekHolidayPay > 0) {
      extraParts.push(`주휴 ${formatWon(w.weekHolidayPay)}`);
    }
    const suffix = extraParts.length > 0 ? ` / ${extraParts.join(" / ")}` : "";
    lines.push(
      `${w.weekNumber}주차(${rangeStr}): ${formatDuration(w.weekMinutes)} / 기본 ${formatWon(w.monthBasePayInWeek)}${suffix}`
    );
  });

  return lines.join("\n");
}

// --- UI Rendering ---
function initSelectOptions() {
  const selH = document.getElementById("select-hours");
  const selM = document.getElementById("select-minutes");
  const batchH = document.getElementById("batch-hours");
  const batchM = document.getElementById("batch-minutes");

  for (let h = 0; h <= 24; h++) {
    const opt1 = new Option(pad2(h), String(h));
    const opt2 = new Option(pad2(h), String(h));
    selH.add(opt1);
    batchH.add(opt2);
  }
  batchH.value = "8";

  for (let m = 0; m < 60; m += 10) {
    const opt1 = new Option(pad2(m), String(m));
    const opt2 = new Option(pad2(m), String(m));
    selM.add(opt1);
    batchM.add(opt2);
  }
}

function renderAll() {
  const worker = getActiveWorker();
  const year = state.viewYear;
  const month = state.viewMonth;
  const payroll = calculateMonthPayroll(worker, year, month);

  renderHeader(year, month);
  renderWorkers(worker);
  renderWageSettings(worker);
  renderSelectedDateEditor(worker);
  renderCalendar(worker, year, month, payroll);
  renderStatement(worker, year, month, payroll);
  saveState();
}

function renderHeader(year, month) {
  document.getElementById("current-month-label").textContent = `${year}년 ${month + 1}월`;
}

function renderWorkers(activeWorker) {
  const countBadge = document.getElementById("worker-count-badge");
  countBadge.textContent = `${state.workers.length}명 등록됨`;

  const listEl = document.getElementById("worker-list");
  listEl.innerHTML = "";

  state.workers.forEach((w) => {
    const chip = document.createElement("div");
    chip.className = `worker-chip ${w.id === activeWorker.id ? "active" : ""}`;
    chip.setAttribute("role", "button");
    chip.setAttribute("tabindex", "0");

    const dot = document.createElement("span");
    dot.className = "chip-dot";

    const nameSpan = document.createElement("span");
    nameSpan.textContent = w.name;

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "chip-action";
    editBtn.title = "근무자 이름 수정";
    editBtn.setAttribute("aria-label", "근무자 이름 수정");
    editBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>`;
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const nextName = prompt("새 근무자 이름을 입력하세요:", w.name);
      if (nextName && nextName.trim()) {
        w.name = nextName.trim();
        renderAll();
      }
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "chip-action";
    delBtn.title = "근무자 삭제";
    delBtn.setAttribute("aria-label", "근무자 삭제");
    delBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (state.workers.length <= 1) {
        showToast("최소 1명의 근무자가 필요합니다.");
        return;
      }
      if (confirm(`'${w.name}' 근무자와 모든 기록을 삭제할까요?`)) {
        state.workers = state.workers.filter((item) => item.id !== w.id);
        if (state.activeWorkerId === w.id) {
          state.activeWorkerId = state.workers[0].id;
        }
        renderAll();
      }
    });

    chip.append(dot, nameSpan, editBtn, delBtn);
    chip.addEventListener("click", () => {
      state.activeWorkerId = w.id;
      renderAll();
    });
    chip.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        state.activeWorkerId = w.id;
        renderAll();
      }
    });
    listEl.appendChild(chip);
  });
}

function renderWageSettings(worker) {
  const selDate = parseDateKey(state.selectedDate);
  const selYear = selDate.getFullYear();
  const minWage = getMinWageForYear(selYear);

  document.getElementById("wage-year-label").textContent = worker.useCustomWage
    ? "사용자 지정 시급 적용 중"
    : `${selYear}년 법정 최저시급 자동 적용`;
  document.getElementById("wage-amount-badge").textContent = formatWon(
    worker.useCustomWage ? worker.customWage : minWage
  );

  const toggle = document.getElementById("custom-wage-toggle");
  const wrap = document.getElementById("custom-wage-input-wrap");
  const input = document.getElementById("custom-wage-input");

  toggle.checked = Boolean(worker.useCustomWage);
  wrap.classList.toggle("hidden", !worker.useCustomWage);
  input.value = worker.customWage || minWage;
}

function renderSelectedDateEditor(worker) {
  const selDate = parseDateKey(state.selectedDate);
  const todayKey = formatDateKey(new Date());
  const lastDayOfSelMonth = new Date(selDate.getFullYear(), selDate.getMonth() + 1, 0).getDate();

  document.getElementById("sel-year-badge").textContent = `${selDate.getFullYear()}년`;
  document.getElementById("sel-md-badge").textContent = `${pad2(selDate.getMonth() + 1)}/${pad2(selDate.getDate())}`;
  document.getElementById("sel-full-date").textContent = `${selDate.getFullYear()}년 ${selDate.getMonth() + 1}월 ${selDate.getDate()}일 (${WEEKDAY_NAMES[selDate.getDay()]})`;

  const tagBadge = document.getElementById("sel-tag-badge");
  if (state.selectedDate === todayKey) {
    tagBadge.textContent = "오늘(해당일)";
    tagBadge.className = "badge badge-indigo";
    tagBadge.classList.remove("hidden");
  } else if (selDate.getDate() === lastDayOfSelMonth) {
    tagBadge.textContent = "급여날(말일)";
    tagBadge.className = "badge badge-emerald";
    tagBadge.classList.remove("hidden");
  } else {
    tagBadge.classList.add("hidden");
  }

  const rate = getHourlyRateForDate(worker, selDate);
  const rec = worker.records[state.selectedDate] || { minutes: 0, absent: false };
  const dayPay = Math.round((rec.minutes / 60) * rate);

  document.getElementById("sel-rate-text").textContent = formatWon(rate);
  document.getElementById("sel-day-pay").textContent = formatWon(dayPay);

  const hrs = Math.floor(rec.minutes / 60);
  const mins = rec.minutes % 60;
  document.getElementById("select-hours").value = String(hrs);
  document.getElementById("select-minutes").value = String(mins);
  document.getElementById("chk-absent").checked = Boolean(rec.absent);
}

function renderCalendar(worker, year, month, payroll) {
  const calBody = document.getElementById("calendar-body");
  const mobileWeekly = document.getElementById("mobile-weekly-summary");
  calBody.innerHTML = "";
  mobileWeekly.innerHTML = "";

  const todayKey = formatDateKey(new Date());
  const lastDay = new Date(year, month + 1, 0).getDate();

  payroll.weeks.forEach((week) => {
    const row = document.createElement("div");
    row.className = "cal-week-row";

    week.days.forEach((d) => {
      const key = formatDateKey(d);
      const isCurrentMonth = d.getFullYear() === year && d.getMonth() === month;
      const isToday = key === todayKey;
      const isSelected = key === state.selectedDate;
      const isPayday = isCurrentMonth && d.getDate() === lastDay;
      const dow = d.getDay();

      const rec = worker.records[key];
      const mins = rec?.minutes || 0;
      const absent = Boolean(rec?.absent);
      const rate = getHourlyRateForDate(worker, d);
      const dayPay = Math.round((mins / 60) * rate);

      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = [
        "day-cell",
        !isCurrentMonth ? "other-month" : "",
        isSelected ? "selected" : "",
        isPayday ? "payday-cell" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const dayLabel = isCurrentMonth
        ? `${d.getDate()}`
        : `${d.getMonth() + 1}/${d.getDate()}`;

      let tagHtml = "";
      if (isPayday) {
        tagHtml = `<span class="cell-tag cell-tag-payday">급여날</span>`;
      } else if (isToday) {
        tagHtml = `<span class="cell-tag cell-tag-today">오늘</span>`;
      }

      let midHtml = `<span class="day-empty-dash">-</span>`;
      if (absent) {
        midHtml = `<span class="day-absent-pill">결근</span>`;
      } else if (mins > 0) {
        midHtml = `
          <span class="day-hours-pill">${formatShortDuration(mins)}</span>
          <span class="day-pay-text">${formatWon(dayPay)}</span>
        `;
      }

      let paydayHtml = "";
      if (isPayday) {
        paydayHtml = `
          <div class="payday-mini-summary">
            <div class="payday-mini-row"><span>기본</span><span>${formatWon(payroll.totalBasePay)}</span></div>
            <div class="payday-mini-row"><span>주휴</span><span>${formatWon(payroll.totalHolidayPay)}</span></div>
            <div class="payday-mini-row total"><span>총급여</span><span>${formatWon(payroll.grossPay)}</span></div>
          </div>
        `;
      }

      cell.innerHTML = `
        <div class="day-top">
          <span class="day-num ${dow === 0 ? "sun" : dow === 6 ? "sat" : ""}">${dayLabel}</span>
          ${tagHtml}
        </div>
        <div class="day-mid">${midHtml}</div>
        ${paydayHtml}
      `;

      cell.addEventListener("click", () => {
        state.selectedDate = key;
        if (!isCurrentMonth) {
          state.viewYear = d.getFullYear();
          state.viewMonth = d.getMonth();
        }
        renderAll();
      });

      row.appendChild(cell);
    });

    // Weekly summary column (desktop)
    const statusText = week.hasAbsent
      ? "결근 있음"
      : !week.qualifiesHours
        ? "15시간 미만"
        : week.isWeekOwnedByMonth
          ? "주휴 발생"
          : "익월 정산";
    const statusClass = week.hasAbsent
      ? "absent"
      : week.qualifies && week.isWeekOwnedByMonth
        ? "qualified"
        : "";

    const sumCell = document.createElement("div");
    sumCell.className = "week-summary-cell";
    sumCell.innerHTML = `
      <div class="week-sum-top">
        <span class="week-label">${week.weekNumber}주차</span>
        <span class="week-status-badge ${statusClass}">${statusText}</span>
      </div>
      <div class="week-sum-rows">
        <div class="week-sum-row"><span>주간시간</span><strong>${formatDuration(week.weekMinutes)}</strong></div>
        <div class="week-sum-row blue"><span>당월기본</span><strong>${formatWon(week.monthBasePayInWeek)}</strong></div>
        <div class="week-sum-row amber"><span>주휴수당</span><strong>${formatWon(week.weekHolidayPay)}</strong></div>
      </div>
    `;
    row.appendChild(sumCell);
    calBody.appendChild(row);

    // Mobile weekly summary card
    const mCard = document.createElement("div");
    mCard.className = "mobile-week-card";
    mCard.innerHTML = `
      <div class="week-sum-top">
        <span class="week-label">${week.weekNumber}주차</span>
        <span class="week-status-badge ${statusClass}">${statusText}</span>
      </div>
      <div class="week-sum-rows">
        <div class="week-sum-row"><span>주간시간</span><strong>${formatDuration(week.weekMinutes)}</strong></div>
        <div class="week-sum-row blue"><span>당월기본</span><strong>${formatWon(week.monthBasePayInWeek)}</strong></div>
        <div class="week-sum-row amber"><span>주휴수당</span><strong>${formatWon(week.weekHolidayPay)}</strong></div>
      </div>
    `;
    mobileWeekly.appendChild(mCard);
  });
}

function renderStatement(worker, year, month, payroll) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  document.getElementById("statement-title").textContent = `${worker.name} 님의 ${year}년 ${month + 1}월 급여 내역`;
  document.getElementById("statement-payday").textContent = `지급 예정일(급여날): ${year}년 ${month + 1}월 ${lastDay}일 (매월 마지막 날)`;

  document.getElementById("tax-mode-select").value = state.taxMode;

  document.getElementById("sum-total-time").textContent = formatDuration(payroll.totalMonthMinutes);
  document.getElementById("sum-total-days").textContent = `총 ${payroll.totalWorkDays}일 근무`;
  document.getElementById("sum-base-pay").textContent = formatWon(payroll.totalBasePay);
  document.getElementById("sum-holiday-pay").textContent = formatWon(payroll.totalHolidayPay);

  document.getElementById("sum-net-label").textContent = `③ 급여날 실수령액 (${payroll.taxLabel})`;
  document.getElementById("sum-payday-pill").textContent = `${month + 1}/${lastDay} 급여날`;
  document.getElementById("sum-net-pay").textContent = formatWon(payroll.netPay);
  document.getElementById("sum-tax-detail").textContent = `세전 ${formatWon(payroll.grossPay)} - 공제 ${formatWon(payroll.taxAmount)}`;

  // Always keep preview textarea updated
  const text = buildStatementText(worker, year, month, payroll);
  document.getElementById("statement-preview-text").value = text;

  const previewPanel = document.getElementById("copy-preview-panel");
  if (state.alwaysShowPreview) {
    previewPanel.classList.add("visible");
  }
}

// --- Actions ---
function updateSelectedDayRecord(minutes, absent) {
  const worker = getActiveWorker();
  const clamped = Math.max(0, Math.min(1440, minutes));
  if (clamped === 0 && !absent) {
    delete worker.records[state.selectedDate];
  } else {
    worker.records[state.selectedDate] = {
      minutes: absent ? 0 : clamped,
      absent: Boolean(absent),
    };
  }
  renderAll();
}

function copyTextFallback(text) {
  const ta = document.getElementById("statement-preview-text");
  ta.value = text;
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

async function handleCopyStatement() {
  const worker = getActiveWorker();
  const payroll = calculateMonthPayroll(worker, state.viewYear, state.viewMonth);
  const text = buildStatementText(worker, state.viewYear, state.viewMonth, payroll);

  const previewPanel = document.getElementById("copy-preview-panel");
  previewPanel.classList.add("visible");

  let copied = false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      copied = copyTextFallback(text);
    }
  } else {
    copied = copyTextFallback(text);
  }

  if (copied) {
    showToast("급여내역이 복사되었습니다. 아래 미리보기에서도 바로 확인/붙여넣기 가능합니다.");
  } else {
    showToast("아래 미리보기 상자에서 내용을 선택해 복사해 주세요.");
  }
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
}

// --- Event Listeners ---
function bindEvents() {
  document.getElementById("btn-prev-month").addEventListener("click", () => {
    if (state.viewMonth === 0) {
      state.viewYear -= 1;
      state.viewMonth = 11;
    } else {
      state.viewMonth -= 1;
    }
    state.selectedDate = formatDateKey(new Date(state.viewYear, state.viewMonth, 1));
    renderAll();
  });

  document.getElementById("btn-next-month").addEventListener("click", () => {
    if (state.viewMonth === 11) {
      state.viewYear += 1;
      state.viewMonth = 0;
    } else {
      state.viewMonth += 1;
    }
    state.selectedDate = formatDateKey(new Date(state.viewYear, state.viewMonth, 1));
    renderAll();
  });

  document.getElementById("btn-today").addEventListener("click", () => {
    const now = new Date();
    state.viewYear = now.getFullYear();
    state.viewMonth = now.getMonth();
    state.selectedDate = formatDateKey(now);
    renderAll();
  });

  document.getElementById("add-worker-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("new-worker-name");
    const name = input.value.trim();
    if (!name) return;
    const newId = `w_${Date.now()}`;
    const newWorker = {
      id: newId,
      name,
      useCustomWage: false,
      customWage: getMinWageForYear(state.viewYear),
      records: {},
    };
    state.workers.push(newWorker);
    state.activeWorkerId = newId;
    input.value = "";
    renderAll();

    const saved = await saveWorkerMonthBackup(newWorker, { promptIfNoDir: false, downloadFallback: false });
    showToast(`'${name}' 근무자 및 '${saved.folderName}/${saved.fileName}' 자료가 생성되었습니다.`);
  });

  document.getElementById("custom-wage-toggle").addEventListener("change", (e) => {
    const worker = getActiveWorker();
    worker.useCustomWage = e.target.checked;
    if (worker.useCustomWage && !worker.customWage) {
      worker.customWage = getMinWageForYear(parseDateKey(state.selectedDate).getFullYear());
    }
    renderAll();
  });

  document.getElementById("custom-wage-input").addEventListener("change", (e) => {
    const worker = getActiveWorker();
    const val = Math.max(0, Number(e.target.value) || 0);
    worker.customWage = val;
    renderAll();
  });

  const handleSelectTimeChange = () => {
    const h = Number(document.getElementById("select-hours").value);
    const m = Number(document.getElementById("select-minutes").value);
    const total = Math.min(1440, h * 60 + m);
    updateSelectedDayRecord(total, false);
  };

  document.getElementById("select-hours").addEventListener("change", handleSelectTimeChange);
  document.getElementById("select-minutes").addEventListener("change", handleSelectTimeChange);

  document.getElementById("btn-minus-10").addEventListener("click", () => {
    const rec = getActiveWorker().records[state.selectedDate] || { minutes: 0, absent: false };
    updateSelectedDayRecord(Math.max(0, rec.minutes - 10), false);
  });

  document.getElementById("btn-plus-10").addEventListener("click", () => {
    const rec = getActiveWorker().records[state.selectedDate] || { minutes: 0, absent: false };
    updateSelectedDayRecord(Math.min(1440, rec.minutes + 10), false);
  });

  document.getElementById("btn-preset-4h").addEventListener("click", () => updateSelectedDayRecord(240, false));
  document.getElementById("btn-preset-8h").addEventListener("click", () => updateSelectedDayRecord(480, false));
  document.getElementById("btn-clear-day").addEventListener("click", () => updateSelectedDayRecord(0, false));

  document.getElementById("chk-absent").addEventListener("change", (e) => {
    updateSelectedDayRecord(0, e.target.checked);
  });

  document.getElementById("btn-reset-month").addEventListener("click", () => {
    const worker = getActiveWorker();
    const prefix = `${state.viewYear}-${pad2(state.viewMonth + 1)}-`;
    if (!confirm(`${worker.name} 님의 ${state.viewYear}년 ${state.viewMonth + 1}월 기록을 모두 초기화할까요?`)) {
      return;
    }
    Object.keys(worker.records).forEach((k) => {
      if (k.startsWith(prefix)) delete worker.records[k];
    });
    renderAll();
    showToast("이번 달 기록이 초기화되었습니다.");
  });

  // Batch Weekdays Modal
  const batchModal = document.getElementById("batch-modal");
  document.getElementById("btn-batch-weekdays").addEventListener("click", () => {
    batchModal.classList.remove("hidden");
  });
  document.getElementById("btn-close-batch").addEventListener("click", () => batchModal.classList.add("hidden"));
  document.getElementById("btn-cancel-batch").addEventListener("click", () => batchModal.classList.add("hidden"));
  document.getElementById("btn-apply-batch").addEventListener("click", () => {
    const h = Number(document.getElementById("batch-hours").value);
    const m = Number(document.getElementById("batch-minutes").value);
    const overwrite = document.getElementById("batch-overwrite").checked;
    const total = Math.min(1440, h * 60 + m);
    const worker = getActiveWorker();
    const lastDay = new Date(state.viewYear, state.viewMonth + 1, 0).getDate();

    let count = 0;
    for (let day = 1; day <= lastDay; day++) {
      const d = new Date(state.viewYear, state.viewMonth, day);
      const dow = d.getDay();
      if (dow >= 1 && dow <= 5) {
        const key = formatDateKey(d);
        if (overwrite || !worker.records[key]) {
          if (total > 0) {
            worker.records[key] = { minutes: total, absent: false };
          } else {
            delete worker.records[key];
          }
          count++;
        }
      }
    }
    batchModal.classList.add("hidden");
    renderAll();
    showToast(`평일 ${count}일에 일괄 입력되었습니다.`);
  });

  // Tax Mode & Copy
  document.getElementById("tax-mode-select").addEventListener("change", (e) => {
    state.taxMode = e.target.value;
    renderAll();
  });

  document.getElementById("btn-copy-statement").addEventListener("click", handleCopyStatement);

  document.getElementById("btn-select-all-copy").addEventListener("click", () => {
    const ta = document.getElementById("statement-preview-text");
    const ok = copyTextFallback(ta.value);
    showToast(ok ? "전체 선택 후 복사되었습니다." : "텍스트가 전체 선택되었습니다. 길게 눌러 복사하세요.");
  });

  document.getElementById("btn-share-statement").addEventListener("click", async () => {
    const text = document.getElementById("statement-preview-text").value;
    if (navigator.share) {
      try {
        await navigator.share({
          title: document.getElementById("statement-title").textContent,
          text,
        });
      } catch (err) {
        if (err.name !== "AbortError") {
          handleCopyStatement();
        }
      }
    } else {
      handleCopyStatement();
    }
  });

  // Worker-folder Backup / Restore (File System Access API + Local Fallback)
  const BACKUP_DB_NAME = "payroll_backup_handles_v1";
  const WORKER_BACKUP_KEY = "calendar_payroll_worker_backups_v1";

  function sanitizeFolderName(name) {
    return (name || "근무자").replace(/[\\/:*?"<>|]/g, "_").trim() || "근무자";
  }

  function formatTimestamp(d = new Date()) {
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  }

  function openHandleDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(BACKUP_DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("handles")) {
          req.result.createObjectStore("handles");
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function getSavedRootHandle() {
    try {
      const db = await openHandleDb();
      return await new Promise((resolve) => {
        const tx = db.transaction("handles", "readonly");
        const req = tx.objectStore("handles").get("rootDir");
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function setSavedRootHandle(handle) {
    try {
      const db = await openHandleDb();
      await new Promise((resolve) => {
        const tx = db.transaction("handles", "readwrite");
        tx.objectStore("handles").put(handle, "rootDir");
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // ignore
    }
  }

  async function ensureDirPermission(handle, mode) {
    if (!handle) return false;
    try {
      if ((await handle.queryPermission({ mode })) === "granted") return true;
      if ((await handle.requestPermission({ mode })) === "granted") return true;
    } catch {
      return false;
    }
    return false;
  }

  async function getOrPickRootDir(mode) {
    let handle = await getSavedRootHandle();
    if (handle && (await ensureDirPermission(handle, mode))) {
      return handle;
    }
    handle = await window.showDirectoryPicker({ id: "payroll-backup-root", mode });
    await setSavedRootHandle(handle);
    return handle;
  }

  function getMonthKey(year = state.viewYear, month = state.viewMonth) {
    return `${year}${pad2(month + 1)}`;
  }

  function getMonthPrefix(year = state.viewYear, month = state.viewMonth) {
    return `${year}-${pad2(month + 1)}-`;
  }

  function buildMonthlyBackupPayload(worker, year, month) {
    const monthKey = getMonthKey(year, month);
    const prefix = getMonthPrefix(year, month);
    const monthRecords = {};
    Object.keys(worker.records || {}).forEach((k) => {
      if (k.startsWith(prefix)) {
        monthRecords[k] = worker.records[k];
      }
    });
    return {
      savedAt: new Date().toISOString(),
      yearMonth: monthKey,
      monthPrefix: prefix,
      workerName: worker.name,
      workerSettings: {
        useCustomWage: Boolean(worker.useCustomWage),
        customWage: worker.customWage,
      },
      monthRecords,
    };
  }

  function saveLocalWorkerBackup(worker, payload) {
    try {
      const all = JSON.parse(localStorage.getItem(WORKER_BACKUP_KEY) || "{}");
      const folder = sanitizeFolderName(worker.name);
      all[`${folder}/${payload.yearMonth}월`] = payload;
      localStorage.setItem(WORKER_BACKUP_KEY, JSON.stringify(all));
    } catch {
      // ignore
    }
  }

  function applyBackupPayload(imported) {
    if (imported && imported.monthRecords && imported.monthPrefix) {
      const worker = getActiveWorker();
      const prefix = imported.monthPrefix;
      Object.keys(worker.records).forEach((k) => {
        if (k.startsWith(prefix)) delete worker.records[k];
      });
      Object.entries(imported.monthRecords).forEach(([k, v]) => {
        worker.records[k] = v;
      });
      if (imported.workerSettings) {
        worker.useCustomWage = Boolean(imported.workerSettings.useCustomWage);
        if (imported.workerSettings.customWage) {
          worker.customWage = imported.workerSettings.customWage;
        }
      }
      if (imported.yearMonth && /^\d{6}$/.test(imported.yearMonth)) {
        const y = Number(imported.yearMonth.slice(0, 4));
        const m = Number(imported.yearMonth.slice(4, 6)) - 1;
        state.viewYear = y;
        state.viewMonth = m;
        state.selectedDate = formatDateKey(new Date(y, m, 1));
      }
      renderAll();
      return true;
    }
    if (imported && Array.isArray(imported.workers) && imported.workers.length > 0) {
      state = imported;
      renderAll();
      return true;
    }
    if (imported && imported.state && Array.isArray(imported.state.workers)) {
      state = imported.state;
      renderAll();
      return true;
    }
    return false;
  }

  async function saveWorkerMonthBackup(worker, { promptIfNoDir = false, downloadFallback = true } = {}) {
    const folderName = sanitizeFolderName(worker.name);
    const monthKey = getMonthKey();
    const fileName = `${monthKey}월.json`;
    const payload = buildMonthlyBackupPayload(worker, state.viewYear, state.viewMonth);

    saveLocalWorkerBackup(worker, payload);

    if (typeof window.showDirectoryPicker === "function") {
      try {
        let rootDir = null;
        if (promptIfNoDir) {
          rootDir = await getOrPickRootDir("readwrite");
        } else {
          const saved = await getSavedRootHandle();
          if (saved && (await ensureDirPermission(saved, "readwrite"))) {
            rootDir = saved;
          }
        }
        if (rootDir) {
          const workerDir = await rootDir.getDirectoryHandle(folderName, { create: true });
          const fileHandle = await workerDir.getFileHandle(fileName, { create: true });
          const writable = await fileHandle.createWritable();
          await writable.write(JSON.stringify(payload, null, 2));
          await writable.close();
          return { folderName, fileName, mode: "directory" };
        }
      } catch (err) {
        if (err && err.name === "AbortError") {
          return { folderName, fileName, mode: "aborted" };
        }
      }
    }

    if (downloadFallback) {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${folderName}_${fileName}`;
      a.click();
      URL.revokeObjectURL(url);
      return { folderName, fileName, mode: "download" };
    }

    return { folderName, fileName, mode: "local" };
  }

  document.getElementById("btn-export-json").addEventListener("click", async () => {
    const worker = getActiveWorker();
    const res = await saveWorkerMonthBackup(worker, { promptIfNoDir: true, downloadFallback: true });
    if (res.mode === "aborted") return;
    if (res.mode === "directory") {
      showToast(`'${res.folderName}/${res.fileName}'에 저장(업데이트)되었습니다.`);
    } else {
      showToast(`'${res.folderName}_${res.fileName}' 백업 파일이 저장되었습니다.`);
    }
  });

  const backupModal = document.getElementById("backup-browser-modal");
  const backupDirLabel = document.getElementById("backup-dir-label");
  const backupFolderList = document.getElementById("backup-folder-list");

  async function renderBackupBrowserModal(askPickDir = false) {
    backupFolderList.innerHTML = `<div class="backup-empty">저장된 폴더를 불러오는 중...</div>`;
    const groups = new Map(); // folderName -> [{ label, meta, loadFn }]

    let rootDir = null;
    if (typeof window.showDirectoryPicker === "function") {
      try {
        if (askPickDir) {
          rootDir = await window.showDirectoryPicker({ id: "payroll-backup-root", mode: "read" });
          await setSavedRootHandle(rootDir);
        } else {
          const saved = await getSavedRootHandle();
          if (saved && (await ensureDirPermission(saved, "read"))) {
            rootDir = saved;
          }
        }
      } catch (err) {
        if (err && err.name === "AbortError" && askPickDir) return;
      }
    }

    if (rootDir) {
      backupDirLabel.textContent = `연결된 백업 폴더: ${rootDir.name}`;
      try {
        for await (const entry of rootDir.values()) {
          if (entry.kind === "directory") {
            const files = [];
            for await (const sub of entry.values()) {
              if (sub.kind === "file" && sub.name.toLowerCase().endsWith(".json")) {
                const file = await sub.getFile();
                files.push({
                  name: sub.name,
                  lastModified: file.lastModified,
                  meta: new Date(file.lastModified).toLocaleString("ko-KR"),
                  loadFn: async () => {
                    const imported = JSON.parse(await file.text());
                    if (applyBackupPayload(imported)) {
                      backupModal.classList.add("hidden");
                      showToast(`'${entry.name}/${sub.name}'을 불러왔습니다.`);
                    } else {
                      showToast("올바른 백업 파일 형식이 아닙니다.");
                    }
                  },
                });
              }
            }
            if (files.length > 0) {
              files.sort((a, b) => b.name.localeCompare(a.name));
              groups.set(entry.name, files);
            }
          }
        }
      } catch {
        // ignore read error
      }
    } else {
      backupDirLabel.textContent =
        typeof window.showDirectoryPicker === "function"
          ? "로컬 저장 백업 목록 (폴더 선택으로 PC 폴더도 열 수 있습니다)"
          : "브라우저에 저장된 백업 폴더 목록";
    }

    // Merge localStorage worker backups if not already listed from disk
    try {
      const allLocal = JSON.parse(localStorage.getItem(WORKER_BACKUP_KEY) || "{}");
      Object.entries(allLocal).forEach(([key, payload]) => {
        const [folderName, monthPart] = key.split("/");
        if (!folderName || !monthPart) return;
        const fileName = `${monthPart}.json`;
        const list = groups.get(folderName) || [];
        if (!list.some((item) => item.name === fileName)) {
          list.push({
            name: fileName,
            lastModified: payload.savedAt ? new Date(payload.savedAt).getTime() : 0,
            meta: payload.savedAt ? `브라우저 저장 · ${new Date(payload.savedAt).toLocaleString("ko-KR")}` : "브라우저 저장",
            loadFn: () => {
              if (applyBackupPayload(payload)) {
                backupModal.classList.add("hidden");
                showToast(`'${folderName}/${fileName}'을 불러왔습니다.`);
              } else {
                showToast("올바른 백업 파일 형식이 아닙니다.");
              }
            },
          });
          list.sort((a, b) => b.name.localeCompare(a.name));
          groups.set(folderName, list);
        }
      });
    } catch {
      // ignore
    }

    backupFolderList.innerHTML = "";
    if (groups.size === 0) {
      backupFolderList.innerHTML = `<div class="backup-empty">저장된 백업 폴더가 없습니다.<br>먼저 <strong>백업 저장</strong>을 실행하거나 <strong>폴더 선택·변경</strong> / <strong>직접 파일 선택</strong>을 이용해 주세요.</div>`;
      return;
    }

    groups.forEach((files, folderName) => {
      const groupEl = document.createElement("div");
      groupEl.className = "backup-folder-group";

      const titleEl = document.createElement("div");
      titleEl.className = "backup-folder-title";
      titleEl.innerHTML = `<span>📁 ${folderName}</span><span class="backup-file-meta">${files.length}개 파일</span>`;
      groupEl.appendChild(titleEl);

      const itemsEl = document.createElement("div");
      itemsEl.className = "backup-file-items";
      files.forEach((f) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "backup-file-btn";
        btn.innerHTML = `<span>📄 ${f.name}</span><span class="backup-file-meta">${f.meta}</span>`;
        btn.addEventListener("click", f.loadFn);
        itemsEl.appendChild(btn);
      });
      groupEl.appendChild(itemsEl);
      backupFolderList.appendChild(groupEl);
    });
  }

  document.getElementById("btn-import-json").addEventListener("click", async () => {
    backupModal.classList.remove("hidden");
    await renderBackupBrowserModal(false);
  });

  document.getElementById("btn-pick-backup-dir").addEventListener("click", async () => {
    if (typeof window.showDirectoryPicker !== "function") {
      showToast("이 브라우저에서는 폴더 선택을 지원하지 않습니다. 직접 파일 선택을 이용해 주세요.");
      return;
    }
    await renderBackupBrowserModal(true);
  });

  document.getElementById("btn-manual-file-import").addEventListener("click", () => {
    backupModal.classList.add("hidden");
    document.getElementById("import-file-input").click();
  });

  document.getElementById("btn-close-backup-browser").addEventListener("click", () => backupModal.classList.add("hidden"));
  document.getElementById("btn-cancel-backup-browser").addEventListener("click", () => backupModal.classList.add("hidden"));

  // View Last Month Saved Data
  document.getElementById("btn-prev-month-saved").addEventListener("click", async () => {
    const prevYear = state.viewMonth === 0 ? state.viewYear - 1 : state.viewYear;
    const prevMonth = state.viewMonth === 0 ? 11 : state.viewMonth - 1;
    state.viewYear = prevYear;
    state.viewMonth = prevMonth;
    state.selectedDate = formatDateKey(new Date(prevYear, prevMonth, 1));

    const worker = getActiveWorker();
    const folderName = sanitizeFolderName(worker.name);
    const monthKey = getMonthKey(prevYear, prevMonth);
    const prefix = getMonthPrefix(prevYear, prevMonth);
    const targetFileName = `${monthKey}월.json`;

    const hasInState = Object.keys(worker.records || {}).some((k) => k.startsWith(prefix));
    if (hasInState) {
      renderAll();
      showToast(`${prevYear}년 ${prevMonth + 1}월 저장된 자료를 표시합니다.`);
      return;
    }

    // Try loading from connected backup folder
    if (typeof window.showDirectoryPicker === "function") {
      try {
        const rootDir = await getSavedRootHandle();
        if (rootDir && (await ensureDirPermission(rootDir, "read"))) {
          const targetDir = await rootDir.getDirectoryHandle(folderName);
          const exactHandle = await targetDir.getFileHandle(targetFileName);
          const exactFile = await exactHandle.getFile();
          const imported = JSON.parse(await exactFile.text());
          if (applyBackupPayload(imported)) {
            showToast(`${prevYear}년 ${prevMonth + 1}월 저장된 자료를 불러왔습니다.`);
            return;
          }
        }
      } catch {
        // Not found in directory
      }
    }

    // Try loading from localStorage worker backup
    try {
      const all = JSON.parse(localStorage.getItem(WORKER_BACKUP_KEY) || "{}");
      const localKey = `${folderName}/${monthKey}월`;
      if (all[localKey] && applyBackupPayload(all[localKey])) {
        showToast(`${prevYear}년 ${prevMonth + 1}월 저장된 자료를 불러왔습니다.`);
        return;
      }
    } catch {
      // ignore
    }

    renderAll();
    showToast(`${prevYear}년 ${prevMonth + 1}월 저장된 자료가 없습니다.`);
  });

  document.getElementById("import-file-input").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const imported = JSON.parse(String(reader.result));
        if (applyBackupPayload(imported)) {
          showToast("백업 데이터를 불러왔습니다.");
        } else {
          showToast("올바른 백업 파일 형식이 아닙니다.");
        }
      } catch {
        showToast("파일을 읽는 중 오류가 발생했습니다.");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });

  // Settings Modal
  const settingsModal = document.getElementById("settings-modal");
  const alwaysPreviewChk = document.getElementById("always-show-preview-chk");
  document.getElementById("btn-settings").addEventListener("click", () => {
    alwaysPreviewChk.checked = Boolean(state.alwaysShowPreview);
    settingsModal.classList.remove("hidden");
  });
  document.getElementById("btn-close-settings").addEventListener("click", () => settingsModal.classList.add("hidden"));
  document.getElementById("btn-ok-settings").addEventListener("click", () => {
    state.alwaysShowPreview = alwaysPreviewChk.checked;
    const panel = document.getElementById("copy-preview-panel");
    panel.classList.toggle("visible", state.alwaysShowPreview);
    saveState();
    settingsModal.classList.add("hidden");
  });

  function buildSyncUrl() {
    const json = JSON.stringify(state);
    const bytes = new TextEncoder().encode(json);
    let bin = "";
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    const encoded = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const baseUrl = `${window.location.origin}${window.location.pathname}`;
    return `${baseUrl}#sync=${encoded}`;
  }

  function showSyncUrlBox(syncUrl) {
    const out = document.getElementById("sync-link-output");
    if (!out) return;
    out.value = syncUrl;
    out.classList.remove("hidden");
    out.focus();
    out.select();
    out.setSelectionRange(0, syncUrl.length);
  }

  document.getElementById("btn-copy-sync-link").addEventListener("click", async () => {
    try {
      const syncUrl = buildSyncUrl();
      showSyncUrlBox(syncUrl);
      let copied = false;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(syncUrl);
          copied = true;
        } catch {
          copied = false;
        }
      }
      if (!copied) {
        try {
          copied = document.execCommand("copy");
        } catch {
          copied = false;
        }
      }
      showToast(copied ? "동기화 링크가 복사되었습니다. 카톡 등에 붙여넣으세요." : "아래 상자의 링크를 길게 눌러 복사해 주세요.");
    } catch {
      showToast("동기화 링크 생성 중 오류가 발생했습니다.");
    }
  });

  document.getElementById("btn-share-sync-link").addEventListener("click", async () => {
    try {
      const syncUrl = buildSyncUrl();
      showSyncUrlBox(syncUrl);
      if (navigator.share) {
        try {
          await navigator.share({
            title: "달력형 급여계산기 데이터 동기화",
            text: "아래 링크를 열면 저장된 근무자/급여 데이터가 불러와집니다.",
            url: syncUrl,
          });
          return;
        } catch (err) {
          if (err && err.name === "AbortError") return;
        }
      }
      document.getElementById("btn-copy-sync-link").click();
    } catch {
      showToast("동기화 링크 공유 중 오류가 발생했습니다.");
    }
  });
}

function importFromHashIfPresent() {
  const hash = window.location.hash || "";
  if (!hash.startsWith("#sync=")) return false;
  try {
    let b64 = hash.slice(6).replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const imported = JSON.parse(new TextDecoder().decode(bytes));
    if (imported && Array.isArray(imported.workers) && imported.workers.length > 0) {
      state = imported;
      saveState();
      history.replaceState(null, "", window.location.pathname + window.location.search);
      setTimeout(() => showToast("다른 기기에서 보낸 급여 데이터를 불러왔습니다."), 300);
      return true;
    }
  } catch {
    // ignore invalid hash
  }
  return false;
}

window.addEventListener("hashchange", () => {
  if (importFromHashIfPresent()) {
    renderAll();
  }
});

if ("serviceWorker" in navigator && (window.location.protocol === "https:" || window.location.hostname === "localhost")) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

// --- Boot ---
importFromHashIfPresent();
initSelectOptions();
bindEvents();
renderAll();
