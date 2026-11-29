# Using CS Test Studio from VS Code (MCP)

CS Test Studio is an MCP server. GitHub Copilot Chat in VS Code (Agent mode) can connect to it and use what
the Studio's own agents use: the Studio's API, its browser, the test runner and the application's code.
Nothing sits in between: VS Code talks to the Studio on your computer.

Everything stays under your control:

- **Off until you turn it on.** Localhost only (`127.0.0.1`), with its own token (not the Studio's link).
- **Every change waits for you.** A call that changes something (a file, a run, Azure DevOps) shows an approval
  card in the Studio (**Inbox**, and the conversation in **Agents**). Nothing happens until you approve it there.
- **The same rules as the Studio's agents.** The repository's agent policy and secret masking apply, and every
  call is logged in the conversation named *MCP: Visual Studio Code* under **Agents**.

## 1. Turn it on in the Studio

1. Start the Studio (`npx cs-test-studio start`).
2. **Settings → General → Port**: set a fixed port (for example `47220`) so the address does not change between
   starts. It takes effect the next time the Studio starts.
3. **Settings → Assistants & tools → Assistants over MCP**: switch **MCP server** on.
   You now see its **Address** (`http://127.0.0.1:<port>/mcp`) and **Token**.

## 2. Add the Studio to VS Code

In the same card, open the **VS Code** tab and click **Copy**. Save it as `.vscode/mcp.json` in your
workspace (or run **MCP: Open User Configuration** from the Command Palette to have it in every workspace):

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "cs-test-studio-token",
      "description": "CS Test Studio MCP token (Studio: Settings → Assistants & tools)",
      "password": true
    }
  ],
  "servers": {
    "cs-test-studio": {
      "type": "http",
      "url": "http://127.0.0.1:47220/mcp",
      "headers": { "Authorization": "Bearer ${input:cs-test-studio-token}" }
    }
  }
}
```

The file holds no secret: VS Code asks for the token the first time the server starts (click **Copy the token**
in the Studio and paste it) and keeps it in its own secret storage. The file can be committed safely.

VS Code shows **Start** above `"cs-test-studio"` in the file; click it (or use **MCP: List Servers** from the
Command Palette). Once running, it shows the number of tools (16).

## 3. Use it in Copilot Chat

1. Open Copilot Chat and choose **Agent** mode.
2. Click the **tools** button: the `cs-test-studio` tools are listed (turn off the ones you do not want).
3. Ask in your own words, for example:
   - *"Use the Studio to list the failed scenarios of the latest run and explain the first failure."*
   - *"Run the scenario tagged @TestCaseId:1315 in the orangehrm project on dev and tell me why it fails."*
   - *"Open the login page in the Studio browser, check the error message for a wrong password, and save it as a test."*
   - *"Which features use the steps in OrangeHRMLoginPage.ts? Run them."*

When Copilot wants to change something, VS Code first asks to allow the tool call, then the Studio shows its
own approval card. Approve or reject it in the Studio (**Inbox**). A rejected call answers
*"The person did not approve this change."* and nothing is written.

## The tools

| Tool | What it does |
|---|---|
| `studio_context` | The repository, projects, environments and what the Studio knows about them |
| `studio_catalog`, `studio_call` | The Studio's API (runs, quality, test plans, work items, pipelines…): read freely, changes need approval |
| `browser_open`, `browser_snapshot`, `browser_scrape`, `browser_screenshot`, `browser_act`, `browser_check`, `browser_recording`, `browser_save_as_test` | The Studio's browser: look at the application, act, check, record and save as a framework test |
| `tests_run` | Run features, tags or scenarios with the framework and read the results |
| `plan_submit` | Propose a plan for you to approve before larger work |
| `app_code_checkout`, `app_code_search`, `app_code_read` | Read the application's own code (read-only) |

## Troubleshooting

| What you see | What to do |
|---|---|
| `The Studio's MCP server is off: turn it on…` (404) | Switch **MCP server** on in Settings (step 1). |
| `Missing or invalid MCP token` (401) | The token changed (**Renew**) or was pasted wrongly. Restart the server in VS Code; if it does not ask for the token again, change the input's `id` in `mcp.json` (in both places, for example to `cs-test-studio-token-2`) so VS Code asks for the current one. |
| The server does not start / connection refused | The Studio is not running, or it started on another port (the fixed port was busy). Check the address in Settings and update `url`. |
| `Mcp-Session-Id header missing` (400) | A client that skips `initialize`. Restart the server in VS Code. |
| A call waits for a long time | It is waiting for your approval in the Studio (**Inbox**). Unanswered approvals are rejected when the session has been idle for an hour. |
| A call is refused by policy | The repository's agent policy (`.cs-studio/agents-policy.json`, committed by your team) does not allow it; the message names the rule. |

## How this was tested

With the Model Context Protocol SDK client (`@modelcontextprotocol/sdk` 1.32, Streamable HTTP, the transport
VS Code uses) against a running Studio:

- connect with the token: `initialize` returns *CS Test Studio* and a session id; a wrong token is refused (401);
- `tools/list` returns the 16 tools above; `studio_catalog` answers;
- a change (`studio_call PUT /api/file`) shows an approval card *MCP: Visual Studio Code* in the Inbox;
  rejected: nothing written; approved: the file is written;
- the server switched off answers 404 with the message above; a request without a session answers 400;
- the **VS Code** tab's configuration is valid JSON, holds no token, and the **Copy** button copies exactly what is shown.
