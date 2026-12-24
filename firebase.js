import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  initializeFirestore,
  doc,
  updateDoc,
  onSnapshot,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig } from "./config.js";

const firebaseApp = initializeApp(firebaseConfig);

export const auth = getAuth(firebaseApp);
// Firestore's default WebChannel transport can hang indefinitely (never
// resolving, never rejecting) inside Electron's file:// renderer — reads
// (one-shot GETs) often succeed while writes/streams wedge forever. FORCING
// long-polling (rather than auto-detecting it, which can itself stall in
// Electron) is the established fix. useFetchStreams:false avoids a separate
// fetch-based streaming path that is also unreliable in Electron.
export const db = initializeFirestore(firebaseApp, {
  experimentalForceLongPolling: true,
  useFetchStreams: false,
});

// Choose how long the Firebase session survives. Local persistence (IndexedDB)
// keeps the user signed in across app restarts ("Remember me"); session
// persistence clears the login when the app closes.
export async function setAuthPersistence(remember) {
  try {
    await setPersistence(
      auth,
      remember ? browserLocalPersistence : browserSessionPersistence,
    );
  } catch (error) {
    console.error("Failed to set auth persistence:", error);
  }
}

export async function loginUser(email, password, remember = true) {
  await setAuthPersistence(remember);
  return signInWithEmailAndPassword(auth, email, password);
}

export function logoutUser() {
  return signOut(auth);
}

export function onAuthChange(callback) {
  return onAuthStateChanged(auth, callback);
}

// Trackers up to 1.0.12 wrote sessions here themselves. Only for the day
// someone updates: ends the session such a tracker left open, as it would have.
// A session that's gone, or that this person may not change, needs no ending.
export async function endOldSession(sessionId, data) {
  try {
    await updateDoc(doc(db, "sessions", sessionId), { ...data, status: "ended" });
  } catch (error) {
    if (!["not-found", "permission-denied"].includes(error?.code)) throw error;
    console.error("The old session couldn't be ended:", error);
  }
}

// ─── Tracker settings (set by admins in the portal) ─────────────────────────

export const TRACKER_SETTINGS_DEFAULTS = Object.freeze({
  manualTimeAllowed: false,
  manualPastWeeks: false,
  screenshotIntervalMin: 10,
  idleThresholdMin: 15,
});
const SCREENSHOT_INTERVAL_OPTIONS = [5, 10, 15, 20, 25, 30];
const IDLE_THRESHOLD_OPTIONS = [5, 10, 15, 20, 30];

export function normalizeTrackerSettings(raw) {
  const shot = Number(raw?.screenshotIntervalMin);
  const idle = Number(raw?.idleThresholdMin);
  return {
    manualTimeAllowed: raw?.manualTimeAllowed === true,
    manualPastWeeks: raw?.manualPastWeeks === true,
    screenshotIntervalMin: SCREENSHOT_INTERVAL_OPTIONS.includes(shot)
      ? shot
      : TRACKER_SETTINGS_DEFAULTS.screenshotIntervalMin,
    idleThresholdMin: IDLE_THRESHOLD_OPTIONS.includes(idle)
      ? idle
      : TRACKER_SETTINGS_DEFAULTS.idleThresholdMin,
  };
}

// Calls onChange with this user's settings now and whenever an admin changes
// them (1 read at start, 1 per change). Without internet Firestore says "no
// such settings", which only means it can't look: the last ones known stay.
// Returns a function that stops listening.
export function watchTrackerSettings(userId, onChange) {
  return onSnapshot(
    doc(db, "trackerSettings", userId),
    (snap) => {
      if (!snap.exists() && snap.metadata.fromCache) return;
      onChange(normalizeTrackerSettings(snap.exists() ? snap.data() : null));
    },
    (error) => console.error("Failed to load tracker settings:", error),
  );
}
