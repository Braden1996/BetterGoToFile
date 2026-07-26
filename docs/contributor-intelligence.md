# Contributor intelligence

Better Go To File uses local Git history to answer three related questions in VS Code and Cursor:

1. Which contributors work in areas similar to the selected contributor?
2. Who has the strongest recent and durable evidence for a file?
3. Which current files are most strongly associated with a contributor?

The same model also supplies a bounded repository prior to the main file picker. It is deliberately
secondary to textual intent: the scorer scales and caps this prior when the lexical winner is
clear. See [Search ranking and performance](scoring.md) for how that prior combines with the other
ranking signals.

Contributor intelligence is currently a VS Code/Cursor adapter feature. Neovim shares the lexical
engine, frecency, query learning, active/open-file context, and Git tracking classifications, but
does not build the contributor relationship graph.

## Commands

| Command                                         | What it shows                                                                                                                       |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `Better Go To File: Contributor Relationships`  | A workspace table of canonical contributors, relationship components, activity, focus, shared areas, and history counts.            |
| `Better Go To File: File Experts`               | Contributors with the strongest recent and durable lineage evidence for the active file. Choosing one continues to their file list. |
| `Better Go To File: Search Contributor's Files` | Canonical contributors followed by a filterable, relevance-ordered snapshot of their current indexed files.                         |

The relationship view initially uses the contributor identified by the repository's effective
`user.name` and `user.email`. Its contributor selector can inspect the graph from another person's
perspective. The two picker commands publish one immutable item snapshot; background history work
cannot reorder it while it is open.

## Building the history model

For each Git repository, the extension reads at most the most recent 20,000 non-merge commits from
the last 365 days. The history command uses:

- `--use-mailmap`, so the repository's `.mailmap` rules are applied first;
- `--no-merges`, so merge-only authorship does not create contributor evidence;
- `--find-renames`, so renamed files retain a stable lineage where Git can detect it;
- author name, author email, author timestamp, subject, and `--numstat` file changes.

Collection is also bounded to 250,000 path records. A commit with more than 512 relevant files is
excluded from graph scoring, and the parser itself refuses unbounded per-commit input.

Only paths that can be reconciled with the current tracked-file set contribute to navigation and
search priors. Renames are mapped to their current path. Deleted historical files therefore do not
appear in contributor-file navigation.

### Commit evidence

Each usable file change contributes both an area signal and a file-lineage signal. Its weight
combines:

- logarithmically bounded added/deleted line magnitude;
- a penalty for commits that touch many files;
- penalties for mechanically worded, rename-only, generated-heavy, tiny-wide, or
  package-spanning changes;
- time decay.

Generated/build/vendor paths, lock files, minified files, and snapshots contribute to the noise
estimate. They are not blindly treated as normal feature work.

The model keeps two time horizons:

| Signal       | Fast half-life | Slow half-life |
| ------------ | -------------: | -------------: |
| Area overlap |        30 days |       365 days |
| File lineage |        14 days |       120 days |

Fast weights react to recent work. Slow weights preserve durable expertise.

### Areas and package scope

A file contributes to a chain of directory areas bounded by its nearest package root; without a
package root, the top-level directory is the scope. Allocation favors areas near the file and
discounts broad subtrees. The allocations for one file are normalized, so a leaf feature directory
receives more evidence than a repository-wide ancestor.

After aggregation, common areas are discounted with an inverse-contributor-frequency term.
Contributor broadness combines the entropy of the contributor's area distribution with their
noise-weighted history. This prevents ubiquitous shared roots and repo-wide mechanical work from
making everyone look closely related.

