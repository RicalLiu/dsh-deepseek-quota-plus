# 💰 dsh-deepseek-quota-plus

[简体中文](README.zh-CN.md) · **English**

DeepSeek quota widget for the **DeepSeek Harness (DSH) Web GUI**: balance, today's consumption, and per-conversation cost — inside the input toolbar, using only official theme tokens.

Built and verified against **DSH `0.2.2-rc.5`** (Web and Desktop profiles). It does not work on older DSH releases: the host half uses the `sessionPersistence` handle API and the `deepseekAccount` service, and the browser half uses the current slot contract.

| Balance | Today's consumption | Conversation cost | Links |
| --- | --- | --- | --- |
| Total / topped-up / granted, availability | Official platform figure through your account login | Live pricing + full log replay | Top-up / usage / invoice |

## ✨ Features

- **Input-toolbar badge**: a quiet balance button beside the model selector — transparent until hovered, so it sits in the native toolbar instead of beside it.
- **Persistent readout**: one line under the composer, `今日 ¥x.xx · 本会话 ¥x.xxx` (today · this conversation).
- **Full panel**: total / topped-up / granted balance, availability, today's consumption, this conversation's cost, refresh time.
- **Official today's consumption without pasting anything**: while you are signed in to DeepSeek in DSH, the host half reads the stored platform session from the account service and calls the platform usage endpoint with it. A pasted browser `userToken` is only the fallback for a signed-out app.
- **Cost formula on hover**: the conversation-cost row carries the exact arithmetic — `输入(未命中) 144,063 tokens × ¥3.00/M = ¥0.432`, one line per bucket, plus the total.
- **Whole-conversation cost**: every `assistant/message` is repriced from the session log, so the figure covers the conversation before the plugin was installed too.
- **Zero configuration**: balance reads the `DEEPSEEK_API_KEY` the model provider already uses.
- **One-click links**: 💰 top-up → `/top_up`, 📊 usage → `/usage`, 🧾 invoice → `/billing`.
- **Theme and locale aware**: official `--dsw-alias-*` tokens only, light/dark, English and Chinese display metadata.

## 🖼 Screenshot

![DeepSeek quota panel](docs/demo.jpeg)

> The screenshot predates the account-login change: a signed-in app no longer shows the manual token field.

## 📥 Install

