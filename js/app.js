import {
  auth,
  db,
  googleProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  doc,
  setDoc,
  getDocs,
  deleteDoc,
  collection,
  sanitizeForFirestore,
  scheduleProgressSync,
  flushPendingProgressSync
} from "./firebase.js";

import {
  uid,
  escapeHtml,
  showToast,
  parseChapterMeta,
  buildChapterLabelMap,
  groupQuestionsByChapter,
  cleanOptionPrefix,
  normalizeQuestionKey,
  parseAnswerIndex,
  shuffleArray,
  extractJsonArraysFromText
} from "./utils.js";

import {
  DEFAULT_SAMPLE_SUBJECT,
  createEmptyProgress,
  loadLocalData,
  saveLocalData,
  saveCurrentPage,
  loadSavedPage,
  initTheme,
  toggleTheme
} from "./storage.js";

// ==================== 1. APPLICATION STATE ====================
const state = {
  subjects: {},
  progress: {},
  currentSubjectId: null,
  currentPage: "home",
  user: null,
  authMode: "login",
  subjectModalMode: "add",
  mixMode: "random",
  importTab: "file",
  pendingImport: null,
  pendingResumeChapter: null, // { subjectId, chapterKey, chapterName, questions, session }
  activeQuiz: null,
  timerInterval: null
};

function ensureProgress(subjectId) {
  if (!state.progress[subjectId]) {
    state.progress[subjectId] = createEmptyProgress();
  }
  if (!state.progress[subjectId].chapterSessions) {
    state.progress[subjectId].chapterSessions = {};
  }
  return state.progress[subjectId];
}

function setSyncStatus(mode, text) {
  const el = document.getElementById("sync-status");
  if (!el) return;
  el.className = "sync-badge " + (mode === "synced" ? "synced" : mode === "syncing" ? "syncing" : "");
  el.querySelector(".sync-text").textContent = text;
}

// ==================== 2. PERSISTENCE & CLOUD SYNC ====================
async function persistSubject(subjectId) {
  const subj = state.subjects[subjectId];
  if (!subj) return;
  subj.updatedAt = Date.now();
  delete subj.isSample;
  saveLocalData(state);

  if (state.user) {
    setSyncStatus("syncing", "Đang đồng bộ...");
    try {
      await setDoc(
        doc(db, "users", state.user.uid, "subjects", subjectId),
        sanitizeForFirestore(subj)
      );
      setSyncStatus("synced", "Đã đồng bộ Cloud");
    } catch (err) {
      console.error("Firestore saveSubject error:", err);
      setSyncStatus("local", "Lỗi đồng bộ (đã lưu máy)");
    }
  }
}

async function persistProgress(subjectId, { immediate = false } = {}) {
  const prog = ensureProgress(subjectId);
  prog.updatedAt = Date.now();
  saveLocalData(state);

  if (!state.user) return;

  if (immediate) {
    setSyncStatus("syncing", "Đang đồng bộ...");
    try {
      await setDoc(
        doc(db, "users", state.user.uid, "progress", subjectId),
        sanitizeForFirestore(prog)
      );
      setSyncStatus("synced", "Đã đồng bộ Cloud");
    } catch (err) {
      console.error("Firestore saveProgress error:", err);
      setSyncStatus("local", "Lỗi đồng bộ (đã lưu máy)");
    }
  } else {
    scheduleProgressSync(state.user.uid, subjectId, prog, setSyncStatus);
  }
}

// Lưu tiến độ phiên luyện tập của riêng từng chương (KHÔNG lưu cho bài kiểm tra/thi)
function savePracticeChapterSession(qz, { immediate = false } = {}) {
  if (!qz || qz.mode !== "practice" || !qz.chapterKey) return;
  const prog = ensureProgress(qz.subjectId);
  prog.chapterSessions[qz.chapterKey] = {
    currentIndex: qz.currentIndex,
    userAnswers: { ...qz.userAnswers },
    flagged: Array.from(qz.flagged),
    updatedAt: Date.now()
  };
  persistProgress(qz.subjectId, { immediate });
}

function isValidAnsweredRecord(rec) {
  return Boolean(rec && rec.lastAnswer !== -1);
}

function clearPracticeChapterSession(subjectId, chapterKey, { immediate = false, resetAnswered = false, questions = [] } = {}) {
  const prog = ensureProgress(subjectId);
  let changed = false;

  if (prog.chapterSessions && prog.chapterSessions[chapterKey]) {
    delete prog.chapterSessions[chapterKey];
    changed = true;
  }

  if (resetAnswered && Array.isArray(questions) && questions.length > 0 && prog.answered) {
    for (const q of questions) {
      if (prog.answered[q.id]) {
        delete prog.answered[q.id];
        changed = true;
      }
    }
  }

  if (changed) {
    persistProgress(subjectId, { immediate });
  }
}

function getValidChapterSession(subjectId, chapterKey, questions) {
  const prog = ensureProgress(subjectId);
  const sess = prog.chapterSessions?.[chapterKey];
  if (!sess) return null;

  const qIdSet = new Set(questions.map(q => q.id));
  const validAnswers = {};
  for (const [qid, ans] of Object.entries(sess.userAnswers || {})) {
    if (qIdSet.has(qid)) validAnswers[qid] = ans;
  }
  const validFlagged = (sess.flagged || []).filter(qid => qIdSet.has(qid));
  const answeredCount = Object.keys(validAnswers).length;
  const safeIndex = Math.min(Math.max(0, sess.currentIndex || 0), Math.max(0, questions.length - 1));

  if (answeredCount === 0 && safeIndex === 0 && validFlagged.length === 0) return null;

  return {
    currentIndex: safeIndex,
    userAnswers: validAnswers,
    flagged: validFlagged,
    answeredCount
  };
}

async function removeSubjectEverywhere(subjectId) {
  delete state.subjects[subjectId];
  delete state.progress[subjectId];
  const remainingIds = Object.keys(state.subjects);
  state.currentSubjectId = remainingIds[0] || null;
  saveLocalData(state);

  if (state.user) {
    setSyncStatus("syncing", "Đang đồng bộ...");
    try {
      await Promise.all([
        deleteDoc(doc(db, "users", state.user.uid, "subjects", subjectId)),
        deleteDoc(doc(db, "users", state.user.uid, "progress", subjectId))
      ]);
      setSyncStatus("synced", "Đã đồng bộ Cloud");
    } catch (err) {
      console.error("Firestore deleteSubject error:", err);
      setSyncStatus("local", "Lỗi xóa Cloud");
    }
  }
}

async function syncFromCloud() {
  if (!state.user) return;
  setSyncStatus("syncing", "Đang đồng bộ...");
  try {
    const uidVal = state.user.uid;
    const [subjSnap, progSnap] = await Promise.all([
      getDocs(collection(db, "users", uidVal, "subjects")),
      getDocs(collection(db, "users", uidVal, "progress"))
    ]);

    const cloudSubjects = {};
    subjSnap.forEach(d => { cloudSubjects[d.id] = d.data(); });

    const cloudProgress = {};
    progSnap.forEach(d => { cloudProgress[d.id] = d.data(); });

    const hasCloudData = Object.keys(cloudSubjects).length > 0;
    const uploadPromises = [];

    if (hasCloudData && state.subjects[DEFAULT_SAMPLE_SUBJECT.id]?.isSample) {
      delete state.subjects[DEFAULT_SAMPLE_SUBJECT.id];
      delete state.progress[DEFAULT_SAMPLE_SUBJECT.id];
    }

    const allSubjectIds = new Set([...Object.keys(state.subjects), ...Object.keys(cloudSubjects)]);
    for (const sid of allSubjectIds) {
      const localS = state.subjects[sid];
      const cloudS = cloudSubjects[sid];

      if (cloudS && !localS) {
        state.subjects[sid] = cloudS;
      } else if (localS && !cloudS) {
        if (!localS.isSample || !hasCloudData) {
          uploadPromises.push(setDoc(doc(db, "users", uidVal, "subjects", sid), sanitizeForFirestore(localS)));
        }
      } else if (cloudS && localS) {
        if ((cloudS.updatedAt || 0) >= (localS.updatedAt || 0)) {
          state.subjects[sid] = cloudS;
        } else {
          uploadPromises.push(setDoc(doc(db, "users", uidVal, "subjects", sid), sanitizeForFirestore(localS)));
        }
      }
    }

    const allProgIds = new Set([...Object.keys(state.progress), ...Object.keys(cloudProgress)]);
    for (const sid of allProgIds) {
      if (!state.subjects[sid]) continue;
      const localP = state.progress[sid];
      const cloudP = cloudProgress[sid];

      if (cloudP && !localP) {
        state.progress[sid] = cloudP;
      } else if (localP && !cloudP) {
        uploadPromises.push(setDoc(doc(db, "users", uidVal, "progress", sid), sanitizeForFirestore(localP)));
      } else if (cloudP && localP) {
        if ((cloudP.updatedAt || 0) >= (localP.updatedAt || 0)) {
          state.progress[sid] = cloudP;
        } else {
          uploadPromises.push(setDoc(doc(db, "users", uidVal, "progress", sid), sanitizeForFirestore(localP)));
        }
      }
    }

    if (uploadPromises.length > 0) await Promise.all(uploadPromises);

    if (!state.currentSubjectId || !state.subjects[state.currentSubjectId]) {
      state.currentSubjectId = Object.keys(state.subjects)[0] || null;
    }

    saveLocalData(state);
    setSyncStatus("synced", "Đã đồng bộ Cloud");
    renderAllPages();
  } catch (err) {
    console.error("syncFromCloud error:", err);
    setSyncStatus("local", "Lỗi đồng bộ Cloud");
    showToast("Không thể đồng bộ Firestore: " + err.message, "error");
  }
}

