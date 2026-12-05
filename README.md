<p align="center"><img src="apps/desktop/resources/icon.png" alt="" width="88"></p>
<h1 align="center">Pile In</h1>
<p align="center"><strong>A group chat for you, your friends, and the AI you already use.</strong></p>
<p align="center">
  <a href="https://github.com/getyak/pile-in/releases">Download for Mac</a> ·
  <a href="https://getyak.github.io/pile-in/#demo">Try the interactive demo</a> ·
  <a href="https://getyak.github.io/pile-in/">Website</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://getyak.github.io/pile-in/pile-in-film.mp4">
    <img src="apps/marketing/public/pile-in-film-poster.webp" alt="Play the Pile In product film. A weekend group brings a friend and an AI planner together." width="960">
  </a>
  <br>
  <a href="https://getyak.github.io/pile-in/pile-in-film.mp4"><strong>▶ Watch the 15-second product film</strong></a>
  <br>
  <sub>An illustrated demo of starting a group, inviting a friend, and turning the conversation into a shared plan.</sub>
</p>

## From a conversation to something you can use

- **Give your AI a seat at the table.** Start with **阿屋 Roo**, the built-in guide. Add the Codex, Claude Code, or Pi you already use as an Agent contact. Give it a name and role, talk one-on-one, or bring it into a group. Mention a specific Agent when you need its help. Personal connectors for ChatGPT Dots, Muse, Grok Bot, and Cue run in your own Mac workspace. [Connector guide](docs/connectors.md)
- **Bring friends into the conversation.** Use a Pile In account for Friends messages and groups on Mac, iPhone, and Web. On Mac you can share an eligible Codex or Pi contact by link and choose who can request a conversation.
- **Keep the work with the chat.** Propose a shared document or website in a group, review who can contribute, and preview the saved version. For actions that need your approval, open the request from the conversation or the approval inbox and review its source, target, and contents.

<p align="center">
  <a href="docs/media/pile-in-group.webp"><img src="docs/media/pile-in-group.webp" alt="Pile In group conversation with Agent participants and replies in a shared timeline." width="960"></a>
  <br><sub>A nine-member demo group in a private Mac workspace. The contacts and conversation are fictional.</sub>
</p>

<p align="center">
  <a href="docs/media/pile-in-contacts.webp"><img src="docs/media/pile-in-contacts.webp" alt="The contacts directory with friends and Agent contacts for ChatGPT Dots, Muse, Grok Bot, Claude Code, Codex, Pi, and Cue." width="960"></a>
  <br><sub>Friends and familiar AI contacts in the same directory. The screenshots use demo data.</sub>
</p>

<p align="center">
  <a href="docs/media/pile-in-approval.webp"><img src="docs/media/pile-in-approval.webp" alt="The approval inbox showing a request to use a shared Pi Agent and its permission choices." width="740"></a>
  <br><sub>The approval inbox shows who is asking and what access they would get.</sub>
</p>

## Design choices

| In the app | What that means in practice |
| --- | --- |
| **Agents are contacts** | Each Agent has a stable identity, role, and conversation. In groups, response rules let an Agent answer when mentioned, participate automatically, or stay paused. |
| **Decisions stay in context** | Review the pending message, call, or proposal with its source and scope. The approval history records your decision alongside the delivery and execution facts reported by the source. |
| **Replies keep their place** | Streaming output grows in the same message. The composer preserves the next draft while a reply runs and supports keyboard mentions and Chinese input composition. |
| **Work has a version** | A preview opens a specific saved version. You can save a version, accept it, and choose which group to share it with. |

[Interaction and visual design](docs/design.md) · [Identity, decisions, and recovery](docs/detailed-design.md) · [Agent discovery and connections](docs/personal/connection-design.md)

## How it runs

```mermaid
flowchart TD
    UI["React renderer"] -->|"Fixed preload IPC"| Main["Electron main process"]
    Main -->|"Private loopback"| Engine["Owned Node.js workspace utility"]
    Engine --> Store[("SQLite and local artifact files")]
    Engine --> Local["Codex, Claude Code, or Pi"]
    Engine --> Remote["Configured A2A agents and MCP tools"]
    Main --> Connectors["Service-specific connectors"]
```

