import { useCallback, useEffect, useState, type FormEvent } from "react";
import { BabyCareScreen } from "../features/baby-care/BabyCareScreen";
import { ViewerPhotosScreen } from "../features/baby-care/ViewerPhotosScreen";
import { BabyCareService } from "../domain/baby-care/service";
import { IndexedDbBabyCareRepository, MemoryBabyCareRepository } from "../domain/baby-care/storage";
import { RemoteBabyCareRepository } from "../domain/baby-care/remoteStorage";
import type { BabyCareRepository } from "../domain/baby-care/types";
import { createBrowserAlarmHooks } from "./babyCareAlarms";
import { deleteAccount, fetchAuthStatus, login, logout, register, type AuthResult, type AuthRole, type AuthStatus } from "./auth";

function createLocalRepository(): BabyCareRepository {
  try { return new IndexedDbBabyCareRepository(); }
  catch { return new MemoryBabyCareRepository(); }
}

function LoginScreen({ status, onAuthenticated }: { status: AuthStatus; onAuthenticated: (result: AuthResult) => void }) {
  const [mode, setMode] = useState<"login" | "register">(status.needsSetup ? "register" : "login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "register") {
        onAuthenticated(await register(username, password));
      } else {
        onAuthenticated(await login(username, password));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "操作失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="app-shell">
      <section className="surface-card login-card">
        <p className="eyebrow">家庭护理 · 账号保护</p>
        <h1>宝宝日历</h1>
        <p className="muted-copy">
          {mode === "register"
            ? status.hasLegacyData
              ? "创建第一个账号后，现有的宝宝数据会自动归到这个账号下。"
              : "创建一个账号，数据会保存在你的账号下，可绑定多个宝宝。"
            : "登录后查看和记录宝宝的护理数据。"}
        </p>
        <form className="baby-form" onSubmit={submit}>
          <label className="form-field">
            <span>用户名</span>
            <input required autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="3–32 位" />
          </label>
          <label className="form-field">
            <span>密码</span>
            <input required type="password" autoComplete={mode === "register" ? "new-password" : "current-password"} value={password} onChange={(event) => setPassword(event.target.value)} placeholder="至少 8 位" />
          </label>
          {error && <p className="feedback error" role="alert">{error}</p>}
          <button className="button button-primary" type="submit" disabled={busy}>
            {busy ? "处理中…" : mode === "register" ? "注册并进入" : "登录"}
          </button>
        </form>
        <button className="button button-ghost login-switch" type="button" onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(null); }}>
          {mode === "login" ? "还没有账号？注册" : "已有账号？登录"}
        </button>
      </section>
    </main>
  );
}

export function App() {
  const [service, setService] = useState<BabyCareService | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offlineFallback, setOfflineFallback] = useState(false);
  const [syncLabel, setSyncLabel] = useState("家庭共享");
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [username, setUsername] = useState<string | null>(null);
  const [role, setRole] = useState<AuthRole>("owner");
  const [hasViewerPassword, setHasViewerPassword] = useState(false);

  const startService = useCallback(async () => {
    let repository: BabyCareRepository;
    let usingOfflineFallback = false;
    try {
      const remote = new RemoteBabyCareRepository();
      await remote.load();
      repository = remote;
    } catch (reason) {
      if (import.meta.env.PROD) throw reason;
      repository = createLocalRepository();
      usingOfflineFallback = true;
    }
    const next = new BabyCareService(repository, { alarmHooks: createBrowserAlarmHooks() });
    await next.ready();
    setOfflineFallback(usingOfflineFallback);
    setService(next);
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const status = await fetchAuthStatus();
        if (!active) return;
        setAuthStatus(status);
        if (status.authenticated) {
          setUsername(status.username);
          setRole(status.role ?? "owner");
          setHasViewerPassword(status.hasViewerPassword);
          // Viewers only get baby profile + photos; the record service
          // (and its /api/baby-care load) is owner-only.
          if (status.role !== "viewer") await startService();
        }
      } catch (reason) {
        if (!active) return;
        if (import.meta.env.PROD) {
          setError(reason instanceof Error ? reason.message : "无法连接数据服务");
        } else {
          // Local development without the data server: work offline.
          setUsername("本地开发");
          await startService().catch(() => undefined);
        }
      }
    })();
    return () => { active = false; };
  }, [startService]);

  const handleAuthenticated = useCallback(async (result: AuthResult) => {
    setUsername(result.username);
    setRole(result.role);
    setHasViewerPassword(result.hasViewerPassword);
    setError(null);
    if (result.role === "viewer") return;
    try {
      await startService();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法加载护理日历");
    }
  }, [startService]);

  const handleDeleteAccount = useCallback(async (password: string) => {
    await deleteAccount(password);
    setService(null);
    setUsername(null);
    setRole("owner");
    setHasViewerPassword(false);
    setAuthStatus(await fetchAuthStatus().catch(() => ({ authenticated: false, username: null, role: null, hasViewerPassword: false, needsSetup: false, hasLegacyData: false })));
  }, []);

  const handleLogout = useCallback(async () => {
    try { await logout(); } catch { /* session may already be gone */ }
    setService(null);
    setUsername(null);
    setRole("owner");
    setHasViewerPassword(false);
    setAuthStatus(await fetchAuthStatus().catch(() => ({ authenticated: false, username: null, role: null, hasViewerPassword: false, needsSetup: false, hasLegacyData: false })));
  }, []);

  // Keep shared data fresh across devices: poll while visible and
  // refresh immediately when the app comes back to the foreground.
  useEffect(() => {
    if (!service || offlineFallback) return;
    let stopped = false;
    let inFlight = false;
    const sync = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      try {
        await service.refresh();
        if (!stopped) {
          const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
          setSyncLabel(`已同步 ${time}`);
        }
      } catch (reason) {
        if (!stopped) {
          if (reason instanceof Error && reason.message.includes("401")) {
            setService(null);
            setUsername(null);
            setRole("owner");
            setHasViewerPassword(false);
            setAuthStatus({ authenticated: false, username: null, role: null, hasViewerPassword: false, needsSetup: false, hasLegacyData: false });
          } else {
            setSyncLabel("同步重试中");
          }
        }
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void sync(), 15_000);
    const onVisible = () => { if (document.visibilityState === "visible") void sync(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    void sync();
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [service, offlineFallback]);

  if (error) return <main className="app-shell"><section className="surface-card"><h1>宝宝护理日历</h1><p role="alert">{error}</p><button type="button" onClick={() => window.location.reload()}>重试</button></section></main>;
  if (!service && authStatus && !authStatus.authenticated && !username) {
    return <LoginScreen status={authStatus} onAuthenticated={(result) => void handleAuthenticated(result)} />;
  }
  if (role === "viewer" && username) {
    return <ViewerPhotosScreen username={username} onLogout={() => void handleLogout()} />;
  }
  if (!service) return <main className="app-shell"><section className="surface-card"><p>正在加载护理日历…</p></section></main>;
  return <>
    {offlineFallback && <div className="app-sync-status" role="status">共享数据服务暂不可用，当前使用本设备的离线数据。</div>}
    <BabyCareScreen service={service} syncLabel={offlineFallback ? "本机离线" : syncLabel} username={username} readOnly={!offlineFallback && role === "viewer"} hasViewerPassword={hasViewerPassword} onLogout={offlineFallback ? undefined : () => void handleLogout()} onDeleteAccount={offlineFallback ? undefined : handleDeleteAccount} />
  </>;
}