// ==================== 3. NAVIGATION & MODALS ====================
function switchPage(pageName) {
  if (state.activeQuiz) {
    // Nếu đang ở chế độ Luyện tập, lưu lại vị trí hiện tại trước khi rời đi
    if (state.activeQuiz.mode === "practice") {
      savePracticeChapterSession(state.activeQuiz, { immediate: true });
    }
    stopQuizTimer();
    state.activeQuiz = null;
    document.getElementById("quiz-view").classList.remove("active");
  }
  state.currentPage = pageName;
  saveCurrentPage(pageName);

  document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
  document.getElementById(`page-${pageName}`)?.classList.add("active");

  document.querySelectorAll("#main-nav .nav-tab").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.page === pageName);
  });

  renderAllPages();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openModal(id) { document.getElementById(id).classList.add("open"); }
function closeModal(id) { document.getElementById(id).classList.remove("open"); }

function renderSubjectDropdowns() {
  const ids = Object.keys(state.subjects);
  ["home-subject-select", "mixer-subject-select", "import-subject-select"].forEach(selId => {
    const el = document.getElementById(selId);
    if (!el) return;
    if (ids.length === 0) {
      el.innerHTML = `<option value="">-- Chưa có môn học --</option>`;
      return;
    }
    el.innerHTML = ids.map(id => {
      const s = state.subjects[id];
      return `<option value="${escapeHtml(id)}" ${id === state.currentSubjectId ? "selected" : ""}>${escapeHtml(s.name)} (${(s.questions || []).length} câu)</option>`;
    }).join("");
  });
}

function renderAllPages() {
  renderSubjectDropdowns();
  renderHomePage();
  renderMixerPage();
}

// ==================== 4. PAGE 1: HOME ====================
function renderHomePage() {
  const subj = state.currentSubjectId ? state.subjects[state.currentSubjectId] : null;
  const chapterListEl = document.getElementById("chapter-list");
  const btnWrong = document.getElementById("btn-review-wrong");

  document.getElementById("btn-rename-subject").disabled = !subj;
  document.getElementById("btn-delete-subject").disabled = !subj;

  if (!subj) {
    document.getElementById("stat-done").textContent = "0 / 0";
    document.getElementById("stat-done-pct").textContent = "0% kho câu hỏi";
    document.getElementById("stat-accuracy").textContent = "0%";
    document.getElementById("stat-correct-detail").textContent = "0 câu đúng";
    document.getElementById("stat-wrong").textContent = "0";
    document.getElementById("stat-avg-score").textContent = "—";
    document.getElementById("stat-exam-count").textContent = "Chưa có bài kiểm tra";
    document.getElementById("wrong-count-badge").textContent = "0";
    btnWrong.disabled = true;
    chapterListEl.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Chưa có môn học nào. Hãy bấm <strong>+ Thêm môn</strong> hoặc chuyển sang mục <strong>Nhập JSON &amp; AI</strong> để bắt đầu.</div>`;
    return;
  }

  const questions = subj.questions || [];
  const qIdSet = new Set(questions.map(q => q.id));
  const prog = ensureProgress(subj.id);

  const answeredEntries = Object.entries(prog.answered || {}).filter(([qid, val]) => qIdSet.has(qid) && isValidAnsweredRecord(val));
  const doneCount = answeredEntries.length;
  const correctCount = answeredEntries.filter(([, val]) => val.correct).length;
  const wrongIdsValid = (prog.wrongIds || []).filter(qid => qIdSet.has(qid));
  const totalCount = questions.length;
  const donePct = totalCount ? Math.round((doneCount / totalCount) * 100) : 0;
  const accuracyPct = doneCount ? Math.round((correctCount / doneCount) * 100) : 0;

  const history = prog.examHistory || [];
  const avgScore = history.length
    ? (history.reduce((acc, h) => acc + Number(h.score10 || 0), 0) / history.length).toFixed(2)
    : "—";

  document.getElementById("stat-done").textContent = `${doneCount} / ${totalCount}`;
  document.getElementById("stat-done-pct").textContent = `${donePct}% kho câu hỏi`;
  document.getElementById("stat-accuracy").textContent = `${accuracyPct}%`;
  document.getElementById("stat-correct-detail").textContent = `${correctCount} câu đúng hiện tại`;
  document.getElementById("stat-wrong").textContent = String(wrongIdsValid.length);
  document.getElementById("stat-avg-score").textContent = avgScore === "—" ? "—" : `${avgScore} / 10`;
  document.getElementById("stat-exam-count").textContent = history.length ? `Qua ${history.length} bài kiểm tra` : "Chưa có bài kiểm tra";
  document.getElementById("wrong-count-badge").textContent = String(wrongIdsValid.length);
  btnWrong.disabled = wrongIdsValid.length === 0;

  if (questions.length === 0) {
    chapterListEl.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <p style="font-weight: 600; color: var(--text); margin-bottom: 6px;">Môn học này chưa có câu hỏi nào</p>
        <p class="mb-3">Chuyển sang trang <strong>Nhập JSON &amp; AI</strong> để tải bộ câu hỏi vào môn <strong>${escapeHtml(subj.name)}</strong>.</p>
        <button class="btn btn-primary btn-sm" id="btn-empty-go-import">Đi tới Nhập JSON</button>
      </div>`;
    document.getElementById("btn-empty-go-import")?.addEventListener("click", () => switchPage("import"));
    return;
  }

  const chapters = groupQuestionsByChapter(questions);
  chapterListEl.innerHTML = chapters.map(ch => {
    const chTotal = ch.questions.length;
    let chDone = 0, chWrong = 0;

    for (const q of ch.questions) {
      if (isValidAnsweredRecord(prog.answered?.[q.id])) chDone++;
      if (wrongIdsValid.includes(q.id)) chWrong++;
    }

    const pct = chTotal ? Math.round((chDone / chTotal) * 100) : 0;
    const savedSess = getValidChapterSession(subj.id, ch.key, ch.questions);

    return `
      <div class="chapter-card" data-chapter-key="${escapeHtml(ch.key)}">
        <div class="chapter-top">
          <div>
            <div class="chapter-name">${escapeHtml(ch.name)}</div>
            <div class="chapter-meta">
              ${chTotal} câu &bull; Đã làm ${chDone}/${chTotal} (${pct}%)
              ${chWrong > 0 ? `&bull; <span style="color: var(--danger); font-weight: 600;">${chWrong} sai</span>` : ""}
            </div>
            ${savedSess ? `<div class="chapter-resume-tag">⏸ Đang luyện dở: Câu ${savedSess.currentIndex + 1}/${chTotal}</div>` : ""}
          </div>
          <span class="badge-pill" style="background: var(--surface-soft); color: var(--text);">${pct}%</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width: ${pct}%;"></div>
        </div>
        <div class="chapter-actions">
          <button class="btn btn-soft btn-sm btn-ch-practice" data-ch-key="${escapeHtml(ch.key)}">${savedSess ? "Tiếp tục luyện" : "Luyện tập"}</button>
          <button class="btn btn-primary btn-sm btn-ch-exam" data-ch-key="${escapeHtml(ch.key)}">Kiểm tra chương</button>
        </div>
      </div>`;
  }).join("");
}

