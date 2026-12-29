# 92. How a client proves the account of a service: the pipe object, not the process

Status: code and tests on this branch; NOT installed, NOT pinned, V3 stays inactive. The two-account test of section 5 has NOT run yet, and this change must not be merged before it passes.

## 1. What went wrong
The first acceptance run (2026-12-28) ended with STOP: `ACCEPTANCE.SERVER_NOT_AUTHENTICATED` for all three gates, no call was sent, no gate closed. The client side of `native/dh3-pipe-helper.cs` opened the
process of the service to read its account. Windows refuses that between two ordinary accounts in two sign-ins, so the client refused the genuine service (`PIPE.SERVER_NOT_QUERYABLE`, measured with the real
accounts). It failed closed. The same step is used by every account service, so this was a defect of V3 and not of that run. The earlier two-account acceptance used `runas` inside one sign-in and did not show it.

## 2. The rule now
On the handle that is used afterwards, before a byte is written, `connect` reads owner and access list of the pipe object and demands:
1. the expected account is not the client's own account (checked before anything is opened);
2. the owner is exactly the expected account;
3. the access list is protected and holds exactly the entries `serve` sets: the client's data access, SYSTEM and the service account. Each entry is compared as its exact bytes (kind, flags, rights, account).
`serve` names itself as owner. The list is written down once (`PipeSddl`) and used by both sides. The process of the server is never opened; `server_pid` is reported as information only.

Why this proves the account: Windows lets an ordinary account name only itself as owner, and the exact list lets only the owner's account and SYSTEM add an instance under the name. Administrators and SYSTEM
can do anything here; they were trusted before too. Rejected: giving the client rights on the process of the service, because that hands new rights over a key-holding process to a weaker account.

## 3. Preconditions
- No service account may hold a privilege that lets it name a foreign owner or act as another account (SeRestore, SeTakeOwnership, SeImpersonate, SeAssignPrimaryToken, SeDebug, SeTcb, SeCreateToken).
- **A role must never run as a Windows service**, only as a scheduled task or an owner-started program: service sign-ins bring SeImpersonate.
Both are NOT MEASURED yet for the real accounts; the block of section 5 measures them.

## 4. Records
- The report of the helper carries `server_proof` (`pipe-owner-and-access-list`) and the owner that was READ. The driver refuses a report with another proof or none, so an older helper is refused.
- The acceptance record is version 2: `service.measured_by` names the proof, and a refused connection keeps the transport's own code (`transport_code`). In the first run that code was lost.
- The evidence check accepts a record only when it names this proof and the measured account is the expected one.
- A pipe that refuses the client at opening is an identity refusal (`PIPE.SERVER_ACCESS_DENIED`): a genuine one always lets it in.
- Mutation M369 was changed in place, because the code it broke is gone. Until this change it was "the client no longer re-checks the server pid after holding its handle"; results recorded before mean that one.
- `acceptance-pipe-windows.mjs`, phase A: one account can never be a genuine client now, so the refusals of the server are measured with raw clients.

## 5. Two-account test (before the merge)
Accounts: three throwaway local accounts, made and removed by the owner's block. An unmerged helper never runs as an account that holds a real key. The server runs as a scheduled task (batch sign-in), the client is
started the way the acceptance run starts it, both with the production driver under a synthetic signed policy that names the throwaway accounts. It must show: the old helper fails with
`PIPE.SERVER_NOT_QUERYABLE` (control); a full request, answer and bound receipt; one answer over 64 KiB; a wrong expected account; a third account that takes the name first or tries to add an instance; pipes of
the right account with another list. The privileges of the real accounts are read in the same block.

Programs: `tests/support/acceptance-pipe-accounts-windows.mjs` (the three roles and the judge) and `tests/support/acceptance-pipe-objects-windows.ps1` (pipes with any access list). CI runs the three roles over a simulated
kernel and breaks each observation once; that shows that the programs work, not that Windows does. Not covered by this test: the call from the controller to an issuer (`issuer/ipc.mjs`), which uses the same connector.

## 6. Measured so far (one account, exact candidate binary)
- The proof function: 20 pipes, one per clause and form of the list, 2 accepted, 18 refused with the right code.
- Phase A: 38 of 38 checks. Control: the previous helper fails phase A.
