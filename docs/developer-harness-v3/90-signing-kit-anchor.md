# Developer Harness V3 — 90 Anchor of the signing kit: the values the owner compares by hand

**Status.** Record of fixed values. It changes no code, activates nothing, closes no gate and authorizes no signature. V2 and DH-01 remain authoritative and V3 remains **inactive**.

## 1. Why
The signing kit reaches the offline signing laptop on a USB drive. Its list of checksums, `SHA256SUMS`, travels on the same drive as the files it lists. It shows that no file is damaged. It cannot show that the kit is
genuine: whoever could change a file could change the list too. An independent review of the signing script named this as its one high finding (2026-12-27).

The value to compare with must therefore come another way. This note is that way: it is reviewed, it is on `main`, and the owner reads it on the phone while the laptop stays offline.

## 2. The values
Kit `signing-kit-02a3ae75`, built 2026-12-27 from the pinned commit `02a3ae75bdf80756b997a787b9f8887baaca495b`. It holds 30 files and `SHA256SUMS`.

| What | sha256 |
|---|---|
| `SHA256SUMS` (covers the 30 files) | `a3296cf1d630b30269d269a7f0612e6171f91e2d925eb178b1c77eb0214590f0` |
| `authority-contract.json`, shown while signing a policy as `REVIEWED CONTRACT SHA256` | `9ce9a99b91be7f6e5e6ac2a92588d855b8ab1ae6450a5286e379461d830909b1` |
| `sign/sign.sh` | `122128add11b7e01f50230cc92ed18bfe3035ca5f2d62525f658ae15c76c0f08` |
| `node-v24.24.0-linux-x64.tar.xz` | `e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17` |

## 3. What the owner does at the laptop
1. Open this note on the phone, on GitHub, on the branch `main`.
2. On the laptop, in the folder of the kit, type `sha256sum SHA256SUMS` by hand and compare all 64 characters with the first value above. Not the same: stop, and start nothing from the drive.
3. Type `sha256sum --quiet -c SHA256SUMS`. It prints nothing when every file is right.
4. Only then start `sign/sign.sh`. The first run on the laptop uses a throwaway key in a separate home folder, never the root key.
5. While a policy is signed, compare `REVIEWED CONTRACT SHA256` on the screen with the second value above. Not the same: press Enter, and nothing is signed.

## 4. How the values were checked (2026-12-27)
- `SHA256SUMS` lists every other file of the kit, and all 30 match.
- The 24 files under `tools/` are byte-identical to the same paths in the pinned commit.
- The digest of the Node archive equals the one in the publisher's list, `https://nodejs.org/dist/v24.24.0/SHASUMS256.txt`.
- `sign/sign.sh` is the reviewed script. An independent read-only AI review first said NO-GO; after the corrections its second look said GO. The small corrections made after that second look were not reviewed again; practice
  cases cover them. The practice with throwaway keys passed: 39 cases, 122 checks.

## 5. Limits
- The comparison protects against a changed kit. It does not protect against a changed laptop: a laptop that lies about a checksum defeats it.
- The script has not run on the laptop itself yet, only in a Linux environment without network on the owner's PC. The refusal of the text console has not been tried anywhere.
- The files outside `tools/` and `node/` are not in this repository. This note fixes their digests through `SHA256SUMS`; it does not make their text reviewable here.
- The values belong to this kit only. A kit built again, for a later pin or with any changed file, needs a new note before it is used, and this one is then marked as replaced.
