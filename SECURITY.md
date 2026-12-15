# Security

Report suspected security issues privately through [GitHub private vulnerability reporting](https://github.com/snoaper/Evani.App-Community/security/advisories/new). If the form is unavailable, use the contact on [evani.app](https://evani.app/privacy).

Include the version or commit, operating system, affected component, expected behavior and impact. Remove credentials, account identifiers, payment details, user conversations and private project files. Use synthetic data for reproductions. Please avoid public issues or pull requests that disclose a live security issue.

## Trust boundaries

The [execution guide](docs/execution.md) maps desktop and phone callers, engine permissions, process ownership and verification tests.

- Treat community builds as software from the people who built them. Use a disposable profile for review and keep release credentials out of contributor environments.
- Cloud operations use the signed-in account. The hosted service makes authorization, pricing and wallet decisions. A view, local setting or displayed balance cannot grant hosted credit.
- Official releases are distributed separately. This project has no production deployment or signing workflow.
