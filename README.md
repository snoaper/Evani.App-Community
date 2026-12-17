# Evani.App Community

Build and run the Evani desktop client from source. Work with multiple AI accounts, connect a local model, review changes, and use agents in your own projects.

[Apply to maintain a component](https://github.com/snoaper/Evani.App-Community/issues/new?template=maintainer.yml) · [Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md) · [MIT license](LICENSE)

## Find your starting point

| I want to… | Read |
| --- | --- |
| Try Evani for the first time | [First project walkthrough](docs/getting-started.md) |
| Understand login, Plus or credit usage | [Accounts and credits](docs/accounts-and-credits.md) |
| Set up a development copy or fix a failed build | [Developer setup and troubleshooting](docs/development.md) |
| Follow a request through the code | [Architecture and data flow](docs/architecture.md) |
| Check engine permissions or remote access | [Execution boundaries](docs/execution.md) |
| Understand a held message after restart | [Recover interrupted work](docs/recovery.md) |
| Change one component and test it | [Contributor map](CONTRIBUTING.md#choose-a-component) |
| Review changes or become a maintainer | [Maintainer handbook](docs/maintainers.md) |

## Build on Windows

Use Git, Node.js 24 and npm. Start in an ordinary user account. Run these commands in a new directory.

```powershell
git clone https://github.com/snoaper/Evani.App-Community.git
Set-Location Evani.App-Community
npm ci --include=dev
npm run check
npm start
```

For development with live reload, use `npm run dev`. The client uses its own **Evani Community** application data folder. Start with a test project. Agents can change files and run programs when you give them permission. Use the [startup check](docs/development.md#check-startup) to verify a local build and follow the [update steps](docs/development.md#update-a-community-checkout) when a new version is available.

For a build without launching the client or running dependency install scripts, use `npm ci --include=dev --ignore-scripts` followed by `npm run check`. The checks use synthetic cloud responses. They require no paid AI account, provider key or live payment.

## Accounts and services

Local work can start without an Evani account. Connect your own AI provider or run a compatible model locally. Providers may charge for their services.

Sign in to Evani to use your existing Evani Plus plan or Evani Cloud wallet. The desktop checks for models and credit updates every 15 minutes while signed in. Open **Models** to check prices and select **Manual** or **Auto** for a model. New models start **Off**. Plus and cloud credits are separate.

Only sign in on builds you trust. A modified desktop application can access the information and permissions you give it. For the official installer, visit [evani.app](https://evani.app/get).

## What’s here

| Directory | Contents |
| --- | --- |
| `src/main` | Agent coordination, projects, provider connections and account client |
| `src/preload` | Desktop API exposed to the window |
| `src/renderer` | React desktop interface and remote web interface |
| `src/shared` and `platform/protocol` | Shared types, signed request format and service contracts |
| `rust-shell` | Native Windows shell and helper sources |
| `tests` | Standalone client tests |

This first community build uses the Electron development runtime. It includes native shell source for contributors. Official installer packaging, signing and automatic release distribution stay separate. [Evani.Link](https://github.com/snoaper/Evani.Link), separately distributed tabs, mobile packages, model weights, media packs and hosted server infrastructure are excluded. Controls that depend on those components may be unavailable. Some source comments refer to the original development tree.

## Licensing

The community client is released under the [MIT License](LICENSE), including commercial use. Existing third-party licenses and notices remain in effect. See [third-party notices](THIRD_PARTY_NOTICES.md), [name policy](TRADEMARKS.md) and [hosted services](TERMS.md).

## Project governance

[Chris Pearson (@snoaper)](https://github.com/snoaper) is the sole maintainer of this official repository. He sets the project's direction, decides which contributions to merge, appoints maintainers and publishes official releases.

Community contributions are welcome. [Component maintainers](docs/maintainers.md) can triage issues, review changes and test fixes. The role grants no write or release access. You can fork this project, maintain your own version and share it under the [MIT License](LICENSE). Independent forks are unofficial unless Chris explicitly endorses them.
