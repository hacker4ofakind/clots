---
name: simplify
description: Use after writing or changing code, before it is committed or its pull request is opened, or when the user asks to simplify, clean up or tidy a change. It looks over only what changed, for code that repeats what the project already has, does more than is needed or sits in the wrong place, and fixes it without changing what the code does. Not a search for bugs or security problems.
---

# Simplify a change

Make the change smaller and plainer while it does exactly the same. The change is what you work on, not the code around it.

## 1. Find the change

- In a worktree: `git diff origin/<default branch>...HEAD`, and `git diff HEAD` for what is not committed. New files that are not tracked yet are in `git status --short`.
- For a pull request: `gh pr diff`.
- Leave out lockfiles, generated files, snapshots and anything vendored.

Read each changed file whole, not only the lines in the diff: what could be reused is often a few lines away. If a main session asked for a look only, or you cannot write here, report what you would change and stop after step 3.

## 2. Look for these

**Already there.** Search the project before you believe a helper is new: by what it does, by the types it takes and by the words in its error messages. A second date formatter, a second retry loop, a constant written out again, a function in a library that is already a dependency.

**More than is needed.**
- An option, parameter or setting nobody passes, a generic with one use, an interface with one implementation and no reason given.
- A wrapper that only calls what it wraps. A variable used once whose name says no more than its value.
- A check for what the types or the caller already rule out; a `catch` that hides an error or throws the same one again.
- State that could be worked out from other state, and the code that keeps the two the same.
- Comments that say what the next line says. Keep those that say why.

**Wasted work.** The same query or file read in a loop, things awaited in turn that do not depend on each other, a whole list loaded for one of its items. Only where it is plain from the code; do not tune what nobody has measured.

**In the wrong place.** A special case in shared code for one caller, a fix in each caller of what one function gets wrong, a rule of the business in a component that draws. Move it if the move makes the change smaller or the next one easier; otherwise only mention it.

## 3. Decide

For each thing found, ask whether a person reading the file for the first time would be helped. Leave alone:

- what differs from your taste only: naming, order, another style that is as clear;
- two pieces of code that look alike but change for different reasons;
- a check at an edge of the system, where input comes from people, files or the network;
- code the change did not touch. Name it in your report if it matters.

Fewer lines is not the aim. A dense line that has to be worked out is worse than three plain ones.

## 4. Fix and prove it

1. Run the tests that cover the change first, so that you know they pass.
2. Make one kind of fix at a time. Follow the project's own guidance (`AGENTS.md`, `CLAUDE.md`) and the style of the file.
3. Run the same tests again, with the type check and lint. If something fails that passed before, the fix changed behaviour: undo it.
4. Where no test covers what you would rewrite, take only the steps that cannot change behaviour, or say that it is not covered.

Do not change what users, other services or saved data see: names in an API, error texts, formats, stored values.

## 5. Report

Say what you changed and why in a line each, what you left on purpose, and which checks ran. If nothing was worth changing, say that: it is a good result, not a failure to look.
