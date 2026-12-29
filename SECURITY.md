# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub Private Vulnerability Reporting / Security Advisories for `jaxver/pi-agent-ops`:

https://github.com/jaxver/pi-agent-ops/security/advisories/new

Do not open a public issue for security reports.

## Scope Notes

`pi-bg-jobs` executes agent-supplied shell commands detached with the host user's permissions and writes their combined output to temporary logfiles (mode `0600`). Treat prompts, rules, and commands run through these extensions as trusted to the same degree as the host shell.
