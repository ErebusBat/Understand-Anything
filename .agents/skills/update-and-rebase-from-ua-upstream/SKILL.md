---
name: update-and-rebase-from-ua-upstream
description: Check how far the Understand-Anything fork is behind upstream/main, or rebase the checked-out feature branch and publish it to Gitea when asked to sync.
---

# Update the Understand-Anything fork

Confirm the current branch and remotes with `git status --short --branch` and
`git remote -v`. Expect `upstream` to point to Egonex-AI/Understand-Anything
and `origin` to the Gitea fork. Gitea mirrors pushes to GitHub.

Run `git fetch upstream`, then `git rev-list --left-right --count upstream/main...HEAD`.
Report the first count as behind and the second as ahead. For a status check,
stop here. If the fetch fails, report the failure and stop.

## Sync the feature branch

1. Confirm HEAD is on the intended feature branch. Preserve local edits and
   untracked files. Stop if tracked changes or another Git operation block
   the rebase.
2. Record the branch with `branch=$(git branch --show-current)` and the old
   tip with `old=$(git rev-parse HEAD)`. Run `git fetch origin`. If the branch
   exists on Gitea, record `expected=$(git rev-parse "origin/$branch")`.
   Inspect and incorporate any remote commits missing from the old tip before
   proceeding. Stop if their intent is unclear.
3. If behind, run `git rebase upstream/main`. Resolve clear conflicts while
   preserving both upstream and fork behavior, stage the resolved files and
   run `git rebase --continue`. Pause on ambiguous conflicts and report the
   affected files. Never skip a commit just to clear a conflict.
4. Verify `git merge-base --is-ancestor upstream/main HEAD` and inspect the
   rebased changes. After each rebase, run the Ruby regression tests by
   default from the repository root, even for a local-only update.

   ```sh
   pnpm --filter @understand-anything/core exec vitest run ruby
   pnpm test ruby
   python3 -m unittest discover -s tests/skill/understand -p 'test_ruby*.py'
   ```

   Report any skipped suite and why. Run other relevant checks as needed.
   Stop before pushing if any check fails or the user requested a local-only update.
5. Push with `git push origin HEAD` for a new branch or fast-forward.
   If the rebase rewrote published commits, use the reviewed Gitea tip
   as an explicit lease with
   `git push --force-with-lease="refs/heads/$branch:$expected" origin HEAD`.
   If rejected, fetch origin and inspect new work against the saved tip.
   Incorporate it and repeat verification before retrying with the reviewed
   tip. Stop if the remote moves again. Never use plain force.

Report the branch, old and new tips, final ahead/behind counts, checks and
push outcome. For a published update, verify the Gitea branch matches HEAD
with `git ls-remote origin "refs/heads/$branch"`.
