[Home](../README.md) / Maintainer handbook

# Maintaining Evani.App Community

A maintainer helps people use and improve a specific part of the public desktop client. You can start by answering a question, reproducing a bug or reviewing a pull request. You do not need production access to do any of those things.

## Apply

1. Read the [contribution guide](../CONTRIBUTING.md) and [security policy](../SECURITY.md).
2. Pick an area you can support regularly. Good examples are the model picker, Windows integration, keyboard accessibility or first-run documentation.
3. [Open a maintainer application](https://github.com/snoaper/Evani.App-Community/issues/new?template=maintainer.yml). If the link is unavailable, choose **Issues → New issue → Maintainer application**.
4. Link public work or describe relevant experience. Explain the work you would take on and how you would verify it. Applications are public. Keep personal contact details, account data and private employer work out of them.
5. The project owner reviews the application. An initial review or small contribution may help establish the scope. Any repository permission is granted separately.

### Example application

> I would like to maintain the model picker. I have reviewed desktop accessibility changes and can offer two hours per week. I would start by reproducing keyboard focus issues on a narrow window, add a regression check, and document how to verify it. I can also review changes to model availability and labels.

Replace the example with your own experience. Include a link to a public contribution if you have one.

## Triage a report

| Report | What to do |
| --- | --- |
| UI bug | Ask for the OS, client commit and smallest reproduction. Request a redacted screenshot only if it helps. |
| Setup problem | Reproduce it from a clean checkout using [Developer setup](development.md). Update the guide if a step is missing. |
| Incorrect charge or missing balance | Refer the user to the private contact on [evani.app](https://evani.app/terms). Keep account details out of GitHub. |
| Suspected security issue | Point the reporter to [private reporting](../SECURITY.md). Alert the owner without copying private material into an issue. |
| New feature | Agree on the user outcome and a small testable change before implementation. |

## Review a pull request

- [ ] Read the change and its dependency diff before executing anything. Use a disposable environment without customer data, provider credentials or signing access.
- [ ] Confirm the change solves the reported problem. Ask for a regression test when behavior changes.
- [ ] Run `npm run check`. If a test fails intermittently, run the file alone and record both outcomes. Investigate the reason before approving.
- [ ] Check the [component map](../CONTRIBUTING.md#choose-a-component) for focused checks. Inspect changed runtime boundaries with `npm run architecture`. For changes to a stored record, verify a restart and an older reader on a disposable copy.
- [ ] Check the interface with a narrow window and keyboard. Confirm labels remain readable and that an error explains how to recover.
- [ ] For account changes, check sign-out, a different account, an expired session and an unavailable server. For model changes, check Off, Manual and Auto.
- [ ] Review any new network destination, data collection, permissions or dependency. Escalate changes to login, billing, release workflows and repository governance to the owner.
- [ ] Verify documentation and third-party notices. Avoid approving your own work.

The owner controls final merges and official releases. A review in this project never authorizes a live deployment or access to a private repository. If you step back, leave a short public handover with open work, test instructions and known issues. Ask the owner to remove permissions you no longer need.
