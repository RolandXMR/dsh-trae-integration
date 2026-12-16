# TRAE subscription integration for DSH

A DSH provider for a **CLI-enabled TRAE CN enterprise account**, using official TRAE CLI 2.0 and Agent Client Protocol (ACP). Sign in with TRAE in your browser, then select account-assigned models in DSH's normal model selector.

**v1.0.1.** Offline tests, native DSH account-control transport, official CLI initialization, real CN enterprise authorization/account-catalog lookup, native MAX context, reasoning-effort selection, live TRAE↔DSH tool round-trips with Seed-Code-UltraFast and GPT-6.1-Sol, and a live manual DSH compaction of a 1.1M-character history on DeepSeek-V4.1-Flash MAX have been checked in the development environment. Rendered running-GUI behavior and billing remain unverified. This is an **ACP agent bridge**, not an OpenAI-compatible endpoint or raw native model adapter. It does not claim that a personal Desktop subscription grants CLI access.

## What is implemented

- DSH `llm.registerAdapter`, `listModels`, `resolveModel`, and configurable-provider registration for `trae-cn-enterprise`.
- Native, localized **Settings → TRAE** and model-provider account cards with browser sign-in, cancellation, safe login-link fallback and model refresh. A plugin-owned Typert Remote service uses DSH's native gateway (not the broken custom-channel RPC registration in `0.2.2-rc.5`). User-only account controls accept only the authenticated browser Peer; no sign-in tool is exposed to the model.
- DSH authorization flow `trae-integration/trae-cn-enterprise`, with one browser account-login method. The official `traecli login` command owns browser launch, callback, token storage, and refresh.
- A dedicated, private CLI home. DSH stores only a grant descriptor, not TRAE's token. No Desktop cookie, Keychain credential, authentication database, or token import. No API-key, PAT, personal-feature-flag, international-site, or other-provider fallback.
- Account-discovered ACP model IDs; no hardcoded Desktop catalog. Model changes use the actual advertised ACP model configuration ID and require confirmation.
- Text and reasoning stream translation into DSH blocks. The CLI-reported context window is exposed through `resolveModel` for standard and MAX routes so DSH can size history. No fabricated token usage or guessed context limits.
- Authenticated loopback HTTP MCP tool bridge: TRAE requests tools, DSH receives native tool-call chunks, DSH executes and approves its tools, and the **actual logged results** resume the held TRAE prompt. No tool is executed by the MCP bridge itself.
- Bounded frames, queues and active sessions; explicit cancellation, process-group cleanup on macOS/Linux, parked-run expiry, no automatic generation retry.
- Long DSH tools resume the same native prompt. The default `parkedTimeoutMs` is 660,000 ms, covering DSH's default maximum `job_output` wait of 600,000 ms plus time for delivery. The CLI's per-server MCP deadline is set 30 seconds beyond the parked timeout. Each active generation step is bounded separately by `streamTimeoutMs`. If the native run closes while the tool is pending, the next continuation reports the cause.
- Replay validation across model, history, assistant content and exact tool results. Logged runtime/user context and changed system/tool schemas are synchronized to the held native turn using explicitly tagged DSH updates alongside the real tool result, with a dynamic MCP tool catalog. Missing native tool runs after restart/expiry fail closed instead of silently replaying a paid prompt. A new explicit user task can start a fresh transcript-based run.
- Historical tool-result pruning is accepted only when the message ID, source, call ID, outcome and position stay unchanged and its new content exactly matches the current session preset's installed DSH pruner. The bridge reports the retained views as tagged continuation context, never re-executes those tools, and still rejects arbitrary history edits. This path is checked against the failing Research session's logged replacements and the installed pruner with default/custom budgets and Unicode text.
- Account-switch protection: a re-login invalidates the old grant before CLI authentication can replace its account; failed/cancelled login does not restore the old authorization.

## Requirements

1. DSH `0.2.2-rc.5` or the declared `0.3` package range. Current `0.2.2-rc.5` runtime import/registration and offline tests are the validation target; the `0.3` range must also be smoke-tested in that runtime before deployment. No DSH upgrade is needed or performed.
2. Official TRAE CLI 2.0. `0.221.0` from the public stable distribution is the inspected version. **CLI entitlement and usable model assignments on the enterprise account are required.** Desktop enterprise login alone does not establish them.
3. Node.js 22+ for development; DSH Desktop supplies its Host runtime.

