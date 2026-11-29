# Release workflow

Develop and validate reusable changes in a private development checkout when appropriate, then port reviewed changes to this repository. Keep this repository's public history continuous after its initial clean import.

## Port a reusable feature

1. Identify the intended code and generic documentation changes. Keep tenant configuration, employer records, actual tenant counts, installation paths, runtime data, screenshots and secrets out of the port.
2. Use a separate clean checkout of the public repository. Transfer reviewed files or a reviewed patch as uncommitted changes; do not add a private remote, fetch private refs, merge private branches or mirror-push.
3. Review every changed file and the staged diff. Preserve the MIT copyright notice and third-party notices. Use synthetic fixtures and reserved example domains.
4. Run checks appropriate to the changed behavior. Record first-run failures and reruns honestly. Reuse earlier runtime evidence for documentation-only changes rather than claiming a new runtime test.
5. Scan the intended public tree and its reachable history with a maintained secret scanner, using redaction. Review findings; a scan with reviewed synthetic false positives is not a zero-finding scan.
6. Commit on the existing public history and push normally when authorized. Verify the remote commit and record the result in the task outcome. Do not include private repository links or private commit IDs in public messages.
7. Update the changelog and publish a tagged preview or release when authorized. State known limitations and distinguish synthetic validation from live tenant acceptance.

A reusable feature task must include the public port, or explicitly record why it is private-only or blocked. Do not silently leave reusable features only in a private checkout.

## Installation updates

Public code publication does not deploy any installation. Existing installations retain their configured Compose project, secrets, certificates and databases. Use [Deployment and updates](deployment.md) and a protected backup for a separately authorized deployment.

## Initial import

The initial source was imported as a scanned clean root into a newly created repository. Development history was not imported. Subsequent updates use normal incremental commits, not a fresh root for each release.
