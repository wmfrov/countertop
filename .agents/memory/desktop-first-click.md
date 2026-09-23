---
name: Desktop first-click confirmation
description: User-confirmed native behavior that cannot be verified in the Linux workspace.
---

The user confirmed on 2026-09-23 that the native first-click fix works in their rebuilt macOS desktop app.

**Why:** Linux-side checks could validate packaging changes but could not establish inactive-window click delivery. This confirmation supplies the missing real-device evidence.

**How to apply:** Preserve native click-through rather than introducing focus-triggered increments. This confirmation applies to the tested build, not to future Pake or macOS upgrades automatically.