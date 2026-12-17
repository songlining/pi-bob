# Changelog

## 0.2.9 - 2026-12-18

- feat: show the Bobcoin monthly balance in the footer and prompt for feedback below 3% remaining, mirroring Bob IDE.
- Fix: the low-budget prompt fires from the per-turn footer refresh, so it works on every pi version rather than only where a `402` response reaches the extension.
- Fix: a `402` prompts only when the profile agrees the allowance is short; a bad `x-team-id` returns the same status.
- Fix: open the feedback page with `spawn` instead of `exec`, so there is no shell and it works on Linux and Windows as well as macOS.
- Fix: the feedback dialog gets a timeout, so an unanswered prompt cannot hold a pending promise for the session.
- Fix: a profile lookup that outlives its session no longer writes into the next one.
- Fix: the balance percentage no longer floors an exact value down by one (e.g. 45% showing as 44%).
- Test suite: cover the handler guards, the 3% threshold, the exhausted footer, and both profile request shapes.

## 0.2.7 - 2026-12-02

- fix: fetch the routing pair (instance and team headers) from `/admin/v1/profile` on fresh Bob 2.x installs that have no local Bob settings.

## 0.2.6 - 2026-10-11

- feat: price Bob models from the Bobcoin rate table when the catalog reports zero cost.

## 0.2.5 - 2026-08-31

- fix: only advertise the `apiKey` reference when it resolves at launch.

## 0.2.4 - 2026-08-31

- Docs: how model context and output limits are determined.

## 0.2.3 - 2026-08-31

- feat: advertise `max_output_tokens` as the 2.x output limit.

## 0.2.2 - 2026-08-31

- feat: support bobshell 2.x model-info payloads.

## 0.2.1 - 2026-08-18

- fix: disable `store` and `prompt_cache_key` for the OpenAI adapters, which Bob rejects with a bare 422.
- fix: skip catalog rediscovery on token refresh and honour the OAuth abort signal.
- feat: add `IBM_BOB_DEBUG` SSO diagnostics and a JWT instance-id fallback.

## 0.2.0 - 2026-07-15

- feat: discover IBM Bob models dynamically.

## 0.1.0 - 2026-07-13

- Initial release: IBM Bob provider for pi.