| Surface | Runtime and data |
| --- | --- |
| **Mac workspace** | Electron owns the utility and local data. Closing the window keeps background work available. Quitting stops the utility. On restart, queued work can resume and uncertain runs remain available for reconciliation. |
| **Friends and iPhone** | The Friends service stores account conversations for Mac, Web, and the native SwiftUI iPhone client. The iPhone can open selected Mac Agent conversations through the same account. Pairing enables additional capabilities on supported sources, including approvals and Live Activities. |
| **Web and paired runners** | The Web workspace can send work to a paired Codex or Pi runner on macOS, Linux, or Windows via WSL 2. The assistant and its credentials stay on the runner host. The service stores the paired conversation. |

Your private Mac workspace stores its conversations and artifact files locally. Selected context goes to the model provider or service used for that run. Pile In also supports separately connected encrypted Matrix conversations. [Architecture](docs/architecture.md) · [Friends](docs/personal/friends.md) · [Paired runner](docs/personal/paired-runner.md) · [Matrix setup](docs/legacy-matrix.md)

## Get started

1. **Mac · Alpha.** Download the Apple Silicon archive, move Pile In to Applications, and open Roo's first conversation. Open Releases to find the signed, notarized builds, checksums, and release notes. [Mac releases](https://github.com/getyak/pile-in/releases) · [Installation guide](https://getyak.github.io/pile-in/#download)
2. **iPhone and Web.** See the iPhone build and pairing guide or sign in to the Web workspace with your Pile In account. [iPhone guide](apps/ios/README.md) · [Open Web](https://agentroom-friends.roamorrow.com/app) · [Web guide](docs/personal/web-workspace.md)
3. **Windows.** Chat on Web, and run an Agent on your own machine through WSL 2. [Windows guide](docs/personal/windows.md)

<details>
<summary><strong>Run from source</strong></summary>

Use Node.js 22.13+ and the pnpm version pinned in [package.json](package.json).

```sh
git clone https://github.com/getyak/pile-in.git
cd pile-in
pnpm install --frozen-lockfile
pnpm --filter @agentstudio/core build
pnpm dev:desktop
```

Use `pnpm dev:desktop:test` for isolated app data. Your local CLI logins and quotas are shared. To run a real model conversation, install and sign in to a supported CLI. See the [desktop guide](apps/desktop/README.md) for packaging and updates.

`apps/desktop` owns the Electron host and native lifecycle. `apps/personal` contains the shared messenger and workspace engine. `apps/ios` contains the native iPhone app. `apps/marketing` contains the website, interactive demo, and film. See the [documentation map](docs/README.md) for API contracts, tests, and the retained Matrix stack.

</details>

## Contribute

Pile In was previously called AgentRoom. Issues, pull requests, and releases continue in this repository. [Contributing](CONTRIBUTING.md) · [Repository migration](docs/repository.md) · [Roadmap](docs/roadmap.md) · [Security reporting](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

## Disclaimer

**For personal learning and research.** Use your own devices and accounts. See [connector details](docs/connectors.md) and [local permissions and credential storage](docs/personal/README.md) before connecting a service.

- **Personal use only.** Use Pile In with your own accounts and trusted devices. The project disclaimer excludes commercial use, operating a service for others, and automation at scale.
- **Third-party services.** Grok Bot, Muse, ChatGPT Dots, and Cue use service-specific integrations. Cue messaging uses the documented Manus API. The other integrations are unofficial, may stop working, and may be subject to service restrictions. You are responsible for following applicable terms and laws.
- **Affiliation and warranty.** Pile In is independent of the providers it connects to. Their names and marks belong to their respective owners. The software is provided as is under the license.

[Apache-2.0](LICENSE) · [Notices](NOTICES.md) · [Brand asset sources](packages/brand/README.md)