// ==================== 5. PAGE 2: MIXER ====================
function renderMixerPage() {
  const subj = state.currentSubjectId ? state.subjects[state.currentSubjectId] : null;
  const randomWrap = document.getElementById("mix-random-chapters");
  const perChWrap = document.getElementById("mix-per-chapter-list");
  const savedWrap = document.getElementById("saved-exams-list");

  if (!subj || !(subj.questions || []).length) {
    randomWrap.innerHTML = `<div class="text-muted">Môn học chưa có câu hỏi để trộn.</div>`;
    perChWrap.innerHTML = `<div class="text-muted">Môn học chưa có câu hỏi để chia.</div>`;
    document.getElementById("mix-random-max-hint").textContent = "Tối đa: 0 câu khả dụng";
    document.getElementById("mix-per-chapter-total").textContent = "0";
    renderSavedExams(subj, savedWrap);
    return;
  }

  const chapters = groupQuestionsByChapter(subj.questions);
  randomWrap.innerHTML = chapters.map(ch => `
    <div class="chapter-row-item">
      <label>
        <input type="checkbox" class="mix-random-cb" value="${escapeHtml(ch.key)}" data-count="${ch.questions.length}" checked />
        <span>${escapeHtml(ch.name)}</span>
      </label>
      <span class="badge-pill" style="background: var(--surface-soft); color: var(--text-muted);">${ch.questions.length} câu</span>
    </div>`).join("");

  updateRandomMaxHint();

  perChWrap.innerHTML = chapters.map(ch => `
    <div class="chapter-row-item">
      <div style="flex: 1; font-size: 0.88rem; font-weight: 500;">
        ${escapeHtml(ch.name)}
        <span class="text-muted" style="font-size: 0.78rem;">(tối đa ${ch.questions.length})</span>
      </div>
      <input type="number" class="input mix-per-ch-input" data-ch-key="${escapeHtml(ch.key)}" min="0" max="${ch.questions.length}" value="${Math.min(5, ch.questions.length)}" style="width: 82px; padding: 6px 8px; text-align: center;" />
    </div>`).join("");

  updatePerChapterTotal();
  renderSavedExams(subj, savedWrap);
}

function updateRandomMaxHint() {
  const checked = Array.from(document.querySelectorAll(".mix-random-cb:checked"));
  const maxAvail = checked.reduce((sum, cb) => sum + Number(cb.dataset.count || 0), 0);
  const countInput = document.getElementById("mix-random-count");
  countInput.max = String(Math.max(1, maxAvail));
  if (maxAvail > 0 && Number(countInput.value) > maxAvail) countInput.value = String(maxAvail);
  document.getElementById("mix-random-max-hint").textContent = `Tối đa: ${maxAvail} câu khả dụng`;
  return maxAvail;
}

function updatePerChapterTotal() {
  let total = 0;
  document.querySelectorAll(".mix-per-ch-input").forEach(inp => {
    const max = Number(inp.max || 0);
    let val = parseInt(inp.value, 10);
    if (isNaN(val) || val < 0) val = 0;
    if (val > max) { val = max; inp.value = String(max); }
    total += val;
  });
  document.getElementById("mix-per-chapter-total").textContent = String(total);
  return total;
}

function distributeEvenly() {
  const inputs = Array.from(document.querySelectorAll(".mix-per-ch-input"));
  if (inputs.length === 0) return;

  const caps = inputs.map(inp => Number(inp.max || 0));
  const totalCap = caps.reduce((a, b) => a + b, 0);
  let target = parseInt(document.getElementById("mix-even-target").value, 10);
  if (isNaN(target) || target < 1) target = Math.min(40, totalCap);
  if (target > totalCap) {
    target = totalCap;
    document.getElementById("mix-even-target").value = String(totalCap);
  }

  const alloc = new Array(inputs.length).fill(0);
  let remaining = target;
  while (remaining > 0) {
    let progressed = false;
    for (let i = 0; i < inputs.length && remaining > 0; i++) {
      if (alloc[i] < caps[i]) { alloc[i]++; remaining--; progressed = true; }
    }
    if (!progressed) break;
  }
  inputs.forEach((inp, i) => { inp.value = String(alloc[i]); });
  updatePerChapterTotal();
}

function pickWithPriority(pool, count, priority, prog) {
  if (count <= 0 || pool.length === 0) return [];
  const wrongSet = new Set(prog.wrongIds || []);
  const answeredMap = prog.answered || {};

  let ordered = [];
  if (priority === "wrong") {
    const high = shuffleArray(pool.filter(q => wrongSet.has(q.id) || (answeredMap[q.id]?.wrongCount || 0) > 0))
      .sort((a, b) => (answeredMap[b.id]?.wrongCount || 0) - (answeredMap[a.id]?.wrongCount || 0));
    const rest = shuffleArray(pool.filter(q => !high.includes(q)));
    ordered = [...high, ...rest];
  } else if (priority === "unanswered") {
    const unanswered = shuffleArray(pool.filter(q => !isValidAnsweredRecord(answeredMap[q.id])));
    const rest = shuffleArray(pool.filter(q => isValidAnsweredRecord(answeredMap[q.id])));
    ordered = [...unanswered, ...rest];
  } else {
    ordered = shuffleArray(pool);
  }
  return ordered.slice(0, Math.min(count, ordered.length));
}

function buildMixedQuestions() {
  const subj = state.currentSubjectId ? state.subjects[state.currentSubjectId] : null;
  if (!subj || !(subj.questions || []).length) {
    showToast("Môn học hiện tại chưa có câu hỏi!", "error");
    return null;
  }

  const chapters = groupQuestionsByChapter(subj.questions);
  const chapterMap = new Map(chapters.map(c => [c.key, c.questions]));
  const prog = ensureProgress(subj.id);
  const priority = document.querySelector('input[name="mix-priority"]:checked')?.value || "all";

  let selected = [];
  if (state.mixMode === "random") {
    const checkedKeys = Array.from(document.querySelectorAll(".mix-random-cb:checked")).map(cb => cb.value);
    if (checkedKeys.length === 0) {
      showToast("Hãy tích chọn ít nhất 1 chương để trộn đề!", "error");
      return null;
    }
    const pool = checkedKeys.flatMap(k => chapterMap.get(k) || []);
    const count = parseInt(document.getElementById("mix-random-count").value, 10);
    if (isNaN(count) || count < 1) {
      showToast("Số lượng câu hỏi không hợp lệ!", "error");
      return null;
    }
    selected = pickWithPriority(pool, count, priority, prog);
  } else {
    for (const inp of document.querySelectorAll(".mix-per-ch-input")) {
      const wanted = parseInt(inp.value, 10) || 0;
      if (wanted > 0) {
        selected.push(...pickWithPriority(chapterMap.get(inp.dataset.chKey) || [], wanted, priority, prog));
      }
    }
    selected = shuffleArray(selected);
  }

  if (selected.length === 0) {
    showToast("Chưa có câu hỏi nào được chọn!", "error");
    return null;
  }

  const timerEnabled = document.getElementById("mix-timer-enabled").checked;
  const timerMinutes = Math.max(1, parseInt(document.getElementById("mix-timer-minutes").value, 10) || 30);
  const nameInput = document.getElementById("mixer-exam-name").value.trim();

  return {
    subjectId: subj.id,
    name: nameInput || `Đề trộn (${selected.length} câu)`,
    questions: selected,
    timerEnabled,
    timerMinutes
  };
}

function renderSavedExams(subj, container) {
  const list = subj?.savedExams || [];
  if (list.length === 0) {
    container.innerHTML = `<div class="empty-state" style="padding: 24px 12px;">Chưa có bộ đề nào được lưu cho môn này.</div>`;
    return;
  }

  container.innerHTML = list.map(exam => `
    <div class="saved-exam-item">
      <div style="font-weight: 700; font-size: 0.92rem;">${escapeHtml(exam.name)}</div>
      <div class="text-muted" style="font-size: 0.8rem;">
        ${exam.questionIds.length} câu &bull; ${exam.timerEnabled ? `${exam.timerMinutes} phút` : "Không giới hạn giờ"} &bull; ${new Date(exam.createdAt).toLocaleDateString("vi-VN")}
      </div>
      <div class="flex-row">
        <button type="button" class="btn btn-primary btn-sm btn-run-saved-exam" data-exam-id="${escapeHtml(exam.id)}" style="flex: 1;">Làm đề này</button>
        <button type="button" class="btn btn-danger-soft btn-sm btn-del-saved-exam" data-exam-id="${escapeHtml(exam.id)}">Xóa</button>
      </div>
    </div>`).join("");
}

