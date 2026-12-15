# Netlify MCP Server

[Netlify MCP Server](https://docs.netlify.com/welcome/build-with-ai/netlify-mcp-server/) follows the [Model Context Protocol (MCP)](https://modelcontextprotocol.org) to enable code agents to use the Netlify API and CLI—so they can create new projects, build, deploy, and manage your Netlify resources using natural language prompts.

---

## Overview

The Model Context Protocol is an emerging standard protocol for connecting code agents with MCP servers, allowing them to manage resources and perform tasks using natural language. The Netlify MCP Server acts as a bridge, providing API access, CLI tools, prompts, and more for your agents.

You can connect to the Netlify MCP Server using a variety of MCP clients, including:

* Windsurf
* Cursor
* Claude
* Copilot (VSCode)
* Cline
* Warp
* LM Studio
* [See the full list](https://modelcontextprotocol.org/clients)

---

## Use Cases

With Netlify MCP Server, your AI agents can:

* Create, manage, and deploy Netlify projects
* Modify access controls for enhanced project security
* Install or uninstall Netlify extensions
* Fetch user and team information
* Enable and manage form submissions
* Create and manage environment variables and secrets
* Start Netlify Agent Runner runs to ask questions about a project, change it, or build a new site, and follow them to a deploy preview
* and more...
---

## Prerequisites

* **Node.js 22 or higher**
  Check with `node --version`
* **A Netlify account**
* **An MCP client** (e.g., Windsurf, Cursor, Claude, Copilot)

> **Tip:** Install the Netlify CLI globally for the best experience:
> `npm install -g netlify-cli`

---

## MCP Configuration

For the production MCP server, use the following configuration:

Editors with one-click install:

[![Install MCP Server on Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=netlify&config=eyJjb21tYW5kIjoibnB4IC15IEBuZXRsaWZ5L21jcCJ9)

[![Add MCP Server netlify to LM Studio](https://files.lmstudio.ai/deeplink/mcp-install-light.svg)](https://lmstudio.ai/install-mcp?name=netlify&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBuZXRsaWZ5L21jcCJdfQ%3D%3D)

[![Install on VS Code](https://img.shields.io/badge/VS_Code-VS_Code?style=flat-square&label=Install%20Server&color=0098FF)](https://insiders.vscode.dev/redirect/mcp/install?name=netlify&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40netlify%2Fmcp%22%5D%7D)

[![Install on VS Code Insiders Edition](https://img.shields.io/badge/VS_Code_Insiders-VS_Code_Insiders?style=flat-square&label=Install%20Server&color=24bfa5)](https://insiders.vscode.dev/redirect/mcp/install?name=netlify&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40netlify%2Fmcp%22%5D%7D&quality=insiders)

[![Install on Goose](https://img.shields.io/badge/Install_MCP-Goose-black)](goose://extension?cmd=npx&arg=-y&arg=%40netlify%2Fmcp&id=netlify&name=Netlify&description=Build%2C%20deploy%2C%20and%20manage%20sites%20with%20Netlify's%20official%20MCP%20server.)
- use the following link in your browser if link fails to render or open: `goose://extension?cmd=npx&arg=-y&arg=%40netlify%2Fmcp&id=netlify&name=Netlify&description=Build%2C%20deploy%2C%20and%20manage%20sites%20with%20Netlify's%20official%20MCP%20server.`

Configuration for MCP config files:

```json
{
  "mcpServers": {
    "netlify": {
      "command": "npx",
      "args": [
        "-y",
        "@netlify/mcp"
      ]
    }
  }
}
```

For local development, see [Set up local MCP configuration](CONTRIBUTING.md).

---

## Troubleshooting

### Node Version

* Use Node.js 22 or higher for best results.
* If you use `nvm`, run:

  ```bash
  nvm install 22
  nvm use 22
  ```

### Netlify authentication troubleshooting

* If you run into authentication issues, you can temporarily add a [Netlify Personal Access Token (PAT)](https://app.netlify.com/user/applications#personal-access-tokens) to your MCP configuration:

```json
{
  "mcpServers": {
    "netlify-mcp": {
      "command": "npx",
      "args": ["-y", "@netlify/mcp"],
      "env": {
        "NETLIFY_PERSONAL_ACCESS_TOKEN": "YOUR-PAT-VALUE"
      }
    }
  }
}
```

**Do not commit your PAT to your repository!**
Once resolved, remove your PAT from the config.

---

## Generating a New Personal Access Token (PAT)

1. In the Netlify dashboard, select your user icon.
2. Go to **User settings** > **OAuth** > **New access token**.
3. Copy your token and add it (temporarily) to your MCP config as above.
4. Restart or refresh your MCP client.

---

## Deployment card (hosted MCP)

Ask an MCP Apps-compatible client: **“Show recent deployments for my project.”**
The `netlify-open-deployments` tool takes a `siteId` (and optional `deployId`) and
shows up to five matching deploys with status, branch, labeled creation time,
errors, and links, plus the project's team and its dashboard link. Filter the
project list by status. Tools also accept `status`; filtering is applied by Netlify
before limiting the results. Filters do not apply to a specific `deployId`. The card
refreshes every five seconds while a displayed deploy is active and stops when
they finish or after 15 minutes, including time spent hidden. The Refresh button
checks again manually and starts a new 15-minute window for automatic updates.
Applying filters also starts a new window.
Clients without MCP Apps support receive a text summary.

This uses the existing Netlify OAuth connection and adds no environment variables
or frontend build step. After deploying, refresh the client's MCP tool catalog.
This first version does not include build logs or multi-project lookup; use the
card's **Open in Netlify** link for full build details.

To smoke-test in ChatGPT, connect a deployed preview's `/mcp` endpoint, open a
project with a running deploy, and verify the card updates through completion.
Also check an empty project, a failed deploy, and the text fallback in a client
without MCP Apps support.

## Run card (hosted MCP)

In a chat app, the model offers a run instead of starting it. The
`netlify-offer-agent-run` tool takes the same arguments as start-run and shows a
card with the project, what the run will do, a Start run button, and a note that
runs use your team's Netlify credits. Nothing starts until you click Start run;
the card then follows the run as described below. An offer stops showing Start
run after 30 minutes, so a reopened chat doesn't offer an old run again. Runs
started from the card are logged with `startedFrom: card`. Where no card can
appear, the model asks before calling start-run itself.

Start an Agent Runner run from an MCP Apps-compatible client, then ask to see its
progress. The `netlify-open-agent-run` tool takes a `runId` and opens a card that
follows the run: its stage (starting, working, waiting for you, ready, failed),
the current task and the latest steps, a link to the preview once the preview has
built, and a link to publish the change in Netlify. The replies from starting a
run, sending a follow-up, and answering a question point the model at this tool,
so the card appears without being asked for.

The card checks the run on its own: every 5 seconds while the run is starting,
then every 15 seconds, slowing to every 2 minutes as the run goes on. It pauses
after an hour, and it pauses while the card is hidden and checks at once when
shown again. The Refresh button checks again and starts a new hour of automatic
updates. A run that hasn't started after 5 minutes shows as "Didn't start".

When the run asks a question, answer it in the card. A request to connect a
service shows a link to Netlify and a Skip button. Publishing and opening a pull
request happen in Netlify for now; the card links to the run's page there.
Clients without MCP Apps support receive the same text summary as `get-run`.

## Resources

* [Model Context Protocol Documentation](https://modelcontextprotocol.org/docs)
* [Official List of MCP Clients](https://modelcontextprotocol.org/clients)
* [Netlify CLI](https://docs.netlify.com/cli/get-started/)
