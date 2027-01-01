# Changelog

All notable changes are documented here.

Release versions use calendar versioning: `YYYY.MM.PATCH`. `PATCH` starts at `0` each month and increments for each release in that month.

## [Unreleased]

### Fixed

- Render the custom footer on senpi-based hosts, where session entries load asynchronously.

## [2026.12.0] - 2026-12-28

### Breaking Changes

- Sign in again with `/login kilo` after upgrading: a token stored by an earlier version is not reused.

### Changed

- Sign in through Kilo's UTS OAuth service as the dedicated `kilo-pi` first-party client, with DPoP-bound refresh grants and ten-minute access tokens minted separately for the Kilo API and the AI gateway.
- Read model catalogs, including an organization's, from `https://ai-gateway.kilo.ai/api/v1` with a `kilo-gateway` token, and keep profile reads personal.
- Open the browser automatically for interactive `/login kilo` on a local desktop and display a device code over SSH or on headless Linux. Set `KILO_DEVICE_AUTH=1` to always use a device code.
- Let Escape cancel a stalled usage refresh.
- Revoke the Kilo sign-in grant after Pi commits its replacement, and after Pi signs out; a failed revocation stays queued until UTS confirms it.

### Fixed

- Send the per-session `x-kilo-session` header on Kilo chat-completions requests so the gateway keeps sticky upstream routing and Gemini prompt caching.

## [2026.09.3] - 2026-09-29

### Fixed

- Declare Pi and TypeBox as host-provided peer dependencies to avoid extension-loader warnings and duplicate runtime modules.
- Keep Kilo model registration and Responses streaming compatible with Pi 0.99.1, including prompts, tools, session headers, and cache settings.

### Changed

- Pin development and test Pi packages to 0.99.1 and TypeBox to 1.3.27.

## [2026.09.2] - 2026-09-21

### Added

- Add the on-demand `/kilo-usage` popup with UTC usage summaries, token totals, and model aggregation.

## [2026.09.1] - 2026-09-10

### Added

- Recolor Kilo credit and usage statuses immediately when Pi switches themes.

## [2026.09.0] - 2026-09-03

### Breaking Changes

- Hide Kilo's custom footer, credit balance, and usage statuses by default when the selected model uses another provider ([#30](https://github.com/Kilo-Org/kilo-pi-provider/pull/30)). Set `display.showForOtherProviders` to `true` or `KILO_PI_SHOW_FOR_OTHER_PROVIDERS=1` to preserve the previous always-visible behavior.

### Added

- Restore Kilo's custom footer and refresh configured credit and usage statuses immediately when switching back to a Kilo model ([#30](https://github.com/Kilo-Org/kilo-pi-provider/pull/30)).

### Fixed