The exact area allocation and main-picker prior are documented in
[Search ranking and performance](scoring.md#lexical-confidence-and-repository-priors).

## Relationship score

Relationships compare the selected contributor's weighted area vectors with every other canonical
contributor:

```text
similarity = 0.7 × fast cosine similarity + 0.3 × slow cosine similarity
relationship = similarity × activity factor × focus factor
```

The activity factor is:

- `1` for a contributor active within 30 days;
- cosine-decayed between 30 and 120 days;
- `0` at 120 days or older.

The focus factor is `1 / (1 + broadness)`. It softly discounts contributors whose history is
spread uniformly across many areas or dominated by noisy work.

The relationship view exposes the fast overlap, slow overlap, activity factor, focus factor,
shared-area count, file/commit counts, recent commits, last activity, and representative shared
areas. These are similarity signals, not an ownership declaration or an organizational reporting
relationship.

For main-picker ranking, the current contributor's profile incorporates at most ten related
contributors. Related area weights are blended at `0.35 × relationship score`; related file
lineage is blended at `1.0 × relationship score`. The resulting contributor prior remains subject
to the lexical confidence gate described in [Scoring](scoring.md).

## File experts

`File Experts` resolves the active file to its current lineage and scores every contributor with
evidence on that lineage:

```text
raw expertise = (1.4 × recent file weight + durable file weight)
                × (1 - 0.25 × contributor broadness)
```

Scores are normalized against the strongest expert for that file and displayed with commit, file,
and activity evidence. A contributor with no surviving lineage evidence is not shown. This is
historical touch evidence; it does not prove present ownership, availability, or review authority.

Selecting an expert opens the same contributor-file picker used by
`Search Contributor's Files`.

## Contributor-file navigation

Contributor files combine the contributor's fast and slow lineage weights:

```text
raw relevance = 1.4 × recent file weight + durable file weight
```

The command keeps at most 5,000 strongest current lineages, normalizes them against the
contributor's strongest file, and intersects them with the current workspace index. It then
publishes that ordered list once and lets VS Code/Cursor filter the frozen snapshot locally.

Selecting a file records a normal explicit open and query-selection event, so it can influence
future searches without changing the list that is already visible.

## Collapsing duplicate contributor signatures

Git history frequently contains multiple signatures for one person: a normal work address, a
GitHub no-reply address, an enterprise-managed username, or an address with an organization
suffix. Better Go To File canonicalizes these before building vectors and navigation lists.

The process is intentionally conservative:

1. **Git mailmap first.** `git log --use-mailmap` applies repository-owned canonicalization.
2. **Exact normalized email.** Email is lowercased and becomes the primary raw identity key, so
   name variants attached to the same address collapse naturally.
3. **GitHub numeric account ID.** Addresses such as
   `123456+username@users.noreply.github.com` sharing the same numeric ID collapse.
4. **Validated plus aliases.** A non-no-reply `person+example@example.org` signature can join
   `person@example.org` only when the base address exists, the suffix matches the organization
   label inferred from the domain, and the normalized display name agrees with the same person.
5. **Generated GitHub/enterprise identities.** A no-reply username may join an ordinary identity
   through a verified person stem, enterprise shortcode, or exact display-name anchor.

The last step is one-to-one in both directions. A generated account must identify exactly one
ordinary anchor, and an ordinary anchor must not be claimed by multiple generated accounts.
Ambiguous names or accounts remain separate instead of becoming a transitive bridge between
different people.

The canonical display identity prefers a normal address over a plus or no-reply address and a
human-looking name over an email-like, underscore-heavy, or unknown name. Touch frequency is used
only as a later deterministic tie-breaker.

### Bots

Contributors whose name or email contains common automation markers such as `dependabot`,
`renovate`, `github-actions`, `semantic-release`, `buildkite`, `circleci`, or `bot` are omitted.
The exception is a matching configured current contributor, which is retained so the extension
does not silently discard the user's own explicitly configured identity.

## Privacy, storage, and refresh

All analysis is local:

- Git commands run against the repository on the machine.
- Better Go To File does not send repository paths, file contents, Git identities, history,
  queries, or learned preferences to a Better Go To File service.
- Contributor snapshots are written under the editor's extension storage. The per-repository
  cache filename is derived from a hash of the repository root.

The cache contains derived weights and relationship/navigation state as well as canonical
contributor names, emails, and current paths. It should therefore be treated as local developer
state, not as anonymized data.

Contributor work is not on the picker-critical startup path. After the workspace index, frecency,
and Git classifications are ready, the extension waits briefly before restoring contributor
state. A cold history rebuild is separately delayed and coalesced.

A cached model is reusable only when its schema version, checked-out HEAD, Git index stamp, and
configured contributor match. Models are considered fresh for 24 hours. HEAD/ref changes trigger
a debounced check and a forced rebuild; stale models can be restored for responsiveness and then
replaced in the background.

Automatic warming and freshness refreshes are controlled by:

```json
{
  "betterGoToFile.contributorRelationships.backgroundRefresh": true
}
```

Setting this to `false` stops automatic background warming and scheduled refreshes. It does not
erase cached data or disable the contributor commands; invoking a contributor feature can still
load the model on demand. See [Configuration](configuration.md#vs-code-and-cursor-settings).

## Limitations

- Contributor intelligence is currently available only in VS Code/Cursor.
- The model uses commit authors, not committers, co-author trailers, review assignments, or code
  owners. Merge commits are excluded.
- History is limited to one year, 20,000 commits, and 250,000 path records. Shallow clones and
  truncated local history reduce the available evidence.
- Git rename detection is heuristic. A rewrite that Git cannot relate to its previous path starts
  a new lineage.
- Only current indexed files can be opened from contributor navigation.
- Missing or mismatched `user.name`/`user.email` prevents automatic selection of the current
  contributor and disables that contributor's main-picker profile.
- Signature inference favors false negatives over false merges. Two rows may remain separate when
  evidence is ambiguous; repository `.mailmap` entries are the authoritative remedy.
- Scores describe historical overlap and touches. They are not proof of ownership, expertise,
  team membership, or responsibility.

## Troubleshooting

### The current contributor is unresolved

Check the effective identity in the repository:

```sh
git config --get-regexp '^user\.(name|email)$'
```

The extension prefers an exact email match and falls back to a display-name match only when that
name resolves to one canonical identity. Configure the correct repository/global Git identity or
add an appropriate `.mailmap` entry. The Contributor Relationships view can still select another
known contributor manually.

### One person still appears more than once

Use `.mailmap` when possible; it is applied before the extension's heuristics. Verify that the
signatures have a strong, unambiguous link—shared display names alone are deliberately
insufficient when several ordinary identities could match.

After history or identity metadata changes, the contributor model rebuilds when checked-out
history changes or its freshness window expires. `Better Go To File: Reindex Now` rebuilds the
workspace file index; it is not a force-refresh command for contributor history.

### No contributors or experts appear

Confirm that:

- the workspace is a local Git repository;
- the clone contains useful author history from the last year;
- the active file is tracked and part of the current workspace index;
- the relevant commits are not only merges, extremely broad commits, or bot-authored work.

`Better Go To File: Index Health` shows whether contributor state is loaded and whether the current
identity resolved. The `Better Go To File` output channel records cache restoration, history-load,
build, and refresh failures.

For the rest of the product, return to the [README](../README.md), see all
[settings and commands](configuration.md), or inspect the full
[search scoring model](scoring.md).
