# Shared Agent Capabilities Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development for the steps below.

**Goal:** A source-side Agent share covers its normal capabilities on both devices and verified Friends accounts after one explicit approval.

**Architecture:** Persist a recipient-bound share and verify it at the origin before dispatch. Run shared requests through the normal source worker and tool broker with a dedicated conversation scope. Preserve permissions attached to specific data and actions.

**Tech Stack:** Electron, React, Node.js, SQLite and existing device and Friends transports.

## Verification

- [x] Pin the shared tool catalog and foreign conversation boundaries through source-worker regression tests.
- [x] Verify scoped device invitations, replay, and revocation alongside older invitations.
- [x] Verify recipient-bound Friends grants, group membership changes, and source execution.
- [x] Verify shared local CLI, ACP, and source connections without copying provider credentials.
- [x] Run affected server suites, type checking, and independent review before delivery.
