# Security Policy

See also: [Terms of Use](TERMS.md) · [Privacy Policy](PRIVACY.md) · [License](LICENSE)

## Reporting a vulnerability

Please do **not** open a public issue for security problems. Use GitHub's private
[**Report a vulnerability**](https://github.com/Majid-Ali-Watto/port-kill-cli/security/advisories/new) form
(Security tab of the repository). If that is unavailable, reach the author through
[majidev.netlify.app](https://majidev.netlify.app) and ask for a private channel.

Only the latest published version is supported; fixes ship as a new patch release on
[npm](https://www.npmjs.com/package/cross-port-kill).

## What `pk` does to stay safe

| Risk | Mitigation |
| :--- | :--- |
| Command injection | All tools (`lsof`, `ss`, `docker`, `taskkill`, …) run through `execFile` with an argument array. No shell is involved, and ports are validated as integers in 1–65535. |
| Terminal escape / log forging via process names | Control characters (including ESC, C1 codes and newlines) and bidi / zero-width / line-separator characters are replaced with spaces before names or error text are printed ([src/targets.js](src/targets.js)). |
| Windows current-directory command hijacking | Commands are launched from `System32` ([src/exec.js](src/exec.js)), so a `netstat.exe` or `docker.exe` in the working directory is not executed. |
| A process name posing as another PID | `ss` prints names unescaped, so a process could name itself `("x",pid=1234`. Each owner entry must match in full up to the end of the line, with a name no longer than the kernel allows; anything else is treated as "owner unknown" and never signalled ([src/listeners.js](src/listeners.js)). |
| Killing a recycled PID | Before signalling, and again before escalating to `SIGKILL`, `pk` confirms the PID still listens on the port it was found on ([src/kill.js](src/kill.js)). PIDs `0`, `1`, negative or non-integer values are refused outright, since `kill(0)` and negative PIDs would signal whole process groups. |
| Killing too much of the process tree | On Linux/macOS only the port holder is signalled by default; `--children` adds what runs under it and `--tree` its parent too ([src/tree.js](src/tree.js)). `pk` itself, the shells and programs it runs under (your terminal), and anything below them are never signalled. `--tree` lists the parents it would stop and asks first (`--yes` skips the question; with no terminal it refuses without `--yes`), and also leaves alone a parent that is `init`, a shell (login shells included), `sudo`, a desktop shell, a container daemon or a session manager (`systemd`, `launchd`, `sshd`, `tmux`, …). |
| Flag injection into `docker` | Container ids passed to `docker stop` / `docker kill` must be hex; anything else in `docker ps` output is ignored ([src/docker.js](src/docker.js)). |
| Stopping a container on another machine | Docker lookup runs only when the active context (`DOCKER_HOST` / `docker context`) is `unix://`, `npipe://` or a loopback `tcp://`; remote `tcp://` and `ssh://` daemons are ignored ([src/docker.js](src/docker.js)). |
| Losing data by killing too early | `SIGKILL` follows `SIGTERM` only after 3 seconds, and only for what is still running ([src/kill.js](src/kill.js)). |
| Reporting "port is free" without looking | If `lsof`/`ss` (Unix) is missing or times out, or `netstat` fails (Windows), `pk` exits with an error instead of listing nothing. Command output is read with a 64 MiB buffer so busy hosts are not silently truncated. Ports held by other users are reported as in use, and a port is checked again after its process was stopped ([src/listeners.js](src/listeners.js), [src/exec.js](src/exec.js)). |
| Breaking Docker networking | Ports published by containers are freed with `docker stop` / `docker kill`, never by killing Docker's proxy process. |
| Unprivileged use | `pk` never elevates. Another user's process needs `sudo` or Administrator, and the error message says so. |
| Unreviewed or rewritten history | `main` is a [protected branch](CONTRIBUTING.md#branch-protection): pull requests with passing CI on three operating systems, no force pushes, no deletion, linear history. |
| Unauthorized releases | `v*` tags are covered by a [tag ruleset](https://github.com/Majid-Ali-Watto/port-kill-cli/rules): only repository admins can create them, and none can be moved or deleted. Publishing also requires the tag to be on `main`. |
| Supply chain | Zero runtime dependencies. Releases are published from tags on `main` by [GitHub Actions](.github/workflows/publish.yml) with pinned action SHAs, read-only default permissions, npm trusted publishing (no stored npm token), and [provenance](https://docs.npmjs.com/generating-provenance-statements). |

## Known limitations

- Processes under the holder (`--children`) and the parent (`--tree`) come from one `ps` snapshot taken just before signalling and are not re-checked like the holder is, so a PID recycled within that window could be signalled.
- The protected-parent list is a fixed set of names, not a guarantee: `--tree` can still stop a parent you care about, such as an editor or desktop app, which is its purpose. Unsaved work in it is lost.
- Killing by PID can never be perfectly atomic. The re-check above shrinks the race to milliseconds but cannot remove it. When several ports are freed at once they share one port scan, started at most 100 ms before the check.
- The Windows `System32` lookup is untested on a real Windows machine.
- Windows always uses `taskkill /T /F` (the holder and everything under it, forced); there is no graceful step there, and `--children` is already implied. `--tree` is not available on Windows.
- Ranges are not capped: `pk 1-65535` frees everything you own that listens. Nothing outside your own user is touched without `sudo`/Administrator.
- The check after stopping a process happens once, right away: a supervisor that restarts it a second later goes unnoticed.
- Ports of other users are not seen on Linux when `ss` is missing and `lsof` is used instead.
- Releases use npm trusted publishing (OIDC): no npm token is stored anywhere, and only `publish.yml` in this repository can publish. Anyone who can push a release tag or change that workflow on `main` could still trigger a release.
- Branch protection does not apply to repository admins, so the owner's account is the trust anchor. Use a strong password and 2FA on it.
- On Unix, commands are found through your `PATH`; keep it free of untrusted directories.
