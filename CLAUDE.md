# callbard

callbard is an open-source Matrix bot that joins a room's call (Element Call / MatrixRTC) in end-to-end encrypted rooms and plays YouTube music into it. Keep docs, defaults and code general, never tied to one person's setup.

- Use **pnpm** for everything (`pnpm add`, `pnpm exec`, `pnpm dlx`). Scripts are in `package.json`.
- `pnpm test`, `pnpm typecheck` and `pnpm lint` must pass.

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
