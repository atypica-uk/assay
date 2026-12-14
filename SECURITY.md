# Security

Assay reviews repositories it does not control. Treat pull-request content,
repository files, model output and GitHub responses as untrusted input.

Report a suspected vulnerability through GitHub's private security advisories
for this repository. Do not open a public issue with vulnerability details.

The review agent is intended to run without credentials in an isolated
container. Credentials belong to the host-side runner and the brokered tools.
Today the Foundry engine runs embedded, which is not a credential or OS
sandbox; see [`docs/security.md`](docs/security.md) for the limitations and
[`docs/threat-model.md`](docs/threat-model.md) for the control matrix.

If you find a path that exposes a token, a credential file, a way for
pull-request content to cause a GitHub write, or host access to the agent, treat
it as security-sensitive.
