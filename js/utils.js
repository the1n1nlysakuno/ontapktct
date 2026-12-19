export function uid(prefix = "id") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function showToast(message, type = "info") {
  const wrap = document.getElementById("toast-wrap");
  if (!wrap) return;
  const el = document.createElement("div");
  el.className = `toast ${type === "success" ? "success" : type === "error" ? "error" : ""}`;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s";
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

export function parseChapterMeta(raw) {
  const cleaned = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!cleaned) return { key: "__unassigned__", num: null, label: "Chưa phân chương" };

  const match = cleaned.match(/^(?:ch[ươu]ng|ch\.?|ph[ầa]n|b[àa]i)?\s*0*(\d+)\s*(?:[:.\-–—]\s*(.*))?$/i);
  if (match) {
    const num = parseInt(match[1], 10);
    const sub = (match[2] || "").trim();
    const label = sub ? `Chương ${num}: ${sub}` : `Chương ${num}`;
    return { key: `num_${num}`, num, label };
  }
  return { key: `txt_${cleaned.toLowerCase()}`, num: null, label: cleaned };
}

export function buildChapterLabelMap(questionsList) {
  const map = new Map();
  for (const q of questionsList) {
    const meta = parseChapterMeta(q.chapter);
    const prev = map.get(meta.key);
    if (!prev || meta.label.length > prev.label.length) {
      map.set(meta.key, meta);
    }
  }
  return map;
}

export function groupQuestionsByChapter(questions) {
  const labelMap = buildChapterLabelMap(questions);
  const groups = new Map();

  for (const q of questions) {
    const meta = parseChapterMeta(q.chapter);
    const canonical = labelMap.get(meta.key) || meta;
    if (!groups.has(canonical.key)) {
      groups.set(canonical.key, {
        key: canonical.key,
        num: canonical.num,
        name: canonical.label,
        questions: []
      });
    }
    groups.get(canonical.key).questions.push(q);
  }

  return Array.from(groups.values()).sort((a, b) => {
    if (a.key === "__unassigned__") return 1;
    if (b.key === "__unassigned__") return -1;
    if (a.num !== null && b.num !== null) return a.num - b.num;
    if (a.num !== null) return -1;
    if (b.num !== null) return 1;
    return a.name.localeCompare(b.name, "vi");
  });
}

export function cleanOptionPrefix(opt) {
  return String(opt ?? "").trim().replace(/^(?:[a-dA-D]|[1-4])\s*[\.\)\:\-]\s+/, "").trim();
}

export function normalizeQuestionKey(text) {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function parseAnswerIndex(ans, optLen) {
  if (typeof ans === "number" && Number.isInteger(ans) && ans >= 0 && ans < optLen) return ans;
  const str = String(ans ?? "").trim().toUpperCase();
  if (/^[0-9]+$/.test(str)) {
    const n = parseInt(str, 10);
    if (n >= 0 && n < optLen) return n;
  }
  const letterMatch = str.match(/^([A-D])/);
  if (letterMatch) {
    const idx = letterMatch[1].charCodeAt(0) - 65;
    if (idx >= 0 && idx < optLen) return idx;
  }
  return -1;
}

export function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function extractJsonArraysFromText(rawText) {
  let text = String(rawText || "").trim().replace(/```(?:json)?\s*/gi, "").replace(/```/g, "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
    if (parsed && Array.isArray(parsed.data)) return parsed.data;
    return [parsed];
  } catch (firstErr) {
    try {
      const merged = "[" + text.replace(/\]\s*\[/g, ",").replace(/^\s*\[/, "").replace(/\]\s*$/, "") + "]";
      const parsed = JSON.parse(merged);
      if (Array.isArray(parsed)) return parsed;
    } catch (_) {
      throw firstErr;
    }
  }
  return [];
}
