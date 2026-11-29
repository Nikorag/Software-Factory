# Configuration
Your settings are YAML files in `~/.software-factory/config/` (`~/.software-factory/profiles/<name>/config/` for another profile): `factory.yaml`, `models.yaml`, `projects.yaml`, `linear.yaml`, `workflows.yaml`. They are validated by Zod (`src/config/schema.ts`). Normally you never edit them by hand: **Settings** in the app writes them (comments preserved). A file you have not changed falls back to the shipped default in `config/`. Override the directory with `FACTORY_CONFIG_DIR`. Validate with `software-factory config:check`.

Useful keys: `workflow.planning_mode` (`haiku_prompt`, the default, or `speckit`: how a ticket becomes an implementation; chosen per profile, so one profile can use Spec Kit while another does not), `workflow.max_conflict_resolutions` (0-10, default 3: automatic merge-conflict resolutions per job before a human is asked), `workflow.size_check` (`off` | `medium` | `too_large`, default `too_large`: in `haiku_prompt` mode the requirements run sizes the ticket; `too_large` stops only too-large tickets, `medium` stops medium and too-large ones, `off` never stops; a stopped job is `BLOCKED` with a suggested split posted on the ticket; a project's `overrides.sizeCheck` beats it, omitted follows it; `speckit` mode is not covered), `factory.maxConcurrentJobs` (1-8), `factory.maxRemediationAttempts` (0-10: fix cycles per phase: specification, code review, CI), `factory.maxImplementationPasses` (1-10: implement-then-check-against-the-spec rounds, default 3), `factory.githubAccount` (this profile's default `gh` login), `factory.logRetentionDays`, and per project `overrides: { maxConcurrentJobs, maxRemediationAttempts, maxImplementationPasses, sizeCheck, models }`. Model ids are never hardcoded; routes map a task (classification, specification, implementation, independent_review, final_review, prompt_generation) to a provider (`local` | `anthropic`) and model string. `independent_review` is optional and unset by default (the independent review is skipped); set it to an OpenAI-compatible endpoint with `baseUrl`, `model` and an optional `apiKeyEnv` (the name of an environment variable holding the key, never the key itself). A project can override it, or set it to `null` to skip for that project. See [model-routing](model-routing.md).


`factory.hub` (`enabled`, `url`, `reportIntervalSeconds`, `remoteAccess`) is **off by default** and is managed by `factory hub connect` / `disconnect` / `remote-access`: it reports job progress (metadata only) to a central hub, and `remoteAccess` (a separate, also-off switch) lets the hub's web dashboard operate this factory through a default-deny route policy. The API key is never in a config file. See [Hub client](hub-client.md).

## MCP servers (off unless configured)
`factory.yaml` defines the MCP servers the profile's agents may use; nothing is available otherwise.
```yaml
mcp:
  keychainService: software-factory-mcp   # a new profile gets software-factory-mcp-<name>
  defaultServers: [github]                # what every project gets unless it selects its own
  servers:
    - name: github                        # letters, numbers, hyphens: tools become mcp__github__<tool>
      command: npx                        # stdio server: command + args; env lists variable NAMES only
      args: ["-y", "some-mcp-server"]
      env: [GITHUB_TOKEN]
    - name: docs                          # or type: http / sse with a url (headers may use ${VAR} for a name in env)
      type: http
      url: https://mcp.example.com/mcp
```
In the project editor (**Overrides → MCP servers for agents**) tick **Follow the profile default** (the default), or untick it and choose servers from those defined here; choosing none gives that project no MCP. Saving a project that names a server not defined in `factory.yaml` is refused with an error naming it. In `projects.yaml` a project selects servers with `overrides: { mcpServers: [docs] }`; that beats `defaultServers` (`[]` = none for that project), and leaving it out follows the profile. Secret values are entered in **Settings → Integrations → MCP servers** (or `PUT /api/mcp/servers/<name>` with `secrets`), stored in the profile's keychain service, and never written to a config file; config rejects a server with no name, no command/url, or an inline secret. Servers can only be defined here: a repository's `.software-factory.yml` cannot define or select them, because a server is an arbitrary command. Only Claude Code runs get MCP; the `local` provider gets none.


## Notifications: Slack, webhook, email (off unless configured)

Per profile, in that profile's `factory.yaml`. By default there are no channels and nothing is sent. This is separate from the desktop app's notifications and from the hub's Web Push.

```yaml
notifications:
  dashboardUrl: ""            # optional. Default links point at http://127.0.0.1:<port>/#/jobs/<id>, which only opens on this machine.
                              # Set an https address (http only for localhost) you can reach from elsewhere.
  channels:
    - id: team-slack          # lowercase letters, numbers, hyphens; unique
      type: slack             # slack | webhook | email
      enabled: true           # default false
      events: { needs_you: true, pr_ready: true, job_failed: false }   # each defaults to true
    - id: ops-hook
      type: webhook
      enabled: true
    - id: mail
      type: email
      enabled: true
      smtp: { host: smtp.example.com, port: 587, secure: false, user: me@example.com }   # secure: true = TLS from the start (port 465); otherwise STARTTLS
      from: factory@example.com
      to: [me@example.com]
```

**Events**

| Event | Sent when |
|---|---|
| `needs_you` | the job stops for a person (blocked, needs attention, awaiting confirmation) |
| `pr_ready` | the pull request is raised (once per PR URL) |
| `job_failed` | the job fails |

A job sends at most one `needs_you` and one `job_failed` per channel (whichever hold stage it stops in), and `pr_ready` once per PR URL. Delivery is best-effort: a failing channel is retried a couple of times, logged without its secret, and never blocks the engine or the other channels. A message holds only the ticket key, the job title, a one-line reason (first line of the error or question, at most 140 characters), the event name, and links to the job in the dashboard and to the PR. No diffs, logs, agent output or paths.

**Secrets** are never written to `factory.yaml`. They live in the profile's keychain service `software-factory-notify-<profile>` (`default` for the default profile), one account per channel, or in an environment variable `FACTORY_NOTIFY_<ID>` (the id upper-cased, hyphens as underscores):

| Channel type | Keychain account | Value |
|---|---|---|
| slack | `slack:<id>` | the incoming-webhook URL |
| webhook | `webhook:<id>` | the full URL (may carry a token) |
| email | `smtp:<id>` | the SMTP password (omit if the server needs none) |

```sh
security add-generic-password -U -a slack:team-slack -s software-factory-notify-default -w 'https://hooks.slack.com/services/...'
```

Slack and webhook URLs must be `https://` (plain `http://` only for localhost).
