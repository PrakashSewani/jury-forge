# Running Jury Forge: operator guide

> **Status: v0, written for the MVP (WP 1-47, 2026-12-07).** Everything here is taken from the code and the commands as they are. The install
> path is exercised by CI on every pull request (`scripts/compose-smoke-test.sh`, on amd64 and arm64). **What has not been done yet is a run, start
> to finish, on a clean machine with a real GitHub App and a real model provider** (that is the owner's WP 1-46); any step that only such a run can
> confirm is marked **(not yet confirmed on a real run)**. If this guide and the program disagree, the program is right: please say so.

Jury Forge reviews the pull requests you ask it to review, on infrastructure you control. It talks to two kinds of outside service, and only these: **GitHub**
(to read a pull request and post a review) and **the model provider you configure** (to ask a model about the code). There is no telemetry and no central service.

## The path, in order

| Step | Guide | What you do | About |
| ---- | ----- | ----------- | ----- |
| 1 | [Install](install.md) | Put the stack on a Linux host with Docker, create its secrets, start it | 5 minutes |
| 2 | [First run](first-run.md) | Point a name at it, create the GitHub App, claim the instance, add a provider, choose the reviewer's model, ask for a first review | 10 to 15 minutes |
| 3 | [Everyday use](everyday-use.md) | Ask for reviews, read them, reply, give feedback, change the reviewer, read the sessions | |
| 4 | [Troubleshooting](troubleshooting.md) | A symptom, what it means, what to do | when needed |
| 5 | [`doctor` reference](doctor.md) | Every check `jury-forge doctor` makes, what each result means, and the fix | when needed |
| 6 | [Security notes](security-notes.md) | What leaves your perimeter, what is stored and how, who can do what, what to protect and back up | read once |

The upgrade and backup procedures are in [Install](install.md#upgrade) and [Install](install.md#back-up-and-restore).

## What you need

- A Linux host with Docker Engine 24 or newer and Docker Compose v2 (Ubuntu 24.04 LTS, amd64 or arm64, is the tested one). Rootless Docker and user-namespace remapping are not supported yet.
- A name (for example `review.example.com`) whose DNS points at the host, with ports **80 and 443** open to the internet, so that GitHub can send webhooks and a certificate can be issued. If a tunnel or a
  load balancer in front of the host holds the certificate instead, see [TLS in front](install.md#tls-in-front-of-jury-forge).
- A GitHub account or organization that will own a GitHub App (the setup creates it for you).
- An API key for a model provider (OpenAI, Anthropic, OpenRouter, Command Code, or any OpenAI-compatible server), or a model server on your own network (Ollama, vLLM, LM Studio). A local server may need no key.
- Outbound HTTPS from the host's containers to `github.com`, `api.github.com`, and your provider.

## What it does today, and what it does not

**Does:** reviews a pull request with one reviewer (*Correctness*) on a model you choose, posts one review with inline comments (never an approval), keeps a conversation on each finding (replies are answered by the
same reviewer, within fixed limits), takes your verdict on each finding (helpful, wrong, fixed, duplicate), and shows the sessions, findings, and what was and was not reviewed in a web app at `https://<your name>/app/`.

**Does not yet** (so you are not surprised):

- **One reviewer.** The three-reviewer jury, a chair that settles disagreements, and the verified-fixed recheck are v1.
- **A review starts only when asked:** add the label `jury:pr-review` to a pull request. A pull request opening does not start one, and there is no automatic review yet.
- **No cancel by removing the label,** and a session is not archived when its pull request closes or merges (a push, and a pull request closed while a review runs, are handled).
- **One owner.** Only the GitHub account that claimed the instance can sign in and change anything. There are no other roles yet.
- **No `jury-forge upgrade`, `backup`, or `restore` command yet:** the procedures below are manual. **No signed release images yet:** the images are built from a checkout.
- **Only GitHub.com** (and the App you create there). GitHub Enterprise Server, GitLab, and Gitea are later.

If something you rely on is in this list, plan around it. The full account of what is built and what is open is in
[`docs/delivery/status.md`](../delivery/status.md) and [`docs/analysis/open-questions.md`](../analysis/open-questions.md).
