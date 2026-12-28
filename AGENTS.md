# Winnow

Desktop app (Electron, macOS and Windows) to cull Google Takeout, iCloud and folder photo exports before importing them into Immich with immich-go. The spec is [docs/specs/winnow.md](docs/specs/winnow.md). How to keep the user's files safe, and what blocks a PR in review, is in [CODING_STANDARDS.md](CODING_STANDARDS.md).

## Agent workflow

Agents working in this repo read these settings. Keep them current.

- **Base branch:** `main`
- **Verify:** `pnpm verify`
- **Mode:** `finish`
- **Reviewer:** `agent`

Verify is the command that must pass before a PR is ready. Mode `ready` means agents stop with a PR ready for a person to merge; `finish` means agents merge a PR themselves once checks and review pass. Reviewer is the name of the review bot installed on this repo, or `agent` when agents review the PRs.

Work is tracked in GitHub issues. Every open issue has one `type:` label and one `status:` label, and `gh label list` describes each. An issue can be started when it is `status:ready`, has no open "blocked by" issues, and does not carry `needs-human`.

## Tests that fail only in CI

A test that fails on one system only, or only now and then, counts as a bug in the app until its cause is known. Of the four such failures on Windows in the v1 build, three were one (#49, #53, #59). Find the cause before you raise a time limit or run the job again. To run a command several times on a CI runner, start the `Repeat` workflow on your branch. Don't commit a temporary workflow for it:

```bash
gh workflow run repeat.yml --ref <branch> -f command='pnpm exec vitest run src/main/scanner.test.ts' -f times=10
```