// ==================== 6. PAGE 3: IMPORT JSON ====================
function processRawImportItems(rawItems) {
  const targetSubjectId = document.getElementById("import-subject-select").value;
  if (!targetSubjectId || !state.subjects[targetSubjectId]) {
    showToast("Hãy chọn hoặc tạo một môn học trước khi nhập JSON!", "error");
    return;
  }

  const existingQuestions = state.subjects[targetSubjectId].questions || [];
  const existingKeys = new Set(existingQuestions.map(q => normalizeQuestionKey(q.question)));
  const labelMap = buildChapterLabelMap([...existingQuestions, ...rawItems]);

  const validQuestions = [];
  let dupCount = 0, invalidCount = 0;
  const chapterCounts = new Map();

  for (const item of rawItems) {
    if (!item || typeof item !== "object") { invalidCount++; continue; }
    const qText = String(item.question ?? "").trim();
    const cleanOpts = (Array.isArray(item.options) ? item.options : []).map(cleanOptionPrefix).filter(Boolean);
    const ansIdx = parseAnswerIndex(item.answer, cleanOpts.length);

    if (!qText || cleanOpts.length < 2 || ansIdx < 0) { invalidCount++; continue; }

    const normKey = normalizeQuestionKey(qText);
    if (existingKeys.has(normKey)) { dupCount++; continue; }
    existingKeys.add(normKey);

    const chMeta = parseChapterMeta(item.chapter);
    const canonicalChapter = (labelMap.get(chMeta.key) || chMeta).label;

    validQuestions.push({
      id: uid("q"),
      chapter: canonicalChapter,
      question: qText,
      options: cleanOpts,
      answer: ansIdx,
      citation: String(item.citation ?? "").trim(),
      explanation: String(item.explanation ?? "").trim()
    });
    chapterCounts.set(canonicalChapter, (chapterCounts.get(canonicalChapter) || 0) + 1);
  }

  state.pendingImport = { subjectId: targetSubjectId, validQuestions, dupCount, invalidCount, chapterCounts };
  renderImportPreview();
}

function renderImportPreview() {
  const box = document.getElementById("import-preview-box");
  const data = state.pendingImport;
  if (!data) { box.classList.add("hidden"); return; }

  box.classList.remove("hidden");
  document.getElementById("import-preview-summary").textContent = `${data.validQuestions.length} câu hợp lệ`;

  const tbody = document.getElementById("import-preview-tbody");
  const sortedEntries = Array.from(data.chapterCounts.entries()).sort((a, b) => {
    const ma = parseChapterMeta(a[0]), mb = parseChapterMeta(b[0]);
    if (ma.num !== null && mb.num !== null) return ma.num - mb.num;
    return a[0].localeCompare(b[0], "vi");
  });

  tbody.innerHTML = sortedEntries.length === 0
    ? `<tr><td colspan="2" class="text-muted" style="text-align: center;">Không có câu hỏi mới nào hợp lệ để thêm.</td></tr>`
    : sortedEntries.map(([chName, count]) => `
        <tr>
          <td>${escapeHtml(chName)}</td>
          <td style="text-align: right; font-weight: 700; color: var(--primary);">${count}</td>
        </tr>`).join("");

  const notes = [];
  if (data.dupCount > 0) notes.push(`Đã lọc bỏ ${data.dupCount} câu trùng lặp.`);
  if (data.invalidCount > 0) notes.push(`Bỏ qua ${data.invalidCount} mục thiếu trường hoặc sai định dạng đáp án.`);
  document.getElementById("import-preview-notes").textContent = notes.join(" ");
  document.getElementById("btn-save-import").disabled = data.validQuestions.length === 0;
}

async function handleFilesUpload(fileList) {
  const files = Array.from(fileList || []).filter(f => f.name.toLowerCase().endsWith(".json"));
  if (files.length === 0) {
    showToast("Vui lòng chọn ít nhất 1 file .json hợp lệ!", "error");
    return;
  }
  document.getElementById("selected-files-list").textContent = `Đã chọn ${files.length} file: ${files.map(f => f.name).join(", ")}`;

  let combined = [];
  for (const file of files) {
    try {
      combined = combined.concat(extractJsonArraysFromText(await file.text()));
    } catch (err) {
      showToast(`File "${file.name}" bị lỗi cú pháp JSON: ${err.message}`, "error");
      return;
    }
  }
  processRawImportItems(combined);
}

