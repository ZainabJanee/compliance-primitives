# compliance-cli

`tools/compliance-cli` wraps the common `stellar contract invoke` operations for the
allowlist, denylist, jurisdiction, freeze, and pause admin flows.

Copy `tools/compliance-cli.env.example` to `compliance-cli.env` and fill in the
deployed contract IDs and local Stellar identity:

```env
ALLOWLIST_CONTRACT_ID=C...
DENYLIST_CONTRACT_ID=C...
JURISDICTION_CONTRACT_ID=C...
CIRCUIT_BREAKER_CONTRACT_ID=C...
STELLAR_NETWORK=testnet
STELLAR_SOURCE=my-testnet-key
STELLAR_ADMIN=G...
```

Examples:

```sh
node tools/compliance-cli allowlist add GUSER
node tools/compliance-cli allowlist remove GUSER
node tools/compliance-cli denylist add GUSER
node tools/compliance-cli jurisdiction set GUSER US
node tools/compliance-cli jurisdiction remove GUSER US
node tools/compliance-cli freeze freeze GUSER --contract allowlist
node tools/compliance-cli freeze unfreeze GUSER --contract allowlist
node tools/compliance-cli pause pause --contract denylist
node tools/compliance-cli pause unpause --contract jurisdiction
node tools/compliance-cli check-address GUSER
```

Use `--config <file>` to select another environment or JSON config file.
Use `--dry-run` to print the exact Stellar CLI command without submitting it.

## `check-address`

`check-address` answers the question **"can this address transact?"** by querying
every configured compliance contract for a single address and combining the
results into one overall verdict.

```sh
node tools/compliance-cli check-address GUSER
node tools/compliance-cli check-address GUSER --json
node tools/compliance-cli check-address GUSER --dry-run
node tools/compliance-cli check-address GUSER --config compliance-cli.env
```

### Contracts checked

Every contract that has an ID configured is queried; contracts without a
configured ID are skipped (and reported as `skipped` in the output).

| Contract | Config variable | Check | Blocks when |
| --- | --- | --- | --- |
| Allowlist | `ALLOWLIST_CONTRACT_ID` | `is_allowed(address)` | the address is not on the allowlist |
| Denylist | `DENYLIST_CONTRACT_ID` | `is_denied(address)` | the address is on the denylist |
| Jurisdiction | `JURISDICTION_CONTRACT_ID` | `is_jurisdiction_allowed(address)` | the address's jurisdiction is not permitted |
| Circuit breaker | `CIRCUIT_BREAKER_CONTRACT_ID` | `is_paused()` | the circuit breaker is paused |

The overall verdict is `allowed` only when every configured check passes. Any
failing check makes the verdict `blocked`, and the failing contracts are listed
in the output.

### Output

The default output is a per-contract table followed by an overall verdict:

```text
Address: GUSER
Contract        Check                          Result
allowlist       is_allowed                     pass
denylist        is_denied                      pass
jurisdiction    is_jurisdiction_allowed        pass
circuit-breaker is_paused                      pass

Verdict: ALLOWED
```

When a check fails, the corresponding row shows `fail` and the verdict line
reads `Verdict: BLOCKED (denylist, jurisdiction)`.

With `--json`, the same information is emitted as a single JSON object:

```json
{
  "address": "GUSER",
  "checks": [
    { "contract": "allowlist", "check": "is_allowed", "result": "pass" },
    { "contract": "denylist", "check": "is_denied", "result": "pass" },
    { "contract": "jurisdiction", "check": "is_jurisdiction_allowed", "result": "pass" },
    { "contract": "circuit-breaker", "check": "is_paused", "result": "pass" }
  ],
  "verdict": "allowed",
  "blocked_by": []
}
```

With `--dry-run`, the Stellar CLI commands that would be executed are printed
and nothing is submitted; the verdict is not computed.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Address is allowed to transact (all configured checks passed) |
| `1` | Address is blocked (at least one configured check failed) |
| `2` | Configuration or invocation error (missing/invalid config, bad address, unknown flag, Stellar CLI failure) |

Exit code `2` is distinct from `1` so scripts can tell a blocked address apart
from a broken invocation.