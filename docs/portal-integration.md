# RedQueen and the portal

Start with [the MCP client](../src/clain.js), [redemption notices](../src/redemption-notices.js), [unit keys](../src/unitkeys.js) and [private quota checks](../src/member-quota.js). [Issue processing](../src/issues.js) and [rotation reconciliation](../src/rotation.js) are separate from resource accounting.

- WhiteQueen owns Slurm operations. RedQueen reports redemptions and requests verification through the configured local peer. Preserve the distinction between resource changes and notification delivery.
- Validate unit and key identity before applying increases. Never lower, disable or delete a key automatically. Preserve spending history and escalate ambiguous results.
- The private /查询额度 command checks the sender against local identity bindings and current portal membership. Only expose the caller's authorized units. Keep key material, account balances and unrelated cluster information out of shared replies.
- Configure the portal repository and active base branch on the host. Keep the environment file, identity mappings, message receipts, job state, OAuth tokens, mail credentials and development workspaces out of Git.

## Verification

Use Node.js 24, npm ci and npm test. Tests use fixtures and do not require production credentials. Use a separate Feishu app for integration testing. Back up runtime state separately before a release.
