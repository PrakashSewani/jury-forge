# First run: from a running stack to a first review

> Status: v0, see the [status note](README.md). The setup pages and the API they call are tested; **the whole sequence against a real GitHub App and a real
> provider has not yet been run end to end (WP 1-46)**. Where a screen belongs to GitHub, its exact wording is GitHub's and may differ from what is described here.

You need the [stack running](install.md) and a name whose DNS points at the host. Setup has two halves: **before the owner has claimed the instance** it happens on the host itself, on a loopback-only page; **after the
claim** it happens in the web app, at `https://<your name>/app/`.

## 1. Open setup

Setup is served on the host's loopback address, port 8080, and nowhere else. From the host itself open `http://127.0.0.1:8080/setup`. From your own computer, tunnel to it first:

```sh
ssh -L 8080:127.0.0.1:8080 you@your-host      # then open http://localhost:8080/setup
```

(A request with any other `Host` is refused, so the page cannot be reached by name or by IP over the network.)

Every form on the page asks for a **setup token**. Print one on the host:

```sh
cd deploy && ./jury-forge setup token
```

The token is shown once and valid for 24 hours; running the command again makes a new one and cancels the old. Five wrong guesses in fifteen minutes pause the forms for fifteen minutes. The token is read from the
terminal and sent in a request body: it is never a command-line argument and it is never logged.

## 2. Set the public origin

Either use the first form on the setup page ("Public origin": `https://review.example.com`), or on the host:

```sh
./jury-forge setup domain review.example.com          # asks for the token; add --front if TLS ends in front of Jury Forge
```

Caddy now asks Let's Encrypt for a certificate for that name. It needs DNS to point at the host and ports 80 and 443 to be open. `./jury-forge doctor` shows `tls` as a warning ("waiting for a certificate") until it is
issued, usually within a minute. (If you froze the origin with `PUBLIC_URL` at install, this step is already done.)

## 3. Create the GitHub App

On the setup page, "GitHub App": leave the organization empty to create the App under your own account, or enter an organization you own. **Continue to GitHub**: GitHub shows the App it is about to create (its name, its
webhook address on your origin) and asks you to confirm. Jury Forge asks for exactly these:

- **Permissions:** Checks (read and write), Contents (read), Issues (read and write), Pull requests (read and write), Metadata (read).
- **Events:** Check run, Issue comment, Pull request, Pull request review comment.
- **Webhook:** your origin's `/api/webhooks/github`, with SSL verification on, signed with a secret that is generated for you and stored sealed.

Confirm, and GitHub sends you back; Jury Forge stores the App's credentials sealed under `secrets/master_key`. **Then install the App** on the account or organization whose pull requests it may review, and choose the repositories
(all, or selected). (A pull request in a repository the App is not installed on cannot be reviewed.)

## 4. Claim the instance

Still on the setup page, "Sign in and claim": **Sign in with GitHub**. GitHub sends you to your public origin to confirm. **The GitHub account you sign in with becomes the owner**, the only account that can sign in or change
anything here. Choose it deliberately: it is not changed by a form, and there is no second owner in this version. After you confirm, you land in the web app, signed in.

## 5. Finish setup in the app

At `https://<your name>/app/`, the **Setup** page is a checklist with what is done, what is next, and what is waiting:

1. **Choose where Jury Forge is installed.** It lists the installations of your App; pick one. (If it lists none, install the App on GitHub first, then reload.)
2. **Check that GitHub can reach this instance.** **Send a test event**; GitHub delivers a signed `ping` to your webhook and the step turns done. If it does not, see [troubleshooting](troubleshooting.md#github-does-not-deliver).
3. **Add a model provider.** On **Providers**, choose the kind, give it a name, paste the API key (it is stored sealed and is never shown again), and add it; Jury Forge asks the provider for its list of models straight away.
   Adding a provider, replacing its key, and removing it ask you to **confirm with GitHub again** if you have not signed in within the last few minutes. A local model server needs an address (and perhaps no key); it is reached from the
   `worker` container, so see [the note on local servers](security-notes.md#local-model-servers).
4. **Choose the reviewer's model.** On **Reviewer**, pick a model from the catalog (only models a provider lists can be chosen), optionally add instructions, and **Set up the reviewer**. Then **Run the check**: a few short test
   prompts (no code from your repositories) tell Jury Forge how to talk to that model. The reviewer can run once the page says **Ready**.

When all four steps are done the checklist says setup is complete.

## 6. Try it without posting anything

On **Reviewer**, **Try on a pull request**: enter a repository the App is installed on (`owner/name`) and a pull request number. The real reviewer reads the pull request and the page shows what it **would** say.
**Nothing is posted to GitHub and no finding is kept.** If it cannot run, the page says why in words (for example, the model has not passed its check yet).

## 7. Ask for a real review

In the GitHub pull request, **add the label `jury:pr-review`**. (The label must exist in the repository: GitHub offers to create it the first time you type its name. A pull request opening does not start a review; the label does.)
Only someone with **write access** to the repository can ask for a review this way. Within seconds Jury Forge:

- creates a **Check Run** named *Jury Forge* on the pull request's head commit, and updates it as it works (queued, reviewing, publishing, then done or failed);
- posts **one review** with inline comments on the lines it found problems on (never an approval, never a request for changes), whose first line says how much of the change it read;
- keeps a **session** for the pull request, which you can open in the web app under **Sessions**.

The review's first line is the honest summary: *No issues found* means it read everything and found nothing; *Partial coverage: reviewed 3 of 30 changed files* means it did not read the rest and says which.
It is a second reader, not a gate: it does not block a merge.

Continue with [everyday use](everyday-use.md).
