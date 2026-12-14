[Home](../README.md) / Accounts and credits

# Accounts, Evani Plus and credits

**Your Evani account identifies you. Evani Plus is a plan. Evani Cloud credits pay for hosted model work.** You can use one sign-in to see both the plan and the wallet.

| Item | Where to look | What it does |
| --- | --- | --- |
| Evani account | Settings → Accounts & plan | Connects this copy of the app to your account |
| Evani Plus | Accounts & plan → Your plan, and Settings → Evani Plus | Shows the account plan and settings for supported Plus features |
| Evani Cloud | Models → Wallet & buy credits | Shows available credit, temporary reservations and any purchase options the service offers |
| Personal AI account | Settings → Accounts & plan | Uses that provider’s allowance or billing |
| Local model | Local model connection | Sends requests to the endpoint you configured |

A Plus subscription does not automatically add cloud credits. Purchasing credits does not change your Plus plan. Some Plus features require separately distributed components. For example, the proprietary Evani.Link agent is absent from this source distribution.

## What happens at sign-in

1. You sign in to Evani. The desktop uses a session associated with your account and device.
2. The desktop asks for your plan and wallet. The server identifies you from that session.
3. The app displays the result. A cached plan can keep supported local functions available for a limited time. Cloud jobs always require server authorization.
4. If you switch accounts, check the displayed account and balance again. Model choices are saved for the account that made them.

Never enter an Evani service provider’s private API key. The hosted service manages those credentials. Your own provider accounts are separate. A fork can change what its interface shows and can access credentials you enter into it. Only sign in to builds you trust.

## Choosing a model

Open **Models** in the chat toolbar. The desktop refreshes at startup, at sign-in and every 15 minutes while signed in. Choose **Refresh** to request the latest server list. A newly listed model starts **Off**.

| Mode | Who can choose the model? |
| --- | --- |
| Off | Nobody can start new work on it through the picker. |
| Manual | You select it explicitly for the project. |
| Auto | You or an agent may select it, subject to your settings and the service’s checks. |

Choosing a mode saves a preference. It does not purchase credits. Use **Run this project on** to choose a chat model. Image, video and speech generators appear separately from chat workers. If a saved model disappears, refresh and check availability before choosing a replacement.

## Why part of the balance may be reserved

Suppose you have 20 credits. These example amounts illustrate accounting, not an actual model price.

| Event | Available | Reserved |
| --- | ---: | ---: |
| Before the request | 20 | 0 |
| Server reserves up to 3 credits | 17 | 3 |
| Verified cost is 1 credit | 19 | 0 |

The reservation protects the balance while work is running. The server settles the verified cost and releases the rest. Input and output tokens can have different prices. A rate per million tokens is a unit price, not a minimum purchase.

If a result is uncertain, some credit may stay reserved until the service confirms what happened. Check the original job before starting it again. A new job can incur a second charge. Turning a model Off does not cancel submitted work.

## Managing spending

- Start with Manual. Check the selected model, rate and credit estimate before beginning paid work.
- Review **Settings → Usage & limits** for optional desktop limits. Other installations and other users of a shared account may behave differently. Server-side limits also apply when configured.
- Use the wallet to review a proposed purchase. Check the final price and currency before paying. Returning from a payment page alone does not grant credits. Refresh the wallet after the service confirms payment.
- If the wallet reads **Balance unavailable**, the service could not provide a current balance. Treat it as unknown.
- For a payment question, use the private contact on [evani.app](https://evani.app/terms). Keep account emails, receipts and payment references out of public GitHub issues.
