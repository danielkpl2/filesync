import { ApiClient, ApiError, AuthLostError, NetworkError, type CredentialStore, type DeviceCredentials } from "../api";

class MemoryStore implements CredentialStore {
  value: DeviceCredentials | null = null;
  load = async () => this.value;
  save = async (c: DeviceCredentials) => void (this.value = c);
  clear = async () => void (this.value = null);
}

type Handler = (body: any, headers: Record<string, string>) => { status: number; body?: unknown };

function setup(routes: Record<string, Handler>, now = () => Date.parse("2026-11-28T12:00:00Z")) {
  const calls: { key: string; auth?: string; body: any }[] = [];
  const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
    const key = `${init.method} ${url.replace("http://api", "")}`;
    const headers = init.headers as Record<string, string>;
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ key, auth: headers.Authorization, body });
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ title: "Not found" }), { status: 404 });
    const res = handler(body, headers);
    return new Response(res.body === undefined ? null : JSON.stringify(res.body), { status: res.status });
  }) as unknown as typeof fetch;
  const store = new MemoryStore();
  const onAuthLost = jest.fn();
  const api = new ApiClient({ baseUrl: () => "http://api/", credentials: store, fetchFn, now, onAuthLost });
  return { api, store, calls, onAuthLost };
}

const token = (name: string, expires = "2026-11-28T12:15:00Z") => ({ accessToken: name, accessTokenExpiresAt: expires });
const loginInput = { password: "pw", deviceId: "dev-1", deviceName: "Pixel", platform: "android" as const, appVersion: "1.0" };

describe("ApiClient", () => {
  it("stores the device token on login and uses the access token for requests", async () => {
    const { api, store, calls } = setup({
      "POST /api/auth/device-login": () => ({ status: 200, body: { deviceId: "dev-1", deviceToken: "dt", ...token("at-1") } }),
      "POST /api/devices/dev-1/heartbeat": () => ({ status: 200, body: { serverTime: "x" } }),
    });
    await api.deviceLogin(loginInput);
    await api.heartbeat("dev-1", { syncMode: "auto", connectivityPolicy: "wifi-only", appVersion: "1.0" });

    expect(store.value).toEqual({ deviceId: "dev-1", deviceToken: "dt" });
    expect(calls[0].auth).toBeUndefined();
    expect(calls[1].auth).toBe("Bearer at-1");
  });

  it("maps a wrong password to ApiError 401 without storing credentials", async () => {
    const { api, store } = setup({ "POST /api/auth/device-login": () => ({ status: 401, body: { title: "Invalid password" } }) });
    await expect(api.deviceLogin(loginInput)).rejects.toEqual(new ApiError(401, "Invalid password"));
    expect(store.value).toBeNull();
  });

  it("refreshes with the stored device token when there is no access token (e.g. after restart)", async () => {
    const { api, store, calls } = setup({
      "POST /api/auth/refresh": (body) => ({ status: body.deviceToken === "dt" ? 200 : 401, body: token("at-2") }),
      "POST /api/devices/dev-1/heartbeat": () => ({ status: 200, body: {} }),
    });
    store.value = { deviceId: "dev-1", deviceToken: "dt" };
    await api.heartbeat("dev-1", { syncMode: "auto", connectivityPolicy: "wifi-only", appVersion: "1" });
    expect(calls.map((c) => c.key)).toEqual(["POST /api/auth/refresh", "POST /api/devices/dev-1/heartbeat"]);
    expect(calls[1].auth).toBe("Bearer at-2");
  });

  it("refreshes proactively when the access token is about to expire", async () => {
    let now = Date.parse("2026-11-28T12:00:00Z");
    let issued = 0;
    const { api, store, calls } = setup(
      {
        "POST /api/auth/refresh": () => ({ status: 200, body: token(`at-${++issued}`) }),
        "GET /x": () => ({ status: 200, body: {} }),
      },
      () => now,
    );
    store.value = { deviceId: "dev-1", deviceToken: "dt" };
    await api.request("GET", "/x");
    now = Date.parse("2026-11-28T12:14:45Z"); // within the 30 s margin of the 12:15 expiry
    await api.request("GET", "/x");
    expect(calls.filter((c) => c.key === "POST /api/auth/refresh")).toHaveLength(2);
    expect(calls.at(-1)!.auth).toBe("Bearer at-2");
  });

  it("retries once with a fresh token after a 401", async () => {
    let issued = 0;
    const { api, store } = setup({
      "POST /api/auth/refresh": () => ({ status: 200, body: token(`at-${++issued}`) }),
      "GET /x": (_b, h) => ({ status: h.Authorization === "Bearer at-2" ? 200 : 401, body: { ok: true } }),
    });
    store.value = { deviceId: "dev-1", deviceToken: "dt" };
    await expect(api.request("GET", "/x")).resolves.toEqual({ ok: true });
  });

  it("shares one refresh between concurrent requests", async () => {
    const { api, store, calls } = setup({
      "POST /api/auth/refresh": () => ({ status: 200, body: token("at-1") }),
      "GET /x": () => ({ status: 200, body: {} }),
    });
    store.value = { deviceId: "dev-1", deviceToken: "dt" };
    await Promise.all([api.request("GET", "/x"), api.request("GET", "/x"), api.request("GET", "/x")]);
    expect(calls.filter((c) => c.key === "POST /api/auth/refresh")).toHaveLength(1);
  });

  it("signs out when the device token is revoked", async () => {
    const { api, store, onAuthLost } = setup({ "POST /api/auth/refresh": () => ({ status: 401, body: { title: "revoked" } }) });
    store.value = { deviceId: "dev-1", deviceToken: "dt" };
    await expect(api.request("GET", "/x")).rejects.toBeInstanceOf(AuthLostError);
    expect(store.value).toBeNull();
    expect(onAuthLost).toHaveBeenCalledTimes(1);
  });

  it("keeps credentials when the server is unreachable", async () => {
    const store = new MemoryStore();
    store.value = { deviceId: "dev-1", deviceToken: "dt" };
    const api = new ApiClient({
      baseUrl: () => "http://api",
      credentials: store,
      fetchFn: (async () => {
        throw new TypeError("Network request failed");
      }) as unknown as typeof fetch,
    });
    await expect(api.request("GET", "/x")).rejects.toBeInstanceOf(NetworkError);
    expect(store.value).not.toBeNull();
  });

  it("device logout clears credentials even if the server call fails", async () => {
    const { api, store } = setup({ "POST /api/auth/refresh": () => ({ status: 500 }) });
    store.value = { deviceId: "dev-1", deviceToken: "dt" };
    await api.deviceLogout();
    expect(store.value).toBeNull();
  });
});
