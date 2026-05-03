import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";

import ParentDashboard from "./components/ParentDashboard.jsx";
import ChildChat from "./components/ChildChat.jsx";
import LandingPage from "./components/LandingPage.jsx";
import LanguageSwitcher from "./components/LanguageSwitcher.jsx";

// ─── App ───────────────────────────────────────────────────────────────────
// Wires three concerns together:
//   1. Global state via AuthContext (mocked auth — replace with Clerk /
//      Supabase Auth / Replit Auth before shipping).
//   2. React Router v6 routes with role-aware redirects.
//   3. A simple login page that lets the demo pick a role + ids.
//
// Mock auth flow:
//   - Login form posts {role, displayName, userId, partnerId} into context.
//   - Session is mirrored to localStorage so a refresh keeps you signed in.
//   - Logout clears both.
//
// Routing rules:
//   /             → if logged out, login page; else redirect by role
//   /login        → login page (redirects away if already signed in)
//   /parent       → ParentDashboard, requires role==='parent'
//   /child        → ChildChat,       requires role==='child'
//   any other     → 404 redirect to "/"
// ────────────────────────────────────────────────────────────────────────────

// ─── Auth context ──────────────────────────────────────────────────────────

const STORAGE_KEY = "child-safety-chat:auth";

const AuthContext = createContext(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth() must be used inside <AuthProvider>");
  return ctx;
}

// A session is valid iff:
//   - role is exactly "parent" or "child"
//   - userId is a non-empty string
//   - if role === "child", partnerId is also a non-empty string
// Both readSavedSession() and login() use this so a tampered
// localStorage entry can't slip a malformed session past the gate.
function isValidSession(s) {
  if (!s) return false;
  if (s.role !== "parent" && s.role !== "child") return false;
  if (typeof s.userId !== "string" || s.userId.length === 0) return false;
  if (s.role === "child" && (typeof s.partnerId !== "string" || s.partnerId.length === 0)) {
    return false;
  }
  return true;
}

function readSavedSession() {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (isValidSession(parsed)) return parsed;
  } catch {
    // Fall through and return null.
  }
  return null;
}

