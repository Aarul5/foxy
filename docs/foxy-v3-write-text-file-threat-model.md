# Foxy V3 exact text-file write: threat model and release evidence

Status: W13 implementation evidence. The descriptor is deliberately not
registered in the production action manifest yet. `v3WriteActions` remains
default-off, and policy must separately pin
`developer.write_text_file@1` plus `developer.file.write`.

## Authorized operation

The only supported effect is:

> Replace or create one UTF-8 text file, no larger than 16 KiB, at one
> normalized relative path under an exact policy-trusted workspace root, if
> its current SHA-256 preimage equals the explicitly approved expectation.

There is no command string, executable, URL, connector, elevation, delete,
recursive operation, glob, directory creation, or unrestricted UI automation
field. `.git`, `.foxy`, absolute, parent-traversal, control-character, and
backslash paths are rejected. The target's existing parent must resolve
inside the trusted root. Existing targets must be bounded regular files, not
links.

## Authority and approval invariants

1. Only a committed, current, explicit user turn may propose the action.
2. The action is `reversible_write`; it is never admitted under the automatic
   read budget.
3. Policy must pin the exact action/version, capability, workspace, risk
   modality, budget, principal, session, turn revision, and generation.
4. Voice approval is valid only after the workspace, relative file, operation,
   byte count, and preimage requirement were all heard. A visual policy
   requires trusted visual evidence instead.
5. Arguments, resolution, approval, execution, commit observation,
   verification, and compensation are durable journal transitions. Model
   text cannot declare success.
6. Workspace and file resource leases serialize execution and compensation.
7. Success is returned only after the executor host and a separate
   descriptor-owned postcondition check agree on the resulting hash.

## Executor boundary

`NodeExecutorHostClient` forks a fresh child for one bounded typed IPC request.
It uses no shell, inherited stdin/stdout, general command protocol, renderer
object, provider session, or network API. The child dispatch table recognizes
only execute, verify, and compensate for this descriptor. Both parent and
child enforce schema and message-size bounds.

This is process isolation and authority minimization, not an operating-system
sandbox: the child still runs as the Foxy user. Broader OS/browser/app
families require additional platform sandboxing and must not reuse this file
operation as a generic escape hatch.

## Commit, retry, and crash behavior

Before replacement, the host writes a private preimage backup and a prepared
operation record keyed by the action idempotency key. Replacement uses an
exclusive temporary file in the target directory, flushes it, and renames it
onto the exact target. The private operation record contains the canonical
workspace root, relative path, backup reference, identifiers, hashes, size,
and timestamp—never the replacement body. The receipt returned to the action
journal omits the absolute root and backup location.

| Crash/fault point | Recovery behavior |
| --- | --- |
| Before durable queue | Transaction expires on restart; no write. |
| Queued, before execution | Startup recovery expires it; no write. |
| Backup written, before replacement | Same idempotency key can safely continue after rechecking the preimage. |
| Replacement complete, commit record still prepared | Host recognizes the expected postimage and finalizes the same operation record; it does not write twice. |
| Parent loses host response | Transaction is `UNKNOWN`; startup never blindly re-executes. Host evidence remains available for deliberate reconciliation. |
| Receipt durable, verification incomplete | Verification may resume from the receipt without executing again. |
| Compensation process lost | Transaction remains `COMPENSATING` for manual reconciliation; startup does not repeat the undo. |

## Compensation

An explicit compensation request creates its own durable outbox transition.
The host restores the private preimage, or removes the exact file when the
approved preimage was `absent`. Compensation is idempotent. It proceeds only
while the target still equals Foxy's postimage; a newer user/tool edit yields
`UNKNOWN` and is preserved.

Backups live under a composition-supplied private application-data root, never
under the model-selected workspace. A production retention/pruning policy is
still required before enabling writes for users.

## Rollback and kill switches

- Disable the individual action in `enabledActions`.
- Disable the family with `v3WriteActions`.
- `v3-action-safety`, `permission-anomaly`, provider/heard-state dependency
  rollback, and the continuous-media kill path disable write dependents.
- Existing journal, receipt, backup, and `UNKNOWN` records remain readable;
  rollback never deletes evidence or auto-retries effects.

## W13 automated evidence

`tests/voice/v3-write-text-file-action.test.cjs` exercises an actual forked
executor host against a unique temporary workspace:

- exact manifest/capability and non-automatic risk;
- bound approval and content-free preview;
- durable execute/commit/verify sequence;
- real atomic replacement and verified hashes;
- duplicate suppression;
- restore and create/remove compensation;
- stale preimage, traversal, `.git`, backslash, arbitrary command, and UTF-8
  byte-limit rejection;
- preservation of a newer divergent edit; and
- restart behavior that leaves possible compensation for manual review.

The full voice suite, main/preload typechecks, production renderer build, and
diff hygiene remain phase gates. Live production enablement additionally
requires app-data permission checks, backup retention policy, clean-machine
packaging, and signed release/canary evidence.
