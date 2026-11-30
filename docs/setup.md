# Setup

The installer checks all of this for you and says how to fix anything missing (`bash install.sh --check`). `software-factory doctor` re-checks it at any time.

| Need | Install |
|---|---|
| macOS or Linux | Project commands run inside `sandbox-exec` (macOS) or bubblewrap (Linux); Windows is not supported |
| bubblewrap (Linux only) | `sudo apt install bubblewrap` (Debian/Ubuntu), `sudo dnf install bubblewrap`, or `sudo pacman -S bubblewrap`. It must work: on Ubuntu 24.04 you may also need `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` |
| git | `xcode-select --install` (macOS) or your package manager (Linux) |
| Node.js 22+ | `brew install node` |
| Claude Code, signed in | `curl -fsSL https://claude.ai/install.sh | bash`, then run `claude` and `/login` with your subscription (no API key) |
| GitHub CLI, signed in | `brew install gh`, then `gh auth login` (once per GitHub account you want to use) |
| uv (provides Python for Spec Kit) | `brew install uv` |
| Spec Kit (only for `workflow.planning_mode: speckit`) | `uv tool install specify-cli` ([github/spec-kit](https://github.com/github/spec-kit)) |
| Linear API key | Linear → Settings → Account → Security & access → Personal API keys. The setup wizard stores it in your macOS keychain |

## Optional: a local model

Off by default: Claude Haiku does classification and review. Only if you route a task to an `openai-compatible` plugin instance (the default `local` instance points at `local.baseUrl`; add your own in Settings → Plugins): start any OpenAI-compatible server (LM Studio, llama.cpp, Ollama), load a model, pick the instance and model id in Settings → Workflow, use Validate on the Plugins tab, and run `software-factory doctor` to verify it. See [plugins.md](plugins.md).