// ==================== 7. QUIZ & PRACTICE ENGINE ====================
function startQuiz({ subjectId, title, mode, chapterKey = null, questions, timerEnabled = false, timerMinutes = 30, resumeSession = null }) {
  if (!questions || questions.length === 0) {
    showToast("Không có câu hỏi để bắt đầu!", "error");
    return;
  }
  stopQuizTimer();

  const subj = state.subjects[subjectId];
  const labelMap = buildChapterLabelMap(subj?.questions || questions);
  const prepared = questions.map(q => {
    const meta = parseChapterMeta(q.chapter);
    return { ...q, displayChapter: (labelMap.get(meta.key) || meta).label };
  });

  state.activeQuiz = {
    subjectId,
    title,
    mode, // "practice" | "wrong-review" | "exam"
    chapterKey,
    questions: prepared,
    currentIndex: resumeSession ? Math.min(resumeSession.currentIndex || 0, prepared.length - 1) : 0,
    userAnswers: resumeSession ? { ...(resumeSession.userAnswers || {}) } : {},
    flagged: new Set(resumeSession ? (resumeSession.flagged || []) : []),
    timerEnabled: mode === "exam" && timerEnabled,
    timerMinutes,
    secondsLeft: timerEnabled ? timerMinutes * 60 : 0,
    showResult: false,
    resultFilter: "all"
  };

  document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
  document.getElementById("quiz-view").classList.add("active");
  document.getElementById("quiz-active-container").classList.remove("hidden");
  document.getElementById("quiz-result-container").classList.add("hidden");

  const isExam = mode === "exam";
  const isChapterPractice = mode === "practice" && Boolean(chapterKey);
  document.getElementById("quiz-title").textContent = title;
  const modeBadge = document.getElementById("quiz-mode-badge");
  if (mode === "wrong-review") {
    modeBadge.textContent = "Ôn câu sai";
    modeBadge.style.background = "var(--danger-soft)";
    modeBadge.style.color = "var(--danger)";
  } else if (isExam) {
    modeBadge.textContent = "Kiểm tra (Thang 10)";
    modeBadge.style.background = "var(--primary-soft)";
    modeBadge.style.color = "var(--primary)";
  } else {
    modeBadge.textContent = "Luyện tập";
    modeBadge.style.background = "var(--success-soft)";
    modeBadge.style.color = "var(--success)";
  }

  document.getElementById("btn-quiz-submit").classList.toggle("hidden", !isExam);
  document.getElementById("btn-quiz-submit-top").classList.toggle("hidden", !isExam);
  document.getElementById("btn-practice-reset").classList.toggle("hidden", !isChapterPractice);

  const timerEl = document.getElementById("quiz-timer-display");
  if (state.activeQuiz.timerEnabled) {
    timerEl.classList.remove("hidden", "warning");
    updateTimerDisplay();
    state.timerInterval = setInterval(() => {
      if (!state.activeQuiz || state.activeQuiz.showResult) { stopQuizTimer(); return; }
      state.activeQuiz.secondsLeft--;
      updateTimerDisplay();
      if (state.activeQuiz.secondsLeft <= 0) {
        stopQuizTimer();
        showToast("Hết giờ! Hệ thống tự động nộp bài.", "info");
        submitExam();
      }
    }, 1000);
  } else {
    timerEl.classList.add("hidden");
  }

  renderQuizQuestion();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function stopQuizTimer() {
  if (state.timerInterval) { clearInterval(state.timerInterval); state.timerInterval = null; }
}

function updateTimerDisplay() {
  const qz = state.activeQuiz;
  if (!qz) return;
  const mins = Math.floor(Math.max(0, qz.secondsLeft) / 60);
  const secs = Math.max(0, qz.secondsLeft) % 60;
  const el = document.getElementById("quiz-timer-display");
  el.textContent = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  el.classList.toggle("warning", qz.secondsLeft <= 60);
}

function recordQuestionOutcome(subjectId, qId, selectedIdx, isCorrect) {
  const prog = ensureProgress(subjectId);
  const prev = prog.answered[qId] || { correct: false, attempts: 0, wrongCount: 0, lastAnswer: null };
  prog.answered[qId] = {
    correct: isCorrect,
    attempts: (prev.attempts || 0) + 1,
    wrongCount: (prev.wrongCount || 0) + (isCorrect ? 0 : 1),
    lastAnswer: selectedIdx
  };
  const wrongSet = new Set(prog.wrongIds || []);
  if (isCorrect) wrongSet.delete(qId);
  else wrongSet.add(qId);
  prog.wrongIds = Array.from(wrongSet);
}

function renderQuizQuestion() {
  const qz = state.activeQuiz;
  if (!qz) return;

  const total = qz.questions.length;
  const idx = qz.currentIndex;
  const q = qz.questions[idx];
  const chosen = qz.userAnswers[q.id];
  const isPractice = qz.mode !== "exam";
  const isAnswered = chosen !== undefined;

  document.getElementById("quiz-progress-text").textContent = `Câu ${idx + 1} / ${total}`;
  document.getElementById("quiz-progress-fill").style.width = `${Math.round((Object.keys(qz.userAnswers).length / total) * 100)}%`;
  document.getElementById("quiz-q-number").textContent = `Câu ${idx + 1}`;
  document.getElementById("quiz-q-chapter").textContent = q.displayChapter;
  document.getElementById("quiz-q-text").textContent = q.question;

  const flagBtn = document.getElementById("btn-quiz-flag");
  const isFlagged = qz.flagged.has(q.id);
  flagBtn.textContent = isFlagged ? "🚩 Đã cắm cờ (F)" : "🏳️ Cắm cờ (F)";
  flagBtn.style.borderColor = isFlagged ? "var(--warning)" : "";
  flagBtn.style.background = isFlagged ? "var(--warning-soft)" : "";
  flagBtn.style.color = isFlagged ? "var(--warning)" : "";

  const letters = ["A", "B", "C", "D", "E", "F"];
  document.getElementById("quiz-options-list").innerHTML = q.options.map((opt, oIdx) => {
    let cls = "option-btn";
    if (isPractice && isAnswered) {
      if (oIdx === q.answer) cls += " correct";
      else if (oIdx === chosen) cls += " wrong";
    } else if (chosen === oIdx) {
      cls += " selected";
    }
    return `
      <button type="button" class="${cls}" data-opt-idx="${oIdx}" ${isPractice && isAnswered ? "disabled" : ""}>
        <span class="option-key">${letters[oIdx] || oIdx + 1}</span>
        <span>${escapeHtml(opt)}</span>
      </button>`;
  }).join("");

  const fbBox = document.getElementById("quiz-feedback-box");
  if (isPractice && isAnswered) {
    const isCorrect = chosen === q.answer;
    fbBox.classList.remove("hidden", "correct", "wrong");
    fbBox.classList.add(isCorrect ? "correct" : "wrong");

    const statusEl = document.getElementById("quiz-feedback-status");
    statusEl.textContent = isCorrect
      ? (qz.mode === "wrong-review" ? "✅ Chính xác! Câu này đã được gỡ khỏi danh sách câu sai." : "✅ Chính xác!")
      : `❌ Chưa đúng. Đáp án đúng là ${letters[q.answer]}: ${q.options[q.answer]}`;
    statusEl.style.color = isCorrect ? "var(--success)" : "var(--danger)";

    document.getElementById("quiz-feedback-explanation").innerHTML = q.explanation
      ? `<strong>Giải thích:</strong> ${escapeHtml(q.explanation)}`
      : `<span class="text-muted">Chưa có giải thích chi tiết cho câu này.</span>`;
    document.getElementById("quiz-feedback-citation").textContent = q.citation ? `Nguồn trích dẫn: ${q.citation}` : "";
  } else {
    fbBox.classList.add("hidden");
  }

  document.getElementById("btn-quiz-prev").disabled = idx === 0;
  document.getElementById("btn-quiz-next").textContent = idx === total - 1
    ? (isPractice ? "Hoàn tất" : "Câu cuối")
    : "Câu tiếp theo →";

  renderQuizPalette();
}

function renderQuizPalette() {
  const qz = state.activeQuiz;
  if (!qz) return;
  const isPractice = qz.mode !== "exam";
  document.getElementById("quiz-palette-grid").innerHTML = qz.questions.map((q, i) => {
    const chosen = qz.userAnswers[q.id];
    let cls = "palette-btn";
    if (i === qz.currentIndex) cls += " current";
    if (qz.flagged.has(q.id)) cls += " flagged";
    if (chosen !== undefined) {
      cls += isPractice ? (chosen === q.answer ? " correct" : " wrong") : " answered";
    }
    return `<button type="button" class="${cls}" data-q-idx="${i}">${i + 1}</button>`;
  }).join("");
}

function handleSelectOption(optIdx) {
  const qz = state.activeQuiz;
  if (!qz || qz.showResult) return;
  const q = qz.questions[qz.currentIndex];
  if (!q || optIdx < 0 || optIdx >= q.options.length) return;

  const isPractice = qz.mode !== "exam";
  if (isPractice && qz.userAnswers[q.id] !== undefined) return;

  qz.userAnswers[q.id] = optIdx;
  if (isPractice) {
    recordQuestionOutcome(qz.subjectId, q.id, optIdx, optIdx === q.answer);
    if (qz.mode === "practice" && qz.chapterKey) {
      savePracticeChapterSession(qz, { immediate: false });
    } else {
      persistProgress(qz.subjectId, { immediate: false });
    }
  }
  renderQuizQuestion();
}

function submitExam() {
  const qz = state.activeQuiz;
  if (!qz || qz.showResult) return;
  stopQuizTimer();
  qz.showResult = true;

  let correctCount = 0, wrongCount = 0, skippedCount = 0;
  for (const q of qz.questions) {
    const chosen = qz.userAnswers[q.id];
    if (chosen === undefined) { skippedCount++; }
    else if (chosen === q.answer) { correctCount++; recordQuestionOutcome(qz.subjectId, q.id, chosen, true); }
    else { wrongCount++; recordQuestionOutcome(qz.subjectId, q.id, chosen, false); }
  }

  const total = qz.questions.length;
  const score10 = total > 0 ? Number(((correctCount / total) * 10).toFixed(2)) : 0;
  const prog = ensureProgress(qz.subjectId);
  prog.examHistory = prog.examHistory || [];
  prog.examHistory.unshift({ id: uid("hist"), name: qz.title, score10, correctCount, totalCount: total, date: Date.now() });
  if (prog.examHistory.length > 100) prog.examHistory.length = 100;
  persistProgress(qz.subjectId, { immediate: true });

  document.getElementById("quiz-active-container").classList.add("hidden");
  document.getElementById("btn-quiz-submit-top").classList.add("hidden");
  document.getElementById("quiz-timer-display").classList.add("hidden");
  document.getElementById("quiz-result-container").classList.remove("hidden");

  document.getElementById("result-score-10").textContent = `${score10} / 10`;
  document.getElementById("result-stats-detail").textContent =
    `Đúng ${correctCount}/${total} câu • Sai ${wrongCount} câu${skippedCount ? ` • Bỏ trống ${skippedCount} câu` : ""}`;

  renderResultReview("all");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function renderResultReview(filter) {
  const qz = state.activeQuiz;
  if (!qz) return;
  qz.resultFilter = filter;
  const letters = ["A", "B", "C", "D", "E", "F"];

  document.querySelectorAll("#result-filter-tabs button").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.rfilter === filter);
  });

  const items = qz.questions
    .map((q, idx) => ({ q, idx, chosen: qz.userAnswers[q.id], isFlagged: qz.flagged.has(q.id) }))
    .filter(item => filter === "wrong" ? item.chosen !== item.q.answer : filter === "flagged" ? item.isFlagged : true);

  const listEl = document.getElementById("result-review-list");
  if (items.length === 0) {
    listEl.innerHTML = `<div class="empty-state">Không có câu hỏi nào thuộc bộ lọc này.</div>`;
    return;
  }

  listEl.innerHTML = items.map(({ q, idx, chosen, isFlagged }) => {
    const isCorrect = chosen === q.answer;
    const badgeStyle = isCorrect
      ? "background: var(--success-soft); color: var(--success);"
      : "background: var(--danger-soft); color: var(--danger);";

    return `
      <div class="review-card">
        <div class="flex-row mb-3" style="justify-content: space-between;">
          <div class="flex-row">
            <span class="badge-pill" style="${badgeStyle}">Câu ${idx + 1}: ${isCorrect ? "Đúng" : (chosen === undefined ? "Chưa chọn" : "Sai")}</span>
            <span class="text-muted" style="font-size: 0.78rem;">${escapeHtml(q.displayChapter)}</span>
          </div>
          ${isFlagged ? `<span class="badge-pill" style="background: var(--warning-soft); color: var(--warning);">🚩 Cắm cờ</span>` : ""}
        </div>
        <div style="font-weight: 600; margin-bottom: 10px; white-space: pre-wrap;">${escapeHtml(q.question)}</div>
        <div style="display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px;">
          ${q.options.map((opt, oIdx) => {
            let bg = "transparent", border = "var(--border)", weight = "400";
            if (oIdx === q.answer) { bg = "var(--success-soft)"; border = "var(--success-border)"; weight = "600"; }
            else if (oIdx === chosen) { bg = "var(--danger-soft)"; border = "var(--danger-border)"; weight = "600"; }
            return `<div style="padding: 8px 11px; border-radius: 7px; border: 1px solid ${border}; background: ${bg}; font-size: 0.88rem; font-weight: ${weight};">
              <strong>${letters[oIdx]}.</strong> ${escapeHtml(opt)}
            </div>`;
          }).join("")}
        </div>
        ${q.explanation ? `<div style="font-size: 0.86rem; background: var(--surface-soft); padding: 10px 12px; border-radius: 7px;"><strong>Giải thích:</strong> ${escapeHtml(q.explanation)}</div>` : ""}
        ${q.citation ? `<div class="text-muted mt-2" style="font-size: 0.8rem; font-style: italic;">Nguồn: ${escapeHtml(q.citation)}</div>` : ""}
      </div>`;
  }).join("");
}

