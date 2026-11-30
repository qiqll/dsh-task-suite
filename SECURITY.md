# Security policy

## Supported versions

Only the latest published version on npm (`dsh-task-suite@1.2.0` at the time of writing) receives fixes.

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private vulnerability reporting:

https://github.com/qiqll/dsh-task-suite/security/advisories/new

Please include:

- the plugin version (`npm ls -g dsh-task-suite` or the profile's `package.json`);
- the DSH version and platform (desktop / web);
- what the plugin did that it should not have done — especially anything that let a worker commit without a matching task ID or nonce, escaped the workspace directory, or weakened a test without being audited;
- a minimal reproduction if you have one.

You will get an acknowledgement within a few days. This is a single-maintainer side project, so please be patient; a fix may ship as a patch release rather than a coordinated disclosure.

## Scope

In scope:

- the acceptance gate in `lib/accept.js` / `lib/verifyflow.js` being bypassable in a way that marks a task `待验证` without the checks passing;
- path traversal or workspace escape in `lib/store.js` / `lib/filesnapshot.js`;
- the dashboard endpoint (`/dsh-task-suite/state`) leaking data across workspaces or sessions;
- the CLI executing untrusted input.

Out of scope:

- the plugin reading and writing the workspace you pointed it at — that is its job;
- the `shell` / `network` / `filesystem` warnings the market scanners report (documented in the README);
- vulnerabilities in DSH itself or in third-party plugins.