export function AuthProvider({ children }) {
  // `user`: { role, userId, displayName, partnerId? } | null
  const [user, setUser] = useState(() => readSavedSession());

  // Keep localStorage in sync.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (user) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(user));
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  }, [user]);

  const login = useCallback((session) => {
    // Normalize string inputs up front so persisted state is canonical
    // and the validator sees the trimmed values, not the raw form input.
    const normalized = session && {
      role: session.role,
      userId: typeof session.userId === "string" ? session.userId.trim() : session.userId,
      displayName: typeof session.displayName === "string" ? session.displayName.trim() : "",
      partnerId:
        typeof session.partnerId === "string" && session.partnerId.trim().length > 0
          ? session.partnerId.trim()
          : null,
    };
    if (!isValidSession(normalized)) {
      throw new Error(
        "login() requires {role:'parent'|'child', userId:non-empty string" +
          ", partnerId:non-empty string when role==='child'}",
      );
    }
    setUser(normalized);
  }, []);

  const logout = useCallback(() => setUser(null), []);

  const value = useMemo(
    () => ({ user, isAuthenticated: Boolean(user), login, logout }),
    [user, login, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// ─── Route guard ───────────────────────────────────────────────────────────

function RequireRole({ role, children }) {
  const { user } = useAuth();
  const location = useLocation();

  if (!user) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  if (user.role !== role) {
    // Wrong role for this route — bounce them to their own home.
    return <Navigate to={user.role === "parent" ? "/parent" : "/child"} replace />;
  }
  return children;
}

// ─── App shell + routes ────────────────────────────────────────────────────

export default function App() {
  return (
    <AuthProvider>
      {/*
        basename strips Vite's BASE_URL trailing slash so React Router's
        path matching works whether the app is mounted at "/" or
        "/some-prefix/". Without this, hardcoded paths like "/login"
        would escape the mount point on non-root deployments.
      */}
      <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, "")}>
        <AppShell>
          <Routes>
            {/*
              Public routes — no auth check. "/" always shows the public
              marketing page, even for signed-in users (per spec: "/ and
              /login are fully public"). Signed-in users who deliberately
              navigate here will see the landing page; their session is
              not disturbed.
            */}
            <Route path="/" element={<LandingPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route
              path="/parent"
              element={
                <RequireRole role="parent">
                  <ParentRoute />
                </RequireRole>
              }
            />
            <Route
              path="/child"
              element={
                <RequireRole role="child">
                  <ChildRoute />
                </RequireRole>
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </AppShell>
      </BrowserRouter>
    </AuthProvider>
  );
}

function AppShell({ children }) {
  return (
    <div className="min-h-screen bg-slate-100 text-slate-900">
      <TopBar />
      <main className="min-h-[calc(100vh-3.5rem)]">{children}</main>
    </div>
  );
}

function TopBar() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const handleLogout = () => {
    logout();
    navigate("/login", { replace: true });
  };
  return (
    <header className="flex h-14 items-center justify-between border-b border-slate-200 bg-white px-4 shadow-sm">
      <div className="flex items-center gap-2">
        <span className="text-base font-semibold text-slate-900">Family Chat</span>
        {user && (
          <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-medium uppercase tracking-wide text-indigo-700">
            {user.role}
          </span>
        )}
      </div>
      <div className="flex items-center gap-3 text-sm text-slate-600">
        <LanguageSwitcher />
        {user && (
          <>
            <span className="hidden sm:inline">
              Signed in as <strong className="text-slate-900">{user.displayName || user.userId}</strong>
            </span>
            <button
              type="button"
              onClick={handleLogout}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-indigo-200"
            >
              Sign out
            </button>
          </>
        )}
      </div>
    </header>
  );
}

// ─── Login page ────────────────────────────────────────────────────────────

function LoginPage() {
  // Per spec: /login is fully public. Even an already-authenticated user
  // can land here (e.g. to switch roles or re-sign-in for the demo) and
  // will see the form. Successful submit replaces the existing session.
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [role, setRole] = useState("parent");
  const [displayName, setDisplayName] = useState("");
  const [userId, setUserId] = useState("");
  const [partnerId, setPartnerId] = useState("");
  const [error, setError] = useState(null);

  const handleSubmit = (e) => {
    e.preventDefault();
    const id = userId.trim();
    if (!id) {
      setError("Please enter a user id.");
      return;
    }
    if (role === "child" && !partnerId.trim()) {
      setError("Children need a chat partner id to start chatting.");
      return;
    }
    try {
      login({
        role,
        userId: id,
        displayName: displayName.trim(),
        partnerId: role === "child" ? partnerId.trim() : null,
      });
      const from = location.state?.from;
      const dest = from && from !== "/login" ? from : (role === "parent" ? "/parent" : "/child");
      navigate(dest, { replace: true });
    } catch (err) {
      setError(err.message || "Couldn't sign in.");
    }
  };

  return (
    <div className="flex min-h-[calc(100vh-3.5rem)] items-center justify-center p-6">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
      >
        <h1 className="text-xl font-bold text-slate-900">Sign in</h1>
        <p className="mt-1 text-sm text-slate-500">
          This is a mock login for the demo. Pick a role and any ids you'd like to test with.
        </p>

        <fieldset className="mt-5">
          <legend className="text-sm font-medium text-slate-700">I'm signing in as</legend>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <RoleOption
              label="Parent"
              description="Review alerts and connection requests"
              value="parent"
              current={role}
              onChange={setRole}
            />
            <RoleOption
              label="Child"
              description="Chat with a friend"
              value="child"
              current={role}
              onChange={setRole}
            />
          </div>
        </fieldset>

        <div className="mt-5 space-y-3">
          <Field label="Display name (optional)" id="displayName">
            <input
              id="displayName"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Alice"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-200"
            />
          </Field>
          <Field label="Your user id" id="userId">
            <input
              id="userId"
              type="text"
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
              placeholder={role === "parent" ? "parent-1" : "child-a"}
              autoComplete="off"
              required
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-200"
            />
          </Field>
          {role === "child" && (
            <Field label="Chat partner id" id="partnerId">
              <input
                id="partnerId"
                type="text"
                value={partnerId}
                onChange={(e) => setPartnerId(e.target.value)}
                placeholder="child-b"
                autoComplete="off"
                required
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-200"
              />
            </Field>
          )}
        </div>

        {error && (
          <p role="alert" className="mt-3 text-sm text-rose-700">{error}</p>
        )}

        <button
          type="submit"
          className="mt-6 w-full rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-300"
        >
          Continue
        </button>
      </form>
    </div>
  );
}

function RoleOption({ label, description, value, current, onChange }) {
  const checked = value === current;
  return (
    <label
      className={
        "cursor-pointer rounded-xl border p-3 text-start transition " +
        (checked
          ? "border-indigo-500 bg-indigo-50 ring-2 ring-indigo-200"
          : "border-slate-300 bg-white hover:border-slate-400")
      }
    >
      <input
        type="radio"
        name="role"
        value={value}
        checked={checked}
        onChange={() => onChange(value)}
        className="sr-only"
      />
      <span className="block text-sm font-semibold text-slate-900">{label}</span>
      <span className="mt-0.5 block text-xs text-slate-500">{description}</span>
    </label>
  );
}

function Field({ label, id, children }) {
  return (
    <label htmlFor={id} className="block">
      <span className="mb-1 block text-xs font-medium text-slate-700">{label}</span>
      {children}
    </label>
  );
}

// ─── Role-bound route wrappers ─────────────────────────────────────────────
// Each wrapper pulls the relevant ids out of the auth context and hands
// them to the page component as props. Centralizing this here keeps the
// page components context-agnostic and easier to test in isolation.

function ParentRoute() {
  const { user } = useAuth();
  return <ParentDashboard parentId={user.userId} />;
}

function ChildRoute() {
  const { user } = useAuth();
  // Defense-in-depth: even though isValidSession() rejects partner-less
  // child sessions, if some future code path lands here without one we
  // bounce back to /login rather than render ChildChat with a null
  // receiverId (which would throw on send).
  if (!user.partnerId) {
    return <Navigate to="/login" replace />;
  }
  return <ChildChat senderId={user.userId} receiverId={user.partnerId} />;
}