// ==================== 8. EVENT LISTENERS ====================
document.getElementById("theme-toggle-btn").addEventListener("click", toggleTheme);
document.querySelectorAll("#main-nav .nav-tab").forEach(btn => btn.addEventListener("click", () => switchPage(btn.dataset.page)));
document.getElementById("brand-home-link").addEventListener("click", e => { e.preventDefault(); switchPage("home"); });
document.querySelectorAll("[data-close-modal]").forEach(btn => btn.addEventListener("click", () => closeModal(btn.dataset.closeModal)));
document.querySelectorAll(".modal-backdrop").forEach(b => b.addEventListener("click", e => { if (e.target === b) b.classList.remove("open"); }));

["home-subject-select", "mixer-subject-select", "import-subject-select"].forEach(id => {
  document.getElementById(id).addEventListener("change", e => {
    if (e.target.value && state.subjects[e.target.value]) {
      state.currentSubjectId = e.target.value;
      saveLocalData(state);
      renderAllPages();
    }
  });
});

document.getElementById("btn-add-subject").addEventListener("click", () => {
  state.subjectModalMode = "add";
  document.getElementById("subject-modal-title").textContent = "Thêm môn học mới";
  document.getElementById("subject-modal-input").value = "";
  openModal("subject-modal");
  setTimeout(() => document.getElementById("subject-modal-input").focus(), 60);
});

document.getElementById("btn-rename-subject").addEventListener("click", () => {
  const subj = state.subjects[state.currentSubjectId];
  if (!subj) return;
  state.subjectModalMode = "rename";
  document.getElementById("subject-modal-title").textContent = "Đổi tên môn học";
  document.getElementById("subject-modal-input").value = subj.name;
  openModal("subject-modal");
  setTimeout(() => document.getElementById("subject-modal-input").focus(), 60);
});

document.getElementById("subject-modal-form").addEventListener("submit", async e => {
  e.preventDefault();
  const name = document.getElementById("subject-modal-input").value.trim();
  if (!name) return;

  if (state.subjectModalMode === "add") {
    const id = uid("subj");
    state.subjects[id] = { id, name, questions: [], savedExams: [], updatedAt: Date.now() };
    state.progress[id] = createEmptyProgress();
    state.currentSubjectId = id;
    await persistSubject(id);
    await persistProgress(id, { immediate: true });
    showToast(`Đã thêm môn "${name}"`, "success");
  } else {
    const subj = state.subjects[state.currentSubjectId];
    if (subj) { subj.name = name; await persistSubject(subj.id); showToast("Đã đổi tên môn học!", "success"); }
  }
  closeModal("subject-modal");
  renderAllPages();
});

document.getElementById("btn-delete-subject").addEventListener("click", async () => {
  const subj = state.subjects[state.currentSubjectId];
  if (!subj) return;
  if (!confirm(`Bạn có chắc muốn xóa môn "${subj.name}" cùng toàn bộ câu hỏi và tiến độ?`)) return;
  await removeSubjectEverywhere(subj.id);
  renderAllPages();
  showToast("Đã xóa môn học.", "info");
});

document.getElementById("btn-review-wrong").addEventListener("click", () => {
  const subj = state.subjects[state.currentSubjectId];
  if (!subj) return;
  const wrongSet = new Set(ensureProgress(subj.id).wrongIds || []);
  const wrongQuestions = (subj.questions || []).filter(q => wrongSet.has(q.id));
  if (wrongQuestions.length === 0) { showToast("Bạn không có câu sai nào cần ôn!", "info"); return; }
  startQuiz({ subjectId: subj.id, title: `Ôn tập câu sai — ${subj.name}`, mode: "wrong-review", questions: shuffleArray(wrongQuestions) });
});

// Mở Luyện tập (có hỏi Tiếp tục / Làm lại nếu đang luyện dở) hoặc Kiểm tra chương
document.getElementById("chapter-list").addEventListener("click", e => {
  const practiceBtn = e.target.closest(".btn-ch-practice");
  const examBtn = e.target.closest(".btn-ch-exam");
  if (!practiceBtn && !examBtn) return;

  const chKey = (practiceBtn || examBtn).dataset.chKey;
  const subj = state.subjects[state.currentSubjectId];
  if (!subj) return;
  const ch = groupQuestionsByChapter(subj.questions || []).find(c => c.key === chKey);
  if (!ch) return;

  if (practiceBtn) {
    const savedSess = getValidChapterSession(subj.id, ch.key, ch.questions);
    if (savedSess) {
      state.pendingResumeChapter = {
        subjectId: subj.id,
        chapterKey: ch.key,
        chapterName: ch.name,
        questions: ch.questions,
        session: savedSess
      };
      document.getElementById("resume-modal-desc").innerHTML =
        `Bạn đang luyện dở <strong>${escapeHtml(ch.name)}</strong> tại <strong>Câu ${savedSess.currentIndex + 1} / ${ch.questions.length}</strong> (đã trả lời ${savedSess.answeredCount}/${ch.questions.length} câu). Bạn muốn tiếp tục hay làm lại từ đầu?`;
      document.getElementById("btn-resume-continue").textContent = `Tiếp tục (Câu ${savedSess.currentIndex + 1})`;
      openModal("resume-modal");
    } else {
      startQuiz({
        subjectId: subj.id,
        title: `Luyện tập: ${ch.name}`,
        mode: "practice",
        chapterKey: ch.key,
        questions: ch.questions
      });
    }
  } else {
    startQuiz({
      subjectId: subj.id,
      title: `Kiểm tra: ${ch.name}`,
      mode: "exam",
      questions: shuffleArray(ch.questions),
      timerEnabled: true,
      timerMinutes: Math.max(5, Math.ceil(ch.questions.length))
    });
  }
});

document.getElementById("btn-resume-continue").addEventListener("click", () => {
  const p = state.pendingResumeChapter;
  closeModal("resume-modal");
  if (!p) return;
  state.pendingResumeChapter = null;
  startQuiz({
    subjectId: p.subjectId,
    title: `Luyện tập: ${p.chapterName}`,
    mode: "practice",
    chapterKey: p.chapterKey,
    questions: p.questions,
    resumeSession: p.session
  });
});

document.getElementById("btn-resume-restart").addEventListener("click", () => {
  const p = state.pendingResumeChapter;
  closeModal("resume-modal");
  if (!p) return;
  state.pendingResumeChapter = null;
  clearPracticeChapterSession(p.subjectId, p.chapterKey, {
    immediate: true,
    resetAnswered: true,
    questions: p.questions
  });
  startQuiz({
    subjectId: p.subjectId,
    title: `Luyện tập: ${p.chapterName}`,
    mode: "practice",
    chapterKey: p.chapterKey,
    questions: p.questions
  });
});

document.getElementById("btn-practice-reset").addEventListener("click", () => {
  const qz = state.activeQuiz;
  if (!qz || qz.mode !== "practice" || !qz.chapterKey) return;
  if (!confirm("Làm lại chương này từ Câu 1? (Tiến độ đã làm của chương này sẽ đặt lại về 0, danh sách câu sai vẫn được giữ)")) return;
  clearPracticeChapterSession(qz.subjectId, qz.chapterKey, {
    immediate: true,
    resetAnswered: true,
    questions: qz.questions
  });
  qz.currentIndex = 0;
  qz.userAnswers = {};
  qz.flagged = new Set();
  renderQuizQuestion();
  showToast("Đã đặt lại phiên luyện tập chương này.", "info");
});

document.querySelectorAll("#mix-mode-tabs button").forEach(btn => {
  btn.addEventListener("click", () => {
    state.mixMode = btn.dataset.mixMode;
    document.querySelectorAll("#mix-mode-tabs button").forEach(b => b.classList.toggle("active", b === btn));
    document.getElementById("mix-panel-random").classList.toggle("hidden", state.mixMode !== "random");
    document.getElementById("mix-panel-per-chapter").classList.toggle("hidden", state.mixMode !== "per-chapter");
  });
});

document.getElementById("mix-random-chapters").addEventListener("change", updateRandomMaxHint);
document.getElementById("btn-mix-select-all").addEventListener("click", () => { document.querySelectorAll(".mix-random-cb").forEach(cb => { cb.checked = true; }); updateRandomMaxHint(); });
document.getElementById("btn-mix-deselect-all").addEventListener("click", () => { document.querySelectorAll(".mix-random-cb").forEach(cb => { cb.checked = false; }); updateRandomMaxHint(); });
document.getElementById("mix-preset-pills").addEventListener("click", e => {
  const pill = e.target.closest(".preset-pill");
  if (!pill) return;
  const maxAvail = updateRandomMaxHint();
  const val = pill.dataset.count === "all" ? maxAvail : Math.min(Number(pill.dataset.count), maxAvail);
  document.getElementById("mix-random-count").value = String(Math.max(1, val));
});
document.getElementById("mix-per-chapter-list").addEventListener("input", updatePerChapterTotal);
document.getElementById("btn-mix-distribute-even").addEventListener("click", distributeEvenly);
document.getElementById("mix-timer-enabled").addEventListener("change", e => {
  document.getElementById("mix-timer-input-wrap").style.opacity = e.target.checked ? "1" : "0.4";
  document.getElementById("mix-timer-minutes").disabled = !e.target.checked;
});