Official CLI installation instructions: [TRAE CLI 2.0 quick start](https://docs.trae.cn/cli_get-started-with-trae-cli-2.md). Review the official installer before running it; this plugin does not execute installers or upgrade the CLI automatically.

## Install and sign in

1. Install official `traecli` or obtain its approved executable. The plugin looks on PATH and in `~/.local/bin`; use an absolute `cliPath` if DSH cannot see your shell PATH.
2. In DSH **Plugins → Add plugin**, select this checkout's directory. Do not edit the active profile's package or patch manually.
3. The provider settings namespace is `trae-integration`. Optional settings:
   ```yaml
   cliPath: /absolute/path/to/traecli
   cliHome: /absolute/path/to/a/dedicated-private-directory
   loginBaseURL: https://your-enterprise-console.example.com
   ```
   `loginBaseURL` is optional and must be the organization's correct HTTPS console. It is not an inference API URL. Leave it empty for official CN enterprise defaults. `cliHome` must be private (0700), not symlinked, and must not be your existing Desktop/CLI home.
4. Open **Settings → TRAE** and choose **Sign in** (Chinese: **登录**). The same account card is contributed inside the TRAE provider card on the Models page. These controls call the registered DSH authorization flow; no separate login protocol is implemented. Complete the official account flow yourself. No passwords or tokens are pasted into this plugin.
5. Login is confirmed only after the CLI exits successfully and ACP returns a non-empty account model roster (no generation is sent during this check).
6. Select **TRAE** and an assigned model in the normal DSH selector. Each model has an **ACP agent bridge** badge. Missing CLI/login/entitlement is an actionable error, not a fake selectable model.

For a human-requested recovery login from the checkout, run `npm run login` in the DSH environment. This opens the official CLI browser flow and commits the grant through native DSH authorization/credentials services, using the same account-switch protection as the UI. It prints only sanitized notices and a login link if the CLI emits one. A successful already-recognized account may complete without emitting a URL. This is a manual command, not an account-authorizing agent tool. For non-default settings, pass the matching `DSH_TRAE_CLI_PATH`, `DSH_TRAE_CLI_HOME`, and optional `DSH_TRAE_LOGIN_BASE_URL` environment variables; the resulting grant must match the plugin's configuration.

The grant is pinned to the CLI executable's resolved real path as well as the configured home and enterprise console. Replacing the resolved executable location requires signing in again; discovery and inference fail closed rather than using an unapproved executable.

Deleting the DSH grant locally disables this provider but does not remotely revoke TRAE's session. The CLI's isolated credentials remain until you explicitly sign out/clean its dedicated home. The plugin never signs out your Desktop app.

## Model details in Settings

The theme-aware TRAE panel uses the host's own settings-card fill and stroke tokens, so it matches the other Settings pages, and lists every account-assigned model rather than only a count. The header shows a green **Signed in** box, or a red **Not signed in** box when signed out. Each row shows the CLI-reported context window and the exact load number, coloured by level: below 80% green, 80%–100% yellow, above 100% red (colour is also announced to assistive technology as Low/Medium/High; missing load stays unknown). Expand a row for exact context, optional native MAX context, CLI reasoning-effort options and default, and output-limit information. **Switch account** and **Refresh** are separate text buttons; Refresh fetches a new catalog. **MAX models.** Every model that the CLI reports as MAX-capable gets an extra picker entry named `<model> Max` (id `<model>@max`, for example `GPT-6.1-Sol Max`). Selecting it launches the official CLI on its native `model_backend_variant="max"` backend for that request, which enlarges the real context window (verified: Seed-Code-UltraFast reports 256K standard and 1M MAX). The entry's context column shows the MAX window, and its Effort levels are read from a MAX session. MAX uses more quota and is usually slower, per the [official guide](https://docs.trae.cn/cli_max-mode.md). A MAX entry is only offered when a MAX CLI session actually starts; models without MAX support never get one. A parked tool run keeps its variant.

**Reasoning effort.** For every model whose CLI reports a selectable level, the DSH model picker shows an **Effort** menu with exactly those levels (for example low / medium / high, plus `max` or `xhigh` where the CLI offers them). The choice is applied to the native TRAE session through ACP `session/set_config_option` before the prompt and must be confirmed by the CLI; it is never clamped or renamed. Models with no level reported (or not inspected) show no Effort menu, and the CLI's own default applies when none is chosen. A pending tool-call run keeps its effort; changing it mid-run is refused. Discovery and optional reasoning inspection select models only on a disposable ACP session; they never send generation prompts or change a running DSH generation session.

Context, MAX and load are **read-only CLI metadata**, not editable DSH inference settings. Reasoning effort is the exception, as described above. Unavailable metadata is shown as not reported/not inspected; a confirmed model with no effort selector is distinguished from failed inspection. The inspected CLI does not report an output-token cap.  Load is the literal CLI snapshot, can exceed 100%, and is not a guarantee of capacity or a successful request. The provider ID remains `trae-cn-enterprise`; the display-name change to TRAE does not change account scope or authorization.

Native **MAX context mode** is separate from a reasoning-effort option named `max`: the [official CLI MAX guide](https://docs.trae.cn/cli_max-mode.md) documents a model mode selector for supported models, not an arbitrary token-window setting. The bridge therefore never couples them: MAX is offered as separate models. Increasing a DSH compaction threshold does not enlarge the CLI window. No automatic coupling between maximum reasoning and MAX context has been verified here.

## Important limits

- This transport runs TRAE's own agent. Its native default instructions and bookkeeping are not identical to a raw LLM call. Fresh turns receive a deterministic JSON rendering of the logged DSH conversation; this adds framing and may increase credit use. Held MCP tool steps continue the same native prompt.
- Text only. Images, non-text tool results and unsupported TRAE temperature/stop controls, and any reasoning effort the selected model does not offer, fail explicitly rather than being ignored. No documented, verified ACP output-token cap is available in the inspected CLI. Ordinary capped TRAE chat and capped session titles therefore remain unsupported; the plugin never pretends a prompt instruction or string truncation is a token cap. Token counts remain unknown when the CLI does not provide per-attempt counters.
- **DSH compaction runs natively on the selected TRAE model** in a separate, tool-free CLI session (no DSH tool bridge), so it never touches a parked main run. Its `maxTokens` cap is enforced after the run against the CLI-reported `outputTokens` (which include reasoning): a summary over the cap, or one without reported output tokens, is discarded with an explicit error, never truncated. DSH's own check that the summary is smaller than the history it replaces still applies. The summarization transcript omits hidden reasoning blocks and bridge-internal `source`/message `id` provenance (tool-call pairing fields are retained), which keeps long histories inside the CLI input limit.
- **TRAE CLI input limit.** The CLI rejects a prompt over 1,048,576 **characters** (verified on CLI `0.221.0`: the guard counts Unicode code points of the single ACP prompt text and returns `-32602 input_too_large` with `max_chars`; it is not a token window and is not configurable). The plugin serializes the whole DSH transcript as one JSON prompt, whose keys and double-escaped tool arguments make it denser than DSH's fixed 4-characters/token meter: a tool-heavy transcript measured ~4.7 prompt characters per meter token, so the cap binds at only ~210k meter tokens even for 1M-token `@max` routes. `resolveModel` therefore advertises `min(CLI token window, 209,715)` as the adapter-owned context capacity DSH uses for pressure compaction, while the model's nominal window stays visible in the TRAE settings roster. Without this clamp DSH's default 0.8 threshold (~800k meter tokens) never fires before the character cap. A transcript over the cap fails before the CLI starts, and a CLI `input_too_large` rejection is reported the same way: both use DSH's `CONTEXT_WINDOW_EXCEEDED` code, so DSH compaction can shrink the history and retry. This is a new request, not a replay of generated output. Other JSON-RPC rejections name their error code instead of a generic "invalid response".
- A parked native run survives DSH compacting history between steps of an open turn: the new `compact-checkpoint` must be at the history head and the retained tail must exactly match the parked history (trusted pruning still applies). The native session still holds the shadowed span; any other rewrite closes the run without replay.
- Bounded DSH title/compaction calls can instead use an **explicitly configured** compatible auxiliary route: set both `auxiliaryProvider` and `auxiliaryModel` in this plugin's settings; it then takes precedence over native compaction. They default to empty; there is no silent cross-provider fallback or billing change. The cap, messages, system and purpose are preserved through DSH's prepared-call API, and auxiliary calls cannot close a parked main TRAE run. Alternatively select a compatible provider directly in DSH's title/compaction settings.
- Native shell/file/web/agent tools are disallowed by name and native execution features are disabled; client filesystem/terminal capabilities are absent. The CLI also asks permission for calls to our own `dsh` MCP bridge: only a registered DSH tool on that server in the current run's session receives `allow_once`. DSH still owns tool execution and approval; the bridge never executes the tool itself. Every other permission request is rejected and fails the turn. Code-mode `exec` remains available because it is the CLI's route to deferred DSH tools, but its shell-capable `Monitor` tool is disallowed. Native shell execution was refused in a live check on CLI `0.221.0`. This is defense in depth, **not a proof that every future CLI built-in is disabled**; flags and MCP permission behavior must be revalidated for another CLI version.
- The CLI is launched without a shell, in a private synthetic HOME and isolated data root. Supplier API keys, PATs, international routing variables, shell/interpreter hooks and arbitrary inherited variables are not forwarded. User-configured proxy variables are preserved.
- DSH tool-result pruning does not remove tokens already sent to a parked native CLI prompt. DSH summary compaction is accepted only in the checkpoint-plus-exact-tail shape described above; other rewrites of user/assistant history still close the held run rather than silently replaying generation.
- A generation request is never automatically retried. Ambiguous POST/process failures may still consume enterprise quota. An expired/disconnected/reloaded native tool run is not resumable from the DSH log alone.
- macOS/Linux cancellation targets only the process group this plugin created. Windows stops the child process, but descendant cleanup is not yet verified.
- Account-assigned CLI models and billing are authoritative. CN personal, CN enterprise and international entitlements must not be silently interchanged. No private Desktop billing/inference endpoint is used.

## Development and validation

```sh
npm test
npm run check
npm pack --dry-run

# Optional: official CLI initialization only in a NEW temporary home.
# Does not log in, read existing credentials, create an account session, or generate.
TRAECLI_TEST_PATH=/absolute/path/to/traecli npm run probe
```

The Host entry is native ESM; no bundler or install/build scripts are required. Runtime files, locales, icon and patch are included in the published file list. The official CLI is not redistributed. Downloaded research binaries and state are ignored by Git and excluded from packages.

[Host entry](src/index.js) · [Authorization](src/auth.js) · [Adapter](src/adapter.js) · [ACP](src/acp.js) · [MCP bridge](src/mcp.js) · [Bounded RPC](src/rpc.js)

## Evidence and design decisions

- [Official TRAE ACP integration](https://docs.trae.cn/cli_agent-client-protocol.md): `traecli acp serve`, subprocess integration, initial model configuration.
- [Official CLI commands](https://docs.trae.cn/cli_command-line-parameters.md): default account login is separate from PAT login.
- [Official troubleshooting](https://docs.trae.cn/cli_status-indication-and-troubleshooting.md): account CLI entitlement, organization model assignments, domain consistency.
- [Official enterprise plans](https://docs.trae.cn/enterprise_billing-overview-for-trae-enterprise.md).
- [ACP authentication](https://agentclientprotocol.com/protocol/v1/authentication), [session setup](https://agentclientprotocol.com/protocol/v1/session-setup), and [session configuration](https://agentclientprotocol.com/protocol/v1/session-config-options).
- Installed TRAE CN `3.4.36` was inspected statically: its Desktop browser login uses PKCE and a loopback callback; its device-bound exchange/refresh and private billing/model endpoints are not a documented external-client contract. This plugin deliberately delegates authentication and inference to the official CLI rather than copying the Desktop's client identity or extracting its credentials.

No proprietary Desktop code is vendored. The TRAE symbol uses original SVG path geometry published on the [official TRAE website](https://www.trae.cn/), from its [public website asset](https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae_website_prod_cn/static/js/main.357a75e630.js). Its color is adapted to the host theme; geometry is unchanged. TRAE branding belongs to its respective owners. This independent integration does not imply official endorsement or an open-source license for the logo.
