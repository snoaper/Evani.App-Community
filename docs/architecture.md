[Home](../README.md) / Architecture

# How the desktop client fits together

Start with the model picker. It crosses the same boundaries as most Evani features and can be tested without a provider subscription.

```mermaid
flowchart TD
  A[React window] --> B[Preload bridge]
  B --> C[Desktop main process]
  C --> D[Local model or personal account]
  C --> E[Signed Evani request]
  E --> F[Hosted account and credit service]
  F --> G[Managed model provider]
  F --> H[Account plan and wallet]
```

The window displays state and collects user input. The preload bridge offers named operations. The main process manages the local project, the device session and model connections. The hosted service controls access to provider-funded requests and balances.

## Follow one model refresh

1. **User interface.** [CloudModelsControl.tsx](../src/renderer/src/components/CloudModelsControl.tsx) opens the model panel, displays prices and sends explicit mode changes. [CloudCreditsLine.tsx](../src/renderer/src/components/CloudCreditsLine.tsx) renders wallet readings.
2. **Desktop bridge.** [Preload](../src/preload/index.ts) exposes the model operations to the window. Search for `evaniCloudModels`. Its matching handler is registered in [main](../src/main/index.ts).
3. **Account.** [EvaniPlatformClient](../src/main/evaniPlatformCore.ts) makes the signed request. The public [protocol](../platform/protocol/harnessProtocol.ts) describes message signing. Each device uses its own session.
4. **Validation.** [evaniCloud.ts](../src/shared/evaniCloud.ts) converts the reply into a bounded list of service, wallet, price and model fields. An unknown balance remains unavailable.
5. **Preferences.** [evaniCloudConnection.ts](../src/main/evaniCloudConnection.ts) combines the catalogue with account-specific preferences. [providerModelSettings.ts](../src/shared/providerModelSettings.ts) can show eligible models that are still Off. The chat picker only receives active workers.
6. **Updates.** A signed-in desktop checks every 15 minutes. A late reply from another account is discarded. An open purchase dialog retains its state during background updates.

To see this behavior without a network account, run `node --test tests/cloudModelManagement.test.mjs`.

## Follow a paid request

The desktop sends the requested model, work and a request identifier. The service derives the account from the session, checks whether the work is allowed and prices it using its own catalogue. It reserves sufficient credits before dispatch. The provider credential stays with the hosted service.

A second delivery of the same request must not submit or charge twice. A verified result settles usage against the reservation. An uncertain result may leave the reservation open. Clients should retrieve the original job’s status before starting new work.

The local Plus check can control the interface and offline behavior. A hosted feature must independently authorize the account. Neither a modified client nor a local test setting should establish a hosted entitlement.

## Distribution boundary

| In this repository | Outside this repository |
| --- | --- |
| Desktop user interface, workflow and provider client code | Hosted API implementation and operations |
| Request and response types, public verification keys | Provider secrets, private signing keys and production settings |
| Local preferences, model choices and wallet display | Authoritative credit ledger, payment verification and user records |
| Rust shell and helper sources | Official packaging, signing and deployment pipelines |
| Interfaces for optional integrations | Proprietary Evani.Link, external engines, model weights and separately distributed media |

Public addresses and verification keys identify services and verify signed material. They cannot authorize a credit grant or sign an official build.

## Choosing where to contribute

- For wording and layout, start in [renderer components](../src/renderer/src/components). Check narrow and wide layouts and keyboard navigation.
- For a model decision, start in [shared](../src/shared). Keep it independently testable and verify account changes, unavailable services and empty lists.
- For a device operation, trace it from [preload](../src/preload) to [main](../src/main). Validate inputs at the receiving boundary.
- For native integration, inspect [rust-shell](../rust-shell). The desktop development build uses Electron. Native changes require separate platform-specific verification.
- For a service contract change, propose an example with synthetic data before changing shared types. Preserve compatibility with an older service response.

The client source is enough to build the desktop. Hosting an independent replacement for the paid Evani service requires your own implementation and provider agreements.
