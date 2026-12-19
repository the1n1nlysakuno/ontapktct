import { showToast } from "./utils.js";

export const STORAGE_KEY = "web_on_da_nang_v1";
export const PAGE_KEY = "web_on_da_nang_current_page_v1";
export const THEME_KEY = "web_on_da_nang_theme_v1";

export const DEFAULT_SAMPLE_SUBJECT = {
  id: "subj_sample_demo",
  name: "Môn mẫu — Làm quen Web Ôn Đa Năng",
  isSample: true,
  updatedAt: 1,
  savedExams: [],
  questions: [
    {
      id: "q_demo_1",
      chapter: "Chương 1: Hướng dẫn sử dụng nhanh",
      question: "Phím tắt nào dùng để cắm cờ câu hỏi đang phân vân khi làm bài?",
      options: ["Phím F", "Phím Space", "Phím Enter", "Phím Esc"],
      answer: 0,
      citation: "Hướng dẫn phím tắt - Trang chủ",
      explanation: "Bạn có thể nhấn phím F để cắm cờ câu phân vân, nhấn 1-4 hoặc A-D để chọn đáp án và mũi tên trái/phải để chuyển câu."
    },
    {
      id: "q_demo_2",
      chapter: "Chương 1: Hướng dẫn sử dụng nhanh",
      question: "Khi ôn tập lại câu đã làm sai và trả lời đúng, hệ thống sẽ xử lý như thế nào?",
      options: [
        "Giữ nguyên trong danh sách câu sai mãi mãi",
        "Tự động xóa câu hỏi đó khỏi danh sách câu sai",
        "Xóa luôn câu hỏi khỏi ngân hàng đề",
        "Reset toàn bộ điểm môn học"
      ],
      answer: 1,
      citation: "Tính năng Ôn tập câu sai",
      explanation: "Hệ thống tự động loại bỏ câu hỏi khỏi danh sách cần ôn lại ngay khi bạn trả lời đúng."
    },
    {
      id: "q_demo_3",
      chapter: "Chương 2: Mẹo nhập dữ liệu bằng AI",
      question: "Để AI (ChatGPT/Gemini) chuyển file PDF/Word sang JSON đầy đủ không bị cắt xén, nên chia lô bao nhiêu câu mỗi lượt?",
      options: ["5–10 câu", "40–50 câu", "300–500 câu", "Toàn bộ file trong 1 lần"],
      answer: 1,
      citation: "Trang 3 — Hướng dẫn tạo JSON bằng AI",
      explanation: "Chia lô 40–50 câu mỗi lượt giúp AI giữ nguyên văn câu hỏi, đủ giải thích và không bị chạm giới hạn độ dài phản hồi."
    }
  ]
};

export function createEmptyProgress() {
  return {
    answered: {},
    wrongIds: [],
    examHistory: [],
    chapterSessions: {}, // { [chapterKey]: { currentIndex, userAnswers, flagged, updatedAt } }
    updatedAt: Date.now()
  };
}

export function loadLocalData(state) {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      state.subjects = parsed.subjects || {};
      state.progress = parsed.progress || {};
      state.currentSubjectId = parsed.currentSubjectId || null;
    }
  } catch (err) {
    console.error("Lỗi đọc localStorage:", err);
  }

  if (Object.keys(state.subjects).length === 0) {
    state.subjects[DEFAULT_SAMPLE_SUBJECT.id] = structuredClone(DEFAULT_SAMPLE_SUBJECT);
    state.progress[DEFAULT_SAMPLE_SUBJECT.id] = createEmptyProgress();
    state.currentSubjectId = DEFAULT_SAMPLE_SUBJECT.id;
    saveLocalData(state);
  } else if (!state.currentSubjectId || !state.subjects[state.currentSubjectId]) {
    state.currentSubjectId = Object.keys(state.subjects)[0];
  }
}

export function saveLocalData(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      subjects: state.subjects,
      progress: state.progress,
      currentSubjectId: state.currentSubjectId
    }));
  } catch (err) {
    console.error("Lỗi lưu localStorage:", err);
    showToast("Bộ nhớ trình duyệt gần đầy, hãy đăng nhập Cloud hoặc xuất sao lưu!", "error");
  }
}

export function saveCurrentPage(pageName) {
  try { localStorage.setItem(PAGE_KEY, pageName); } catch (_) {}
}

export function loadSavedPage() {
  try {
    const p = localStorage.getItem(PAGE_KEY);
    return ["home", "mixer", "import"].includes(p) ? p : "home";
  } catch (_) {
    return "home";
  }
}

export function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  const theme = saved || (prefersDark ? "dark" : "light");
  applyTheme(theme);
}

export function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  try { localStorage.setItem(THEME_KEY, theme); } catch (_) {}
  const btn = document.getElementById("theme-toggle-btn");
  if (btn) btn.textContent = theme === "dark" ? "☀️" : "🌙";
}

export function toggleTheme() {
  const current = document.documentElement.getAttribute("data-theme") || "light";
  applyTheme(current === "dark" ? "light" : "dark");
}
