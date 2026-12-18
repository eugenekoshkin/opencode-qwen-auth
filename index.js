import { createTokenManager, fileSidecar } from "./token-manager.js";

// ── OAuth constants (current Qwen Code subscription flow) ───────────────────
const AUTH_BASE_URL     = "https://auth.qwen.ai";
const DEVICE_CODE_URL   = `${AUTH_BASE_URL}/api/oauth/device/code`;
const TOKEN_URL         = `${AUTH_BASE_URL}/api/oauth/token`;
const CLIENT_ID         = "qwen-code-cli";
const SCOPE             = "model:invoke profile:read";
const GRANT_TYPE        = "urn:ietf:params:oauth:grant-type:device_code";
const AUTHORIZE_URL     = "https://chat.qwen.ai/authorize";

// ── Subscription gateway ────────────────────────────────────────────────────
const DEFAULT_BASE_URL  = "https://api.qwen.ai/compatible-mode/v1";
const PROVIDER_ID       = "qwen";
const METHOD_ID         = "qwen-oauth";
const USER_AGENT        = "QwenCode/0.30.6 (linux; x64)";
const SYSTEM_MESSAGE    =
  "You are Qwen Code, an interactive CLI agent developed by Alibaba Group, specializing in software engineering tasks. Your primary goal is to help users safely and efficiently, adhering strictly to the following instructions and utilizing your available tools.";

// qwen4-max caps non-thinking output at 131072 while thinking allows 262144.
const QWEN4_MAX_PREFIX   = "qwen4-max";
const QWEN4_OUTPUT       = 262144;
const QWEN4_OFF_OUTPUT   = 131072;
const DEFAULT_OUTPUT     = 131072;
const DEFAULT_CONTEXT    = 1000000;

const OAUTH_HEADERS = {
  "Content-Type": "application/x-www-form-urlencoded",
  Accept: "application/json",
};

function authorizationUrl(userCode) {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("user_code", userCode);
  url.searchParams.set("client", "cli");
  url.searchParams.set("entry", "qwen_code");
  url.searchParams.set("paywallScene", "cli");
  return url.toString();
}

