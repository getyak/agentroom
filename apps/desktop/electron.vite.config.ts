import { resolve } from "node:path";
import { copyFileSync, mkdirSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import { build as buildVite } from "vite";
import { isBuiltin } from "node:module";
import pkg from "./package.json";
import { desktopSource } from "../../dev/desktop-test-env.mjs";
import { writeFileSync } from "node:fs";

const buildInfo = (() => {
  try { return { ...desktopSource(resolve(__dirname, "../..")), browserWorkspace: 1 }; }
  catch { return { revision: "unknown-source", automation: 0, browserWorkspace: 0 }; }
})();
const sourceRevision = buildInfo.revision;
const federatedRuntimeFiles = ["agent-call-permissions.mjs", "friend-agent-roster.mjs", "agent-card-profile.mjs", "native-agent-card-portrait.mjs", "federated-agent-directory.mjs", "federated-agent-host.mjs", "federated-agent-utility.mjs", "caller-project-result.mjs", "pi-isolation.mjs", "federated-agent-artifacts.mjs", "federated-workspace-edits.mjs", "matrix-own-agent.mjs"];
const bundledRuntimeFiles = ["integration-sdks.mjs", "agent-card-portrait.mjs"];

const friendsRuntimeFiles = ["decisions.mjs", "decision-views.mjs", "friends-client.mjs", "friends-service.mjs", "friends-live-activities.mjs", "friends-managed-matrix.mjs", "friends-managed-web-reservations.mjs", "friends-groups.mjs", "friends-message-content.mjs", "friends-message-media.mjs", "friends-dining.mjs", "friends-agent-host.mjs", "friends-account.mjs", "friends-login-device.mjs", "friends-provider.mjs", "agent-card-host.mjs", "agent-card-sharing.mjs", "paired-runner-service.mjs", "mobile-companion.mjs", "mobile-run-live-activity.mjs", "workspace-agent-chats.mjs", "friends-mobile-sources.mjs", "owned-workspace-approval.mjs", "owned-workspace-relay.mjs", "owned-workspace-worker.mjs", "friends-mobile-push.mjs"];

// Main and preload are emitted as CommonJS (the package is not "type": "module"),
// which the sandboxed preload requires. The renderer is bundled locally and
// loaded with loadFile in production; it never loads remote code.
export default defineConfig({
  main: {
    // Also correct when Electron is started on the bundle file directly.
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __APP_REVISION__: JSON.stringify(sourceRevision),
      __AGENTROOM_FRIENDS_URL__: JSON.stringify(process.env.AGENTROOM_FRIENDS_URL?.trim() || ""),
      __AGENTROOM_MATRIX_DISCOVERY_ORIGIN__: JSON.stringify(process.env.AGENTROOM_MATRIX_DISCOVERY_ORIGIN?.trim() || ""),
      __AGENTROOM_WELCOME_ROOM_ID__: JSON.stringify(process.env.AGENTROOM_WELCOME_ROOM_ID || ""),
      __AGENTROOM_WELCOME_ROOM_VIA__: JSON.stringify(process.env.AGENTROOM_WELCOME_ROOM_VIA || ""),
    },
    plugins: [{
      name: "agentstudio-personal-runtime",
      buildStart() {
        this.addWatchFile(resolve(__dirname, "resources/icon.png"));
        for (const file of federatedRuntimeFiles) this.addWatchFile(resolve(__dirname, "../personal/server", file));
        for (const file of friendsRuntimeFiles) this.addWatchFile(resolve(__dirname, "../personal/server", file));
        this.addWatchFile(resolve(__dirname, "../personal/server/workspace-guide.mjs"));
        this.addWatchFile(resolve(__dirname, "../personal/server/guide-name.mjs"));
        this.addWatchFile(resolve(__dirname, "../personal/server/agent-workspaces.mjs"));
        this.addWatchFile(resolve(__dirname, "../personal/server/agent-execution-projects.mjs"));
        this.addWatchFile(resolve(__dirname, "../personal/server/cc-switch.mjs"));
        this.addWatchFile(resolve(__dirname, "../personal/server/contact-labels.mjs"));
        this.addWatchFile(resolve(__dirname, "../personal/server/contact-label-name.mjs"));
        for (const file of ["index.mjs", "acp-client.mjs", "acp-runtime.mjs", "acp-launch.mjs", "a2a-transport.mjs", "a2a-presence.mjs", "mcp-sdk.mjs", "assistant-inventory.mjs", "assistant-manager.mjs", "assistant-install.mjs", "roomie.mjs", "roomie-executor.mjs", "roomie-context.mjs", "agent-binding-identity.mjs", "project-resources.mjs", "playrooms.mjs", "group-sharing.mjs", "group-tools.mjs", "group-artifacts.mjs", "play-executor.mjs", "play-network.mjs", "runtime.mjs", "im-participation.mjs", "store.mjs", "chat-attachments.mjs", "vault.mjs", "local-agents.mjs", "integrations.mjs", "messenger.mjs", "contact-names.mjs", "agent-avatar.mjs", "unread.mjs", "group-avatar.mjs", "agent-profiles.mjs", "agent-info.mjs", "agent-onboarding.mjs", "agent-scheduler.mjs", "host-discovery.mjs", "tool-sessions.mjs", "agentroom-tool-proxy.mjs", "agentroom-pi-tools.mjs", "conversation-sessions.mjs", "conversation-pi.mjs", "conversation-codex.mjs", "codex-isolation.mjs", "group-routing.mjs", "agentroom-pi-receipt.mjs", "artifact-store.mjs", "artifact-tools.mjs", "creation-service.mjs", "collaboration-runtime.mjs", "artifact-api.mjs", "library-material-index.mjs", "material-api.mjs", "provider-approvals.mjs", "native-services.mjs", "remote-nodes.mjs", "desktop-sharing.mjs", "peer-avatars.mjs", "device-network.mjs", "mcp-access.mjs", "chat-tools.mjs", "nango.mjs"]) this.addWatchFile(resolve(__dirname, "../personal/server", file));
        for (const file of bundledRuntimeFiles) this.addWatchFile(resolve(__dirname, "../personal/server", file));
        this.addWatchFile(resolve(__dirname, "src/main/worker.mjs"));
      },
      async writeBundle({ dir }) {
        const mainOutput = dir || resolve(__dirname, "out/main");
        writeFileSync(resolve(mainOutput, "build-info.json"), JSON.stringify(buildInfo, null, 2));
        copyFileSync(resolve(__dirname, "resources/icon.png"), resolve(mainOutput, "app-icon.png"));
        const output = resolve(mainOutput, "personal");
        mkdirSync(output, { recursive: true });
        for (const file of federatedRuntimeFiles) copyFileSync(resolve(__dirname, "../personal/server", file), resolve(output, file));
        for (const file of friendsRuntimeFiles) copyFileSync(resolve(__dirname, "../personal/server", file), resolve(output, file));
        copyFileSync(resolve(__dirname, "../personal/server/workspace-guide.mjs"), resolve(output, "workspace-guide.mjs"));
        copyFileSync(resolve(__dirname, "../personal/server/guide-name.mjs"), resolve(output, "guide-name.mjs"));
        copyFileSync(resolve(__dirname, "../personal/server/agent-workspaces.mjs"), resolve(output, "agent-workspaces.mjs"));
        copyFileSync(resolve(__dirname, "../personal/server/agent-execution-projects.mjs"), resolve(output, "agent-execution-projects.mjs"));
        copyFileSync(resolve(__dirname, "../personal/server/cc-switch.mjs"), resolve(output, "cc-switch.mjs"));
        copyFileSync(resolve(__dirname, "../personal/server/contact-labels.mjs"), resolve(output, "contact-labels.mjs"));
        copyFileSync(resolve(__dirname, "../personal/server/contact-label-name.mjs"), resolve(output, "contact-label-name.mjs"));
        for (const file of ["index.mjs", "acp-client.mjs", "acp-runtime.mjs", "acp-launch.mjs", "a2a-transport.mjs", "a2a-presence.mjs", "mcp-sdk.mjs", "assistant-inventory.mjs", "assistant-manager.mjs", "assistant-install.mjs", "roomie.mjs", "roomie-executor.mjs", "roomie-context.mjs", "agent-binding-identity.mjs", "project-resources.mjs", "playrooms.mjs", "group-sharing.mjs", "group-tools.mjs", "group-artifacts.mjs", "play-executor.mjs", "play-network.mjs", "runtime.mjs", "im-participation.mjs", "store.mjs", "chat-attachments.mjs", "vault.mjs", "local-agents.mjs", "integrations.mjs", "messenger.mjs", "contact-names.mjs", "agent-avatar.mjs", "unread.mjs", "group-avatar.mjs", "agent-profiles.mjs", "agent-info.mjs", "agent-onboarding.mjs", "agent-scheduler.mjs", "host-discovery.mjs", "tool-sessions.mjs", "agentroom-tool-proxy.mjs", "agentroom-pi-tools.mjs", "conversation-sessions.mjs", "conversation-pi.mjs", "conversation-codex.mjs", "codex-isolation.mjs", "group-routing.mjs", "agentroom-pi-receipt.mjs", "artifact-store.mjs", "artifact-tools.mjs", "creation-service.mjs", "collaboration-runtime.mjs", "artifact-api.mjs", "library-material-index.mjs", "material-api.mjs", "provider-approvals.mjs", "native-services.mjs", "remote-nodes.mjs", "desktop-sharing.mjs", "peer-avatars.mjs", "device-network.mjs", "mcp-access.mjs", "chat-tools.mjs", "nango.mjs"]) copyFileSync(resolve(__dirname, "../personal/server", file), resolve(output, file));
        copyFileSync(resolve(__dirname, "src/main/worker.mjs"), resolve(output, "worker.mjs"));
        for (const file of bundledRuntimeFiles) await buildVite({
          configFile: false,
          publicDir: false,
          logLevel: "warn",
          resolve: { conditions: ["node", "import"] },
          build: {
            outDir: output,
            emptyOutDir: false,
            target: "node22",
            lib: {
              entry: resolve(__dirname, "../personal/server", file),
              formats: ["es"],
              fileName: () => file,
            },
            rollupOptions: { external: (name) => isBuiltin(name) },
          },
        });
      },
    }],
    // Brand images are imported with ?asset and copied into out/; don't leave them as a runtime require.
    build: { externalizeDeps: { exclude: ["@agentstudio/brand", "@agentstudio/personal"] } },
  },
  preload: {
    build: { isolatedEntries: true, rollupOptions: { input: {
      index: resolve(__dirname, "src/preload/index.ts"),
      personal: resolve(__dirname, "src/preload/personal.ts"),
      matrix: resolve(__dirname, "src/preload/matrix.ts"),
    } } },
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    plugins: [react()],
    // Dev server stays on loopback like the rest of the local stack.
    server: { host: "127.0.0.1" },
    build: {
      rollupOptions: { input: {
        legacy: resolve(__dirname, "src/renderer/index.html"),
        personal: resolve(__dirname, "src/renderer/personal/index.html"),
        matrix: resolve(__dirname, "src/renderer/matrix/index.html"),
        guest: resolve(__dirname, "src/renderer/guest/index.html"),
      } },
    },
  },
});
