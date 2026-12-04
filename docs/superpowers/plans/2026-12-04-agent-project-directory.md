# Agent Project Directory Implementation Plan

> **For agentic workers:** Use superpowers:test-driven-development and complete an independent branch review before merge.

**Goal:** Select the actual project working directory for local desktop Agent chats and provide an accurate project material entry for external contacts.

**Architecture:** Register execution directories through the owning Electron process and validate them using the personal utility's project registry. Store contact and conversation preferences separately from immutable run selections.

**Tech Stack:** Electron, React, Node.js, ACP, SQLite

**Spec:** [Agent 项目目录](../specs/2026-12-04-agent-project-directory-design.md)

## Execution

- [ ] Exercise preference inheritance, stale selections, and directory replacement in the personal API and execution tests.
- [ ] Add the host-owned native folder picker and verify its route and process ownership boundaries.
- [ ] Use the resolved project when dispatching CLI and ACP. Keep attachment staging inside app-owned data and key ACP session restoration by the selected project.
- [ ] Add the renderer directory controls and accurate project attachment entry. Verify host tests, renderer types, and repository gates.