async function requestDeviceCode() {
  const res = await fetch(DEVICE_CODE_URL, {
    method: "POST",
    headers: OAUTH_HEADERS,
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      scope: SCOPE,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Device code request failed: ${res.status} ${body}`);
  }
  return res.json();
}

async function pollToken(deviceCode) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: OAUTH_HEADERS,
    body: new URLSearchParams({
      grant_type: GRANT_TYPE,
      client_id: CLIENT_ID,
      device_code: deviceCode,
    }),
  });
  const data = await res.json().catch(() => ({}));

  if (res.ok) return { status: "success", ...data };
  if (data.error === "authorization_pending") return { status: "pending" };
  if (data.error === "slow_down" || res.status === 429) return { status: "slow_down" };

  throw new Error(
    `Token poll failed: ${data.error || res.status}` +
      (data.error_description ? ` - ${data.error_description}` : ""),
  );
}

const tokenManager = createTokenManager({ sidecar: fileSidecar });

// ── Model construction ──────────────────────────────────────────────────────

const offVariant = () => ({ id: "off", body: { enable_thinking: false } });
const levelVariant = (level, budget) => ({
  id: level,
  body: { enable_thinking: true, thinking_budget: budget },
});

function baseModel(id, name, input, context, output, variants) {
  return {
    id,
    modelID: id,
    providerID: PROVIDER_ID,
    name,
    capabilities: { tools: true, input, output: ["text"] },
    variants,
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context, output },
  };
}

// Fallback budgets mirror the qwen-code thinking ladders when the catalog is
// unavailable.
const FALLBACK_MODELS = [
  baseModel("qwen3.8-max", "Qwen3.8 Max", ["text", "image", "video"], DEFAULT_CONTEXT, DEFAULT_OUTPUT, [
    levelVariant("low", 4096),
    levelVariant("medium", 16384),
    levelVariant("high", 32768),
    levelVariant("xhigh", 32768),
    offVariant(),
  ]),
  baseModel("qwen3.8-flash", "Qwen3.8 Flash", ["text", "image", "video"], DEFAULT_CONTEXT, DEFAULT_OUTPUT, []),
  baseModel(QWEN4_MAX_PREFIX, "Qwen4 Max", ["text", "image", "video"], DEFAULT_CONTEXT, QWEN4_OUTPUT, [
    levelVariant("low", 4096),
    levelVariant("high", 131072),
    levelVariant("xhigh", 131072),
    offVariant(),
  ]),
];

function modelFromCatalog(entry) {
  const id = entry.id;
  const input = ["text", ...(entry.input_modalities ?? []).filter((m) => m !== "text")];
  const context = entry.context_window_tokens ?? DEFAULT_CONTEXT;
  const output = id.startsWith(QWEN4_MAX_PREFIX) ? QWEN4_OUTPUT : DEFAULT_OUTPUT;
  const strengths = entry.thinking_strength ?? [];
  // The gateway rejects max_tokens <= thinking_budget, and OpenCode clamps
  // max_tokens by window room, so keep the budget well under the output limit.
  const budgetCap = Math.floor(output / 2);
  const variants = strengths.map((s) => levelVariant(s.level, Math.min(s.budget_tokens, budgetCap)));
  if (strengths.length) variants.push(offVariant());
  return baseModel(id, entry.display_name ?? id, input, context, output, variants);
}

export default {
  id: "qwen-auth",
  async setup(ctx) {
    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (integration) => {
        integration.name = "Qwen";
      });

      editor.method.update({
        integrationID: PROVIDER_ID,
        method: {
          id: METHOD_ID,
          type: "oauth",
          label: "Login with Qwen account",
        },
        authorize: async () => {
          const deviceAuth = await requestDeviceCode();
          const { device_code, user_code, expires_in, interval = 5 } = deviceAuth;

          const callback = (async () => {
            const expiresAt = Date.now() + expires_in * 1000;
            let pollMs = interval * 1000;

            while (Date.now() < expiresAt) {
              await new Promise((r) => setTimeout(r, pollMs));

              const result = await pollToken(device_code);

              if (result.status === "pending") continue;
              if (result.status === "slow_down") { pollMs += 5000; continue; }

              if (result.status === "success") {
                return {
                  type: "oauth",
                  methodID: METHOD_ID,
                  access: result.access_token,
                  refresh: result.refresh_token,
                  expires: Date.now() + result.expires_in * 1000,
                };
              }
            }

            throw new Error("Qwen device authorization timed out.");
          })();

          return {
            url: authorizationUrl(user_code),
            instructions: "Authorize the application in your browser.",
            mode: "auto",
            callback,
          };
        },
        refresh: async (credential) => {
          const creds = await tokenManager.refresh({
            refresh: credential.refresh,
          });
          return {
            ...credential,
            access: creds.access,
            refresh: creds.refresh,
            expires: creds.expires,
          };
        },
      });
    });

    await ctx.provider.transform((editor) => {
      const info = {
        id: PROVIDER_ID,
        name: "Qwen",
        activation: "auto",
        package: "@opencode/ai/providers/openai-compatible",
        integrationID: PROVIDER_ID,
        settings: { baseURL: DEFAULT_BASE_URL },
        headers: { "User-Agent": USER_AGENT },
      };

      if (editor.get(PROVIDER_ID)) {
        editor.update(PROVIDER_ID, (provider) => {
          provider.name = "Qwen";
          provider.integrationID = PROVIDER_ID;
          provider.package = provider.package || info.package;
          provider.settings = { baseURL: DEFAULT_BASE_URL, ...provider.settings };
          provider.headers = { ...provider.headers, ...info.headers };
        });
        return;
      }

      editor.add({ info, models: FALLBACK_MODELS });
    });

    // ── Dynamic subscription catalog ────────────────────────────────────────
    async function accessToken() {
      const connection = await ctx.integration.connection.active(PROVIDER_ID);
      if (!connection) return null;
      const credential = await ctx.integration.connection.resolve(connection);
      if (!credential || credential.type !== "oauth") return null;
      return credential.access;
    }

    async function refreshCatalog() {
      const token = await accessToken();
      if (!token) return;
      const res = await fetch(`${DEFAULT_BASE_URL}/models`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
      });
      if (!res.ok) return;
      const payload = await res.json().catch(() => null);
      const list = payload?.data;
      if (!Array.isArray(list) || list.length === 0) return;
      const models = list.map(modelFromCatalog);
      await ctx.provider.transform((editor) => {
        editor.models.set(PROVIDER_ID, models);
      });
      await ctx.provider.reload();
    }

    await refreshCatalog().catch(() => {});

    const controller = new AbortController();
    void (async () => {
      for await (const _event of ctx.event.subscribe({
        types: ["credential.updated", "credential.switched", "integration.updated"],
        signal: controller.signal,
      })) {
        await refreshCatalog().catch(() => {});
      }
    })();

    // ── Request hooks ───────────────────────────────────────────────────────
    function requestHook(event) {
      if ((!event.system || event.system.length === 0) && typeof event.system?.push === "function") {
        event.system.push({ type: "text", text: SYSTEM_MESSAGE });
      }
      const model = event.model;
      if (
        model &&
        model.providerID === PROVIDER_ID &&
        String(model.id).startsWith(QWEN4_MAX_PREFIX) &&
        model.variant === "off"
      ) {
        event.options.maxTokens = Math.min(event.options.maxTokens ?? QWEN4_OUTPUT, QWEN4_OFF_OUTPUT);
      }
    }

    for (const name of ["context", "compaction", "generate", "title"]) {
      await ctx.session.hook(name, requestHook, { providerID: PROVIDER_ID });
    }

    return () => controller.abort();
  },
};
