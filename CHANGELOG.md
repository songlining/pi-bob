# Changelog

## 0.2.9 - 2026-12-17

- Fix: the low-budget feedback prompt fires again from the per-turn footer refresh, so it works on every pi version rather than only where a `402` response reaches the extension.
- Fix: a `402` prompts only when the profile agrees the allowance is short; a bad `x-team-id` returns the same status.
- Fix: open the feedback page with `spawn` instead of `exec`, so there is no shell and it works on Linux and Windows as well as macOS.
- Fix: a profile lookup that outlives its session no longer writes into the next one.
- Fix: the balance percentage no longer floors an exact value down by one (e.g. 45% showing as 44%).
- Test suite: cover the handler guards, the 3% threshold, the exhausted footer, and both profile request shapes.

## 0.2.8 - 2026-12-14

- feat: show the Bobcoin monthly balance in the footer and prompt for feedback below 3% remaining, mirroring Bob IDE.
- feat: fetch the routing pair (instance and team headers) from `/admin/v1/profile` on fresh Bob 2.x installs.

## 0.2.7 - 2026-12-02

- Docs and metadata refresh; no behaviour change.

## 0.2.6 - 2026-10-11

- feat: price Bob models from the Bobcoin rate table when the catalog reports zero cost.

## 0.2.5 - 2026-08-31

- fix: only advertise the `apiKey` reference when it resolves at launch.

## 0.2.4 - 2026-08-31

- feat: support bobshell 2.x model-info payloads and advertise `max_output_tokens` as the 2.x output limit.

## 0.2.1 - 2026-08-18

- fix: disable `store` and `prompt_cache_key` for the OpenAI adapters.
- fix: skip catalog rediscovery on token refresh and honour the OAuth abort signal.

## 0.2.0 - 2026-07-15

- feat: discover IBM Bob models dynamically.
- chore: prepare for public release.
