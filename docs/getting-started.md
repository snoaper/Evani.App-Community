[Home](../README.md) / First project

# Your first Evani project

This walkthrough takes you from a clean Windows checkout to a small, reviewable change. You can try it without buying credits if you already have a compatible local model running.

## 1. Choose how to run Evani

| If you want… | Start here |
| --- | --- |
| The official Windows installer | [Get Evani.App](https://evani.app/get). The installed product can include components outside this repository. |
| A copy you can inspect and change | Build the community client below. It runs from your project folder. |
| To read or test the code without connecting an AI | Follow the [build-only instructions](development.md#build-without-running-the-app). |

For the community client, install [Git for Windows](https://git-scm.com/download/win) and [Node.js 24](https://nodejs.org/en/download). Open PowerShell in a folder where you keep projects. Check that `git --version`, `node --version` and `npm --version` each print a version.

```powershell
git clone https://github.com/snoaper/Evani.App-Community.git
Set-Location Evani.App-Community
npm ci --include=dev
npm run build
npm start
```

The first install downloads packages and may take a few minutes. Wait for the build to finish before starting. You should see the desktop setup or workspace. The default Windows profile is `%APPDATA%\Evani Community`. Keep your existing Evani.App profile separate.

## 2. Choose one connection

**Local model.** Start your inference server. In first-run setup or **Settings → Accounts & plan**, open **Local model**. Enter the values your inference server shows.

| Field | What to enter |
| --- | --- |
| Connection name | A short label you will recognize, such as My local coder |
| Local inference endpoint | The base URL, for example `http://localhost:1234/v1` if that is what your server advertises |
| Served model name | The exact model identifier on that server |
| Context limit | The number of tokens the server is configured to accept |
| Image input | Select this only if the model accepts pictures |

Choose **Check and connect**. This sends small synthetic inference requests to the endpoint, including a tool call and result. Only use a server you trust. If your server forwards work to a paid provider, that provider may charge for those calls. A successful connection lists the capabilities that passed. If the tool check fails, try a model with tool calling enabled.

**Your own provider account.** Open **Settings → Accounts & plan**, choose the account type you use and follow its sign-in flow. The provider controls that account’s limits and pricing.

**Evani Cloud.** Sign in to your Evani account, open **Models**, check the displayed rates and choose **Manual** for the model you want to try. Read [Accounts and credits](accounts-and-credits.md) before sending work.

## 3. Make a small test project

1. Choose **New project** in the sidebar. Use an empty folder called `evani-practice`. Keep keys and personal documents outside it.
2. Open the account selector and use **Run this project on** to select your connection and model. Confirm the label before sending a prompt.
3. In **Settings → Safety & working alone**, review which actions require approval. Start with approval for changes outside the project and any paid action.
4. Send this first prompt.

> Inspect this folder. Tell me what you see and suggest a one-page website. Do not edit files or run commands yet.

Check the response and any permission requests. A read-only prompt still consumes inference when you use a paid model.

5. When you are ready, send a second prompt.

> Create one index.html file with the heading “My first Evani project”. Use plain HTML and CSS. Keep all files in this folder. Show me what changed.

6. Open the project folder. Confirm that `index.html` exists and open it in your browser. If the folder is a Git repository, inspect the diff before committing.

## 4. Finish safely

Stop any running work you no longer want. Quit from the app or tray menu. Closing the window alone can leave background work running. You can reopen the same community build with `npm start` from its checkout.

If something looks wrong, see [Common problems](development.md#common-problems).