Requires DSH `0.2.2` or newer and [pnpm](https://pnpm.io/installation).

**Through the GUI** — clone or download this repository, then **Settings → Plugins → Add plugin**, pick the `dsh-deepseek-quota-plus` directory, and enable it.

**Through the CLI**:

```sh
git clone https://github.com/RicalLiu/dsh-deepseek-quota-plus.git
dsh plugin --profile web add ./dsh-deepseek-quota-plus
```

`dsh plugin` forwards to pnpm, so the package lands in the profile's dependencies; the bundle also has to be listed in that profile's `dsh.profile.bundles` (`~/.dsh/profiles/<profile>/package.json`) so its patch layer composes:

```json
{
  "dsh": { "profile": { "bundles": ["…", "dsh-deepseek-quota-plus"] } }
}
```

Restart the app (`dsh web`), or toggle the plugin once in the Plugins page, which re-composes the profile without a restart. Then refresh the page.

## ⚙️ Configuration

- **API key** — read from `DEEPSEEK_API_KEY` (set on **Settings → Models**, or exported in the launching environment). Nothing to fill in.
- **Today's official consumption** — read through your DSH account sign-in. The plugin asks `deepseekAccount.getPlatformSession()` for the stored platform grant and sends it as `x-dsh-auth-token`; no token, no setup.
- **Fallback token, signed out only** — paste a browser `userToken` into the panel (💰 → "保存 token"), or write `DEEPSEEK_PLATFORM_TOKEN` into `~/.dsh/.credentials.yaml`. Get it from [platform.deepseek.com](https://platform.deepseek.com) → DevTools → Console → `JSON.parse(localStorage.getItem('userToken')).value`.

With no account and no token, today's consumption falls back to a balance-delta estimate, shown with a `≈` prefix and labeled "估算".

## 🔄 Changes here versus the first release

The first release was written against an earlier DSH API. These are the fixes that make it work on `0.2.2`:

| Problem on 0.2.2 | Symptom | Fix |
| --- | --- | --- |
| `import { credentialRef } from "@deepseek-ai/dsh-credentials"` | Host half failed to load — the package is not resolvable from a profile plugin | The brand is an identity cast; credential references are plain strings now, so the runtime import is gone |
| `sessionPersistence.readRaw()` / `readStoredRevision()` had been removed | Conversation cost was always empty | Read through `stat()` for the revision and `open(id, 'read')` for the validated event log |
| `useSessions(s => s.current)` | The panel never knew the conversation, so its cost was always blank | The session-scoped entries publish their `sessionId`; the root-scoped panel subscribes to it |
| `dsh.client.inject: ["slots"]` | Named a package that does not exist | Dropped; `immediately: true` instead |
| No `locale/*.json`, no icon | Plugin row showed the bare package name and default artwork | English and Chinese metadata plus an original icon |
| Routes registered as exact `/api/*` paths | They shadow the app's authenticated `/api` prefix | Same paths, but the write route now requires a JSON body from the same origin |
| Pasting a `userToken` was mandatory | Official consumption needed a manual step | Derived from the account session (`x-dsh-auth-token`); the manual token is a signed-out fallback |
| The cost formula was advertised but never rendered | — | The conversation-cost row now carries the per-bucket arithmetic in its tooltip |

## 🏗 Architecture

| Part | File | What it does |
| --- | --- | --- |
| Host half | `lib/index.js` | Registers `GET /api/deepseek-balance`, `GET /api/deepseek-session-cost`, `POST /api/deepseek-set-platform-token`; resolves the platform session through `ctx.deepseekAccount.getPlatformSession()`; prices every `assistant/message` on `session/event` |
| Pricing | `lib/pricing.js` | Official DeepSeek price-table engine (policy timeline plus peak/off-peak), ported from [dsh-web-billing](https://github.com/bpc-oss/dsh-web-billing) (MIT) |
| Browser half | `lib/client.js` | `dsh.client` bundle registering the toolbar badge, the composer-dock readout, and the overlay panel |
| Composition | `cordis.patch.yml` | The `dsh.bundle` patch layer that inserts the loader row |

### Data sources

1. **Balance** — `GET https://api.deepseek.com/user/balance` with `DEEPSEEK_API_KEY`.
2. **Today's consumption, official** — `platform.deepseek.com/api/v0/usage/cost?month=&year=`, authenticated by the account grant (`x-dsh-auth-token`), or by a pasted `userToken` (`Authorization: Bearer`) when signed out. A private endpoint: it can change without notice.
3. **Today's consumption, estimate** — balance delta `max(0, day-opening − current)`, persisted to `$DSH_HOME/storages/deepseek-quota-day.json`.
4. **Conversation cost** — every `assistant/message` priced with the official table; the conversation is replayed from its stored log.

## 🔒 Security

- The browser only talks to three local routes; the API key and the account grant never reach the page.
- Nothing is sent anywhere except `api.deepseek.com` and `platform.deepseek.com`.
- A pasted token is stored through the DSH credentials service and never echoed back to the UI.
- Those three routes are plain `webServer` routes, so they do not pass through the app's own `/api` authentication. The write route therefore accepts only a same-origin request with a JSON body — which a cross-site form cannot produce — and it keeps the token out of any response.

## ⚠️ Limitations

- The usage endpoint is a private platform API; if it changes shape, today's consumption falls back to the estimate and the panel shows why.
- Balance still comes from the API key, so it needs `DEEPSEEK_API_KEY` even when the account is signed in.
- Costs are computed from the published price table, not from billing records; a price change needs a `lib/pricing.js` update.
- The panel is English/Chinese only, and the screenshots predate the account-login UI.

## 🙏 Credits

- [dsh-deepseek-quota](https://github.com/yingjunnan/dsh-deepseek-quota) (MIT) — the original balance widget this project reworks; network layer, session-cost replay and daily-meter logic derive from it.
- [dsh-web-billing](https://github.com/bpc-oss/dsh-web-billing) (MIT) — official pricing engine.
- [dsh-balance-plugin](https://github.com/Francis-Xavier-code/dsh-balance-plugin) — input-toolbar entry layout inspiration.

Full third-party attribution is documented in [NOTICE](NOTICE); project contributors are listed in [AUTHORS](AUTHORS).

## 📄 License

MIT
