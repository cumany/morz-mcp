# Security

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories:

https://github.com/cumany/morz-mcp/security/advisories/new

Do not open a public issue for a vulnerability, and do not include real note contents,
vault paths or other private data in a report. A minimal reproducer with invented notes is
enough.

## Threat model

`morz-mcp` is a local stdio process. It:

- does not open a network port, make outbound requests, or send telemetry;
- has no accounts or API keys;
- reads and writes only inside the vault passed with `--vault`, `MORZ_VAULT`, or the Morz
  desktop manifest;
- rejects absolute paths, drive letters, UNC paths, `..` and NUL bytes;
- soft-deletes to `.trash` and never hard-deletes;
- supports `expectedMtime` so a write is refused when the file changed after it was read.

The MCP client that launches the process is part of the trust boundary. This server does not
add authentication or per-tool confirmation prompts.

## Scope

The Morz application itself is proprietary and is not covered by this repository. Report
application issues at https://github.com/cumany/Morz/issues.
