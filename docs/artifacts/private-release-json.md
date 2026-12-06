# Private release JSON in Pi (PAP-365)

`pa_private_release_json` saves and verifies release-preparation inputs in the authenticated **current** deployment. Use it in a foreground Linux `ppa deploy rogue-one --mode rogue-one` session running a PPA build that includes PAP-365. It is a Pi tool, not a shell command or a `ppa artifact` subcommand. Background, API, standalone Pi, OPA and other routes do not get the writer. If the tool is not available, stop and ask the PA runtime owner to check the installed build and session. Do not write the inputs through Bash, a temporary path or another writer.

## Operator check with a non-production fixture

Use a fresh, owned test deployment. Ask Pi to call the tool with the following **synthetic** arguments. No AWS operations or real project inputs are needed for this check.

```json
{"action":"create","task":"release-prep-pap-365-fixture","kind":"config-draft","content":"{\"region\":\"us-east-1\",\"label\":\"fixture\"}\n"}
```

```json
{"action":"create","task":"release-prep-pap-365-fixture","kind":"task-definition","content":"{\"containerDefinitions\":[{\"name\":\"fixture\",\"image\":\"local-fixture:unsigned\"}]}\n"}
```

Both results should give a physical path under the same `artifacts/checks/release-prep-pap-365-fixture/` directory. The expected SHA-256 digests are for the strings **including** the final line feed:

| `kind` | Bytes | SHA-256 |
| --- | ---: | --- |
| `config-draft` | 41 | `c3944d4d9557d7b9d8265def0b821355cd8938983d6da79adff9024de9b680df` |
| `task-definition` | 79 | `2c4740ae4ddfeb0c3d7b735b9ccad69f982d314ea0c02df2d0bc2cee7c29047a` |

Call the same tool with `action: "verify"`, the same `task` and `kind`, and the matching `sha256` **instead of** `content`. Both calls should return matching path, byte count and digest without returning file contents. Verify filesystem ownership and modes with a read-only `stat` on the returned literal paths: both files must be owned by the deployment user and mode `0600`, and their task directory must be owned by that user and mode `0700`. A repeated create on the same task and kind should report an existing entry; verify that the original digest is unchanged. A traversal task such as `../elsewhere` must be rejected. The fixtures are not valid production inputs; do not pass them to AWS or a release script.

## Use with a project preparation reader

- Choose an explicit `release-prep-<slug>` task (lowercase letters, digits and hyphen-separated components; at most 64 characters total). The tool derives the root from the native deployment, not a user-provided ID, path, repository or environment override. It can create missing `artifacts`, `checks` and task directories in the existing deployment only; it never repairs or relaxes existing modes. `kind` selects exactly `config-draft.json`, `task-definition.json` or `release-config.json`.
- Supply at most 65,536 UTF-8 bytes containing one strict JSON object; no duplicate keys. A task definition must have a nonempty `containerDefinitions` array. Supply sanitized data: use full AWS Secrets Manager or SSM parameter ARNs in ECS `secrets` / `secretOptions` `{ "name": ..., "valueFrom": ... }` entries (and the reference in `repositoryCredentials.credentialsParameter` where applicable). Do not paste credential values, headers or secret bodies into Pi prompts or tool arguments. Tool arguments may be retained in the session; privacy of the output file does not make the conversation a secret store. The writer rejects sensitive input; it is not a sanitizer or the project's schema validator.
- Save the returned digests and verify both files before handoff. Use the literal absolute paths returned by the tool with the project's separately admitted **local preparation** reader. For MVM-style preparation these are the `--config` and `--task-definition` inputs. The project's validation of exact content, paths, target, source and image still applies; store no cloud credentials and do not fetch secret values for the writer.
- Existing entries are never overwritten. If a write result is lost or exact readback fails, keep the original task and name. Verify against the intended digest and reuse only an exact match; if the outcome remains unverified, stop for owner reconciliation. Do not silently change names or locations.

This tool changes neither shell output policy nor the project's preparation, release review, credential, publication or deployment permissions. It never calls AWS or changes source code.