- Avoid presentation-related balance and usage requests while ambient Kilo UI is hidden, including provider changes during in-flight requests ([#30](https://github.com/Kilo-Org/kilo-pi-provider/pull/30)).
- Classify malformed Kilo Responses failures that provide `error.type` without the required `error.code` ([#29](https://github.com/Kilo-Org/kilo-pi-provider/pull/29)).

## [2026.08.2] - 2026-08-30

### Breaking Changes

- Rename Pi-extension environment variables to the `KILO_PI_` namespace ([#26](https://github.com/Kilo-Org/kilo-pi-provider/pull/26)):
  - `KILO_CUSTOM_FOOTER` → `KILO_PI_CUSTOM_FOOTER`
  - `KILO_SHOW_CREDITS` → `KILO_PI_SHOW_CREDITS`
  - `KILO_USAGE` → `KILO_PI_USAGE`

### Fixed

- Derive each selected usage period from the shared widest-range API response ([#25](https://github.com/Kilo-Org/kilo-pi-provider/pull/25)).

## [2026.08.1] - 2026-08-29

### Added

- Add global and trusted-project preference files for footer, credits, and usage reporting ([#21](https://github.com/Kilo-Org/kilo-pi-provider/pull/21)).
- Support daily, weekly, monthly, and yearly usage statuses ([#21](https://github.com/Kilo-Org/kilo-pi-provider/pull/21)).

### Changed

- Support comma-separated usage periods in configuration and `KILO_PI_USAGE`, for example `day,week` ([#21](https://github.com/Kilo-Org/kilo-pi-provider/pull/21)).

## [2026.08.0] - 2026-08-29

### Added

- Introduce calendar versioning and tagged release tracking.
- Add opt-in Kilo daily usage reporting ([#18](https://github.com/Kilo-Org/kilo-pi-provider/pull/18)) and configurable footer credits ([#19](https://github.com/Kilo-Org/kilo-pi-provider/pull/19)).
- Support API-key authentication in runtime catalog refreshes, credit refreshes, and terms-notice handling ([#13](https://github.com/Kilo-Org/kilo-pi-provider/pull/13)).
- Add Vitest source-coverage reporting ([#15](https://github.com/Kilo-Org/kilo-pi-provider/pull/15)).

### Changed

- Allow the custom Kilo footer and credit display to be configured independently ([#19](https://github.com/Kilo-Org/kilo-pi-provider/pull/19)).
- Extract API, authentication, model-catalog, and footer concerns into focused modules ([#9](https://github.com/Kilo-Org/kilo-pi-provider/pull/9), [#12](https://github.com/Kilo-Org/kilo-pi-provider/pull/12), [#20](https://github.com/Kilo-Org/kilo-pi-provider/pull/20)).
- Move extension source files under `src/` ([#14](https://github.com/Kilo-Org/kilo-pi-provider/pull/14)).
- Add Biome checks, pre-commit support, and Vitest source-coverage reporting ([#10](https://github.com/Kilo-Org/kilo-pi-provider/pull/10), [#11](https://github.com/Kilo-Org/kilo-pi-provider/pull/11), [#15](https://github.com/Kilo-Org/kilo-pi-provider/pull/15)).

### Fixed

- Avoid installing the development-only Prek hook during Pi package installation ([#17](https://github.com/Kilo-Org/kilo-pi-provider/pull/17)).
- Expose DeepSeek V4 Flash and Pro `max` thinking for Kilo catalog models ([#3](https://github.com/Kilo-Org/kilo-pi-provider/issues/3), [#12](https://github.com/Kilo-Org/kilo-pi-provider/pull/12)).
- Restore compatibility with current Pi authentication storage and provider-registration APIs.

## Historical package versions

The releases below predate changelog and tag tracking. Their dates are the commits that changed `package.json` to the recorded version.

## [1.2.0] - 2026-03-08

### Added

- Add Kilo credit balance to the Pi footer ([commit](https://github.com/Kilo-Org/kilo-pi-provider/commit/c3fc536)).

### Changed

- Update package metadata for Kilo-maintained distribution.

## [1.1.0] - 2026-02-27

### Fixed

- Refresh authentication and the model list after Kilo login ([commit](https://github.com/Kilo-Org/kilo-pi-provider/commit/9711fb0)).

## [1.0.0] - 2026-02-27

### Added

- Add the initial Kilo provider extension for Pi ([commit](https://github.com/Kilo-Org/kilo-pi-provider/commit/2e8458a)).

## Historical unversioned changes

### 2026-05-14

- Add organization selection and organization-scoped Kilo model catalogs ([commit](https://github.com/Kilo-Org/kilo-pi-provider/commit/d2c3d4b)).
- Expose Kilo reasoning variants through Pi thinking levels ([commit](https://github.com/Kilo-Org/kilo-pi-provider/commit/d2c3d4b)).
- Route OpenAI reasoning models through Kilo's Responses-compatible endpoint ([commit](https://github.com/Kilo-Org/kilo-pi-provider/commit/fda43f5)).

### 2026-04-04

- Include `kilo-auto/free` in the anonymous free-model catalog ([commit](https://github.com/Kilo-Org/kilo-pi-provider/commit/3e0ffb2)).
