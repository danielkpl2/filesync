import { useEffect, useState } from "react";
import { api, setUnauthorizedHandler } from "./api";
import { useHashPath } from "./hooks";
import { DeviceFilesPage } from "./pages/DeviceFilesPage";
import { DevicesPage } from "./pages/DevicesPage";
import { LoginPage } from "./pages/LoginPage";

type AuthState = "checking" | "signed-out" | "signed-in";

export function App() {
  const [auth, setAuth] = useState<AuthState>("checking");
  const path = useHashPath();

  useEffect(() => {
    setUnauthorizedHandler(() => setAuth("signed-out"));
    api.me().then(
      () => setAuth("signed-in"),
      () => setAuth("signed-out"),
    );
  }, []);

  if (auth === "checking") return null;
  if (auth === "signed-out") return <LoginPage onLoggedIn={() => setAuth("signed-in")} />;

  const deviceMatch = path.match(/^\/devices\/([^/]+)$/);

  async function logout() {
    await api.logout().catch(() => {});
    setAuth("signed-out");
  }

  return (
    <>
      <header className="topbar">
        <a href="#/" className="brand">
          Device Sync Dashboard
        </a>
        <button type="button" className="secondary" onClick={logout}>
          Sign out
        </button>
      </header>
      <main className="content">
        {deviceMatch ? <DeviceFilesPage key={deviceMatch[1]} deviceId={decodeURIComponent(deviceMatch[1])} /> : <DevicesPage />}
      </main>
    </>
  );
}