document.getElementById("btn-mix-start").addEventListener("click", () => {
  const built = buildMixedQuestions();
  if (!built) return;
  startQuiz({ subjectId: built.subjectId, title: built.name, mode: "exam", questions: built.questions, timerEnabled: built.timerEnabled, timerMinutes: built.timerMinutes });
});

document.getElementById("btn-mix-save").addEventListener("click", async () => {
  const built = buildMixedQuestions();
  if (!built) return;
  const subj = state.subjects[built.subjectId];
  subj.savedExams = subj.savedExams || [];
  subj.savedExams.unshift({
    id: uid("exam"), name: built.name, questionIds: built.questions.map(q => q.id),
    timerEnabled: built.timerEnabled, timerMinutes: built.timerMinutes, createdAt: Date.now()
  });
  await persistSubject(subj.id);
  renderMixerPage();
  showToast(`Đã lưu bộ đề "${built.name}"!`, "success");
});

document.getElementById("saved-exams-list").addEventListener("click", async e => {
  const runBtn = e.target.closest(".btn-run-saved-exam");
  const delBtn = e.target.closest(".btn-del-saved-exam");
  const subj = state.subjects[state.currentSubjectId];
  if (!subj) return;

  if (runBtn) {
    const exam = (subj.savedExams || []).find(x => x.id === runBtn.dataset.examId);
    if (!exam) return;
    const qMap = new Map((subj.questions || []).map(q => [q.id, q]));
    const qs = exam.questionIds.map(id => qMap.get(id)).filter(Boolean);
    if (qs.length === 0) { showToast("Các câu hỏi của bộ đề này không còn tồn tại!", "error"); return; }
    startQuiz({ subjectId: subj.id, title: exam.name, mode: "exam", questions: qs, timerEnabled: exam.timerEnabled, timerMinutes: exam.timerMinutes });
  } else if (delBtn) {
    subj.savedExams = (subj.savedExams || []).filter(x => x.id !== delBtn.dataset.examId);
    await persistSubject(subj.id);
    renderMixerPage();
    showToast("Đã xóa bộ đề đã lưu.", "info");
  }
});

document.getElementById("btn-import-new-subject-toggle").addEventListener("click", () => {
  const row = document.getElementById("import-new-subject-row");
  row.classList.toggle("hidden");
  if (!row.classList.contains("hidden")) document.getElementById("import-new-subject-name").focus();
});

document.getElementById("btn-import-create-subject").addEventListener("click", async () => {
  const input = document.getElementById("import-new-subject-name");
  const name = input.value.trim();
  if (!name) return;
  const id = uid("subj");
  state.subjects[id] = { id, name, questions: [], savedExams: [], updatedAt: Date.now() };
  state.progress[id] = createEmptyProgress();
  state.currentSubjectId = id;
  input.value = "";
  document.getElementById("import-new-subject-row").classList.add("hidden");
  await persistSubject(id);
  await persistProgress(id, { immediate: true });
  renderAllPages();
  showToast(`Đã tạo môn "${name}"`, "success");
});

document.querySelectorAll("#import-method-tabs button").forEach(btn => {
  btn.addEventListener("click", () => {
    state.importTab = btn.dataset.importTab;
    document.querySelectorAll("#import-method-tabs button").forEach(b => b.classList.toggle("active", b === btn));
    document.getElementById("import-panel-file").classList.toggle("hidden", state.importTab !== "file");
    document.getElementById("import-panel-paste").classList.toggle("hidden", state.importTab !== "paste");
  });
});

const dropzone = document.getElementById("json-dropzone");
const fileInput = document.getElementById("json-file-input");
dropzone.addEventListener("click", () => fileInput.click());
dropzone.addEventListener("dragover", e => { e.preventDefault(); dropzone.classList.add("dragover"); });
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
dropzone.addEventListener("drop", e => { e.preventDefault(); dropzone.classList.remove("dragover"); handleFilesUpload(e.dataTransfer.files); });
fileInput.addEventListener("change", e => { handleFilesUpload(e.target.files); fileInput.value = ""; });

document.getElementById("btn-parse-json").addEventListener("click", () => {
  const raw = document.getElementById("json-paste-input").value;
  if (!raw.trim()) { showToast("Khung nhập JSON đang trống!", "error"); return; }
  try { processRawImportItems(extractJsonArraysFromText(raw)); }
  catch (err) { showToast("Lỗi cú pháp JSON: " + err.message + " — Hãy dùng Prompt 3 để nhờ AI sửa nhanh!", "error"); }
});

document.getElementById("btn-clear-import").addEventListener("click", () => {
  document.getElementById("json-paste-input").value = "";
  state.pendingImport = null;
  renderImportPreview();
});
document.getElementById("btn-cancel-preview").addEventListener("click", () => { state.pendingImport = null; renderImportPreview(); });

document.getElementById("btn-save-import").addEventListener("click", async () => {
  const pending = state.pendingImport;
  if (!pending || pending.validQuestions.length === 0) return;
  const subj = state.subjects[pending.subjectId];
  if (!subj) return;

  const merged = [...(subj.questions || []), ...pending.validQuestions];
  const labelMap = buildChapterLabelMap(merged);
  subj.questions = merged.map(q => {
    const meta = parseChapterMeta(q.chapter);
    return { ...q, chapter: (labelMap.get(meta.key) || meta).label };
  });

  state.currentSubjectId = subj.id;
  await persistSubject(subj.id);

  const addedCount = pending.validQuestions.length;
  state.pendingImport = null;
  document.getElementById("json-paste-input").value = "";
  document.getElementById("selected-files-list").textContent = "";
  renderImportPreview();
  renderAllPages();
  showToast(`Đã lưu & đồng bộ thành công ${addedCount} câu hỏi mới!`, "success");
});

document.querySelectorAll(".copy-prompt-btn").forEach(btn => {
  btn.addEventListener("click", async () => {
    const text = document.getElementById(btn.dataset.target)?.textContent || "";
    try {
      await navigator.clipboard.writeText(text);
      const orig = btn.textContent;
      btn.textContent = "Đã copy ✓";
      setTimeout(() => { btn.textContent = orig; }, 1600);
      showToast("Đã sao chép vào bộ nhớ tạm!", "success");
    } catch { showToast("Không thể tự copy, hãy bôi đen và nhấn Ctrl+C.", "error"); }
  });
});

