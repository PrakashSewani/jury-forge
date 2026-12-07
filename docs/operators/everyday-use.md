# Everyday use

> Status: v0, see the [status note](README.md).

## Asking for a review

Add the label **`jury:pr-review`** to a pull request in a repository the App is installed on. You need write access to the repository; a label added by someone without it is refused and recorded, and nothing starts.

- **To review a new commit after a push,** remove the label and add it again. A push stops a review that is running for the old commit (its Check Run ends *cancelled*), and starts nothing by itself.
- **To review the same commit again,** use the **PR review** button on the *Jury Forge* Check Run (the button appears when the Check Run has finished), or remove and re-add the label.
- A pull request from a fork is reviewed too; its text is treated as outside content, like every pull request's.

## What a review is

Jury Forge posts **one review** per request: a summary whose **first line says how much it read** and inline comments on the lines it found problems on. It is always a plain comment review: never an approval, never *request changes*, and
the Check Run it keeps ends *neutral*, so it never blocks a merge. Each inline comment has a severity (critical, high, medium, low), a plain explanation, **the exact code that supports it** (in a collapsed *Evidence* block), the
reviewer, and its confidence. A comment appears only if the line and the quoted code are really in the change: a finding the model could not back with the code is dropped, not posted.

Things that look odd but are intended:

- A review that **says *Partial coverage*** read only part of the change (it was too big for the model's window, or the rest was a binary, a generated file, or a lockfile) and lists what it did not read. It never says *No issues found* without saying *in the reviewed files*.
- Findings you **already dismissed or marked wrong** on that pull request are held back, and the review says how many.
- At most **50** inline comments are posted; the rest are listed in the summary, most important first.

## The conversation

Anyone who is the pull request's author, or a member, owner, or collaborator of the repository, can **reply in a finding's thread**, or mention the App (`@<your app's name>`) in a comment on the pull request, and Jury Forge answers.
The reviewer that raised a finding answers replies to it, after about 30 seconds (a burst of replies is answered once). It will say whether it stands by the finding, concedes, or needs to know more, and **it never resolves a thread
or changes the review**: when it concedes it asks *you* to resolve the conversation. Comments from bots, from the App itself, and from people without that access are kept as context and never answered.

There are fixed limits: **6 agent replies in a thread**, **40 turns per version of a pull request**, and **10 replies an hour for one person**. At a limit it posts a single hand-off message and stops. They are not settings.

**Resolving:** click *Resolve conversation* on GitHub when you agree. Jury Forge reads that back (at the next turn, or within about ten minutes) and marks the finding resolved; unresolving it reopens it.

## The web app

Sign in at `https://<your name>/app/` with the GitHub account that owns the instance.

| Page | Use it to |
| ---- | --------- |
| **Overview** | See whether setup is finished. |
| **Sessions** | List the pull requests Jury Forge has been asked about (filter by state or repository), and open one: the timeline of its reviews and replies, what was and was not read, the tokens, and every finding with its evidence. |
| **Setup** | The checklist from the [first run](first-run.md). |
| **Providers** | Add a provider, verify it, refresh its models, replace or remove its key. A provider's **Models** page lists each model's context, output limit, and price (*cost unknown* where the provider did not say). |
| **Reviewer** | Choose the reviewer's model and instructions, run the model's capability check, and **try the reviewer on a pull request without posting anything**. |
| **Settings** | How long raw data (stored diffs, the model's requests and responses) is kept, 1 to 365 days, 30 by default. |

The command palette (**Ctrl K**, or **Cmd K**) jumps to any page.

### Findings: tell it when it is right or wrong

On each finding in a session, **Helpful**, **Wrong**, **Fixed**, and **Duplicate** are one click each; you can change your mind. **Wrong** is the one that matters: that finding is not raised again at the same place on the same
pull request. The others are recorded for you and for later tuning. A verdict never changes a finding's status or resolves a thread.

### Changing the reviewer

A change to the model or the instructions on **Reviewer** is saved as a **new version**; the old one is kept, so a past review always names the version that ran. Instructions are added to the reviewer's prompt after its fixed rules
and **cannot loosen them** (they cannot, for example, tell it to ignore security issues or to approve). A new model must pass its **capability check** before the reviewer can use it.

## Cost

Jury Forge shows the tokens each review used. It does **not** turn tokens into money yet: the cost line reads *cost not calculated*. Your provider's own usage page is the bill.
