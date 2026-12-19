import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore,
  doc,
  setDoc,
  getDocs,
  deleteDoc,
  collection
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyBAV_rJhV55fvLinIP6i9vB10VzwatHOJc",
  authDomain: "ontapktct.firebaseapp.com",
  projectId: "ontapktct",
  storageBucket: "ontapktct.firebasestorage.app",
  messagingSenderId: "327653069650",
  appId: "1:327653069650:web:f56dfc50896dfae99ee08b",
  measurementId: "G-2LZ5K0EL42"
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
export const googleProvider = new GoogleAuthProvider();

export {
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  doc,
  setDoc,
  getDocs,
  deleteDoc,
  collection
};

export function sanitizeForFirestore(obj) {
  return JSON.parse(JSON.stringify(obj));
}

// Gom các lần lưu tiến độ liên tiếp (debounce 2.5s) để giảm lượt ghi Firestore
const pendingProgressWrites = new Map();

export function scheduleProgressSync(uid, subjectId, progressData, onStatus) {
  if (!uid || !subjectId) return;

  const existing = pendingProgressWrites.get(subjectId);
  if (existing) clearTimeout(existing.timer);

  onStatus?.("syncing", "Đang chờ đồng bộ...");

  const execute = async () => {
    pendingProgressWrites.delete(subjectId);
    onStatus?.("syncing", "Đang đồng bộ...");
    try {
      await setDoc(
        doc(db, "users", uid, "progress", subjectId),
        sanitizeForFirestore(progressData)
      );
      onStatus?.("synced", "Đã đồng bộ Cloud");
    } catch (err) {
      console.error("Firestore saveProgress error:", err);
      onStatus?.("local", "Lỗi đồng bộ (đã lưu máy)");
    }
  };

  const timer = setTimeout(execute, 2500);
  pendingProgressWrites.set(subjectId, { timer, execute });
}

export async function flushPendingProgressSync() {
  const tasks = [];
  for (const [, entry] of pendingProgressWrites.entries()) {
    clearTimeout(entry.timer);
    tasks.push(entry.execute());
  }
  pendingProgressWrites.clear();
  if (tasks.length > 0) await Promise.allSettled(tasks);
}