document.getElementById("btn-export-backup").addEventListener("click", () => {
  const payload = { app: "Web On Da Nang", version: 1, exportedAt: new Date().toISOString(), subjects: state.subjects, progress: state.progress };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `web-on-da-nang-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("Đã tải xuống file sao lưu!", "success");
});

const backupInput = document.getElementById("backup-file-input");
document.getElementById("btn-import-backup").addEventListener("click", () => backupInput.click());
backupInput.addEventListener("change", async e => {
  const file = e.target.files?.[0];
  backupInput.value = "";
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (!parsed || typeof parsed.subjects !== "object") throw new Error("File sao lưu không đúng cấu trúc.");
    if (!confirm("Khôi phục sao lưu sẽ gộp/cập nhật các môn học từ file vào dữ liệu hiện tại. Tiếp tục?")) return;
    for (const [sid, sdata] of Object.entries(parsed.subjects)) { state.subjects[sid] = sdata; await persistSubject(sid); }
    if (parsed.progress && typeof parsed.progress === "object") {
      for (const [sid, pdata] of Object.entries(parsed.progress)) { state.progress[sid] = pdata; await persistProgress(sid, { immediate: true }); }
    }
    state.currentSubjectId = Object.keys(state.subjects)[0] || null;
    saveLocalData(state);
    renderAllPages();
    showToast("Đã khôi phục sao lưu thành công!", "success");
  } catch (err) { showToast("Lỗi khôi phục: " + err.message, "error"); }
});

document.getElementById("quiz-options-list").addEventListener("click", e => {
  const btn = e.target.closest(".option-btn");
  if (btn && !btn.disabled) handleSelectOption(Number(btn.dataset.optIdx));
});
document.getElementById("quiz-palette-grid").addEventListener("click", e => {
  const btn = e.target.closest(".palette-btn");
  if (btn && state.activeQuiz) {
    state.activeQuiz.currentIndex = Number(btn.dataset.qIdx);
    if (state.activeQuiz.mode === "practice") savePracticeChapterSession(state.activeQuiz);
    renderQuizQuestion();
  }
});
document.getElementById("btn-quiz-flag").addEventListener("click", () => {
  const qz = state.activeQuiz;
  if (!qz) return;
  const q = qz.questions[qz.currentIndex];
  if (qz.flagged.has(q.id)) qz.flagged.delete(q.id); else qz.flagged.add(q.id);
  if (qz.mode === "practice") savePracticeChapterSession(qz);
  renderQuizQuestion();
});
document.getElementById("btn-quiz-prev").addEventListener("click", () => {
  if (state.activeQuiz?.currentIndex > 0) {
    state.activeQuiz.currentIndex--;
    if (state.activeQuiz.mode === "practice") savePracticeChapterSession(state.activeQuiz);
    renderQuizQuestion();
  }
});
document.getElementById("btn-quiz-next").addEventListener("click", () => {
  const qz = state.activeQuiz;
  if (!qz) return;
  if (qz.currentIndex < qz.questions.length - 1) {
    qz.currentIndex++;
    if (qz.mode === "practice") savePracticeChapterSession(qz);
    renderQuizQuestion();
  } else if (qz.mode !== "exam") {
    switchPage("home");
  }
});

function confirmAndSubmitExam() {
  const qz = state.activeQuiz;
  if (!qz || qz.showResult) return;
  const unanswered = qz.questions.length - Object.keys(qz.userAnswers).length;
  if (confirm(unanswered > 0 ? `Còn ${unanswered} câu chưa chọn đáp án. Bạn có chắc muốn nộp bài ngay?` : "Xác nhận nộp bài và chấm điểm?")) {
    submitExam();
  }
}
document.getElementById("btn-quiz-submit").addEventListener("click", confirmAndSubmitExam);
document.getElementById("btn-quiz-submit-top").addEventListener("click", confirmAndSubmitExam);
document.getElementById("btn-quiz-exit").addEventListener("click", () => {
  const qz = state.activeQuiz;
  if (qz && qz.mode === "exam" && !qz.showResult && !confirm("Bài kiểm tra chưa nộp. Thoát ra sẽ không lưu kết quả bài này?")) return;
  switchPage(state.currentPage || "home");
});
document.querySelectorAll("#result-filter-tabs button").forEach(btn => btn.addEventListener("click", () => renderResultReview(btn.dataset.rfilter)));
document.getElementById("btn-result-retry").addEventListener("click", () => {
  const qz = state.activeQuiz;
  if (!qz) return;
  startQuiz({ subjectId: qz.subjectId, title: qz.title, mode: "exam", questions: shuffleArray(qz.questions), timerEnabled: qz.timerEnabled, timerMinutes: qz.timerMinutes });
});
document.getElementById("btn-result-home").addEventListener("click", () => switchPage("home"));

document.addEventListener("keydown", e => {
  const qz = state.activeQuiz;
  if (!qz || qz.showResult || document.querySelector(".modal-backdrop.open")) return;
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

  const key = e.key.toLowerCase();
  if (["1", "2", "3", "4"].includes(key)) { e.preventDefault(); handleSelectOption(Number(key) - 1); }
  else if (["a", "b", "c", "d"].includes(key)) { e.preventDefault(); handleSelectOption(key.charCodeAt(0) - 97); }
  else if (e.key === "ArrowLeft") {
    e.preventDefault();
    if (qz.currentIndex > 0) {
      qz.currentIndex--;
      if (qz.mode === "practice") savePracticeChapterSession(qz);
      renderQuizQuestion();
    }
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    if (qz.currentIndex < qz.questions.length - 1) {
      qz.currentIndex++;
      if (qz.mode === "practice") savePracticeChapterSession(qz);
      renderQuizQuestion();
    }
  } else if (key === "f") {
    e.preventDefault();
    const q = qz.questions[qz.currentIndex];
    if (qz.flagged.has(q.id)) qz.flagged.delete(q.id); else qz.flagged.add(q.id);
    if (qz.mode === "practice") savePracticeChapterSession(qz);
    renderQuizQuestion();
  }
});

// Tự động lưu tiến độ luyện tập và đẩy đồng bộ khi rời tab / đóng trình duyệt
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    if (state.activeQuiz?.mode === "practice") savePracticeChapterSession(state.activeQuiz, { immediate: false });
    flushPendingProgressSync();
  }
});
window.addEventListener("pagehide", () => {
  if (state.activeQuiz?.mode === "practice") savePracticeChapterSession(state.activeQuiz, { immediate: false });
  flushPendingProgressSync();
});

// ==================== 9. AUTHENTICATION ====================
document.getElementById("auth-btn").addEventListener("click", () => openModal("auth-modal"));
document.getElementById("auth-mode-toggle").addEventListener("click", () => {
  state.authMode = state.authMode === "login" ? "register" : "login";
  const isReg = state.authMode === "register";
  document.getElementById("auth-modal-title").textContent = isReg ? "Đăng ký tài khoản mới" : "Đăng nhập đồng bộ Cloud";
  document.getElementById("btn-email-submit").textContent = isReg ? "Tạo tài khoản" : "Đăng nhập";
  document.getElementById("auth-toggle-prompt").textContent = isReg ? "Đã có tài khoản?" : "Chưa có tài khoản?";
  document.getElementById("auth-mode-toggle").textContent = isReg ? "Đăng nhập" : "Đăng ký ngay";
});

document.getElementById("btn-google-login").addEventListener("click", async () => {
  try { await signInWithPopup(auth, googleProvider); closeModal("auth-modal"); showToast("Đăng nhập Google thành công!", "success"); }
  catch (err) { showToast("Lỗi đăng nhập Google: " + err.message, "error"); }
});

document.getElementById("email-auth-form").addEventListener("submit", async e => {
  e.preventDefault();
  const email = document.getElementById("auth-email").value.trim();
  const password = document.getElementById("auth-password").value;
  const btn = document.getElementById("btn-email-submit");
  btn.disabled = true;
  try {
    if (state.authMode === "register") {
      await createUserWithEmailAndPassword(auth, email, password);
      showToast("Đăng ký & đăng nhập thành công!", "success");
    } else {
      await signInWithEmailAndPassword(auth, email, password);
      showToast("Đăng nhập thành công!", "success");
    }
    closeModal("auth-modal");
    document.getElementById("email-auth-form").reset();
  } catch (err) { showToast("Lỗi xác thực: " + err.message, "error"); }
  finally { btn.disabled = false; }
});

document.getElementById("btn-logout").addEventListener("click", async () => {
  try {
    await flushPendingProgressSync();
    await signOut(auth);
    closeModal("auth-modal");
    showToast("Đã đăng xuất. Dữ liệu vẫn được giữ trên trình duyệt.", "info");
  } catch (err) { showToast("Lỗi đăng xuất: " + err.message, "error"); }
});

document.getElementById("btn-force-sync").addEventListener("click", async () => {
  await flushPendingProgressSync();
  await syncFromCloud();
  closeModal("auth-modal");
  showToast("Đã đồng bộ lại dữ liệu Cloud!", "success");
});

onAuthStateChanged(auth, async user => {
  state.user = user || null;
  const authBtn = document.getElementById("auth-btn");
  const outView = document.getElementById("auth-logged-out-view");
  const inView = document.getElementById("auth-logged-in-view");

  if (user) {
    const displayName = user.displayName || user.email || "Tài khoản";
    authBtn.textContent = displayName.length > 18 ? displayName.slice(0, 16) + "…" : displayName;
    outView.classList.add("hidden");
    inView.classList.remove("hidden");
    document.getElementById("auth-modal-title").textContent = "Tài khoản đồng bộ";
    document.getElementById("auth-user-email").textContent = user.email || displayName;
    await syncFromCloud();
  } else {
    authBtn.textContent = "Đăng nhập";
    outView.classList.remove("hidden");
    inView.classList.add("hidden");
    document.getElementById("auth-modal-title").textContent = "Đăng nhập đồng bộ Cloud";
    setSyncStatus("local", "Lưu cục bộ");
  }
});

// ==================== 10. BOOTSTRAP ====================
function cleanupLegacySkippedRecords() {
  let cleanedAny = false;
  for (const prog of Object.values(state.progress || {})) {
    if (!prog?.answered) continue;
    for (const [qid, rec] of Object.entries(prog.answered)) {
      if (rec && rec.lastAnswer === -1) {
        delete prog.answered[qid];
        cleanedAny = true;
      }
    }
  }
  if (cleanedAny) saveLocalData(state);
}

initTheme();
loadLocalData(state);
cleanupLegacySkippedRecords();
const savedPage = loadSavedPage();
switchPage(savedPage);
