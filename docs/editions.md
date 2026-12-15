# Rebuild an edition after a grant changes

Use `@lyra-forge/leyline/server/editions` to preview and export a credited
edition from a host-owned manifest. Draft approval can come from Leyline's
proposal ledger. The host records it as `accepted` on the reviewed part and
supplies the separately agreed reuse grants.

A schema 1 manifest has a work ID, an edition ID, a positive integer revision,
and ordered arrays of parts and grants. A part has a stable ID, a kind of
`text` or `asset`, a string body, direct source part IDs, direct grant IDs,
and the booleans `accepted` and `include`. Set `include: false` for sources
that inform the edition without appearing on their own. Each direct grant
identifies its part, credited member and role, permitted edition IDs and
whether the member can withdraw that scope. Supply each required grant
explicitly. A substantial rewrite with new terms should receive a new part
ID so its sources and grants remain traceable.

Call `previewEdition(manifest)` for the kept parts and their credits and the
held part IDs and reasons. A missing grant for the edition or a pending
approval holds the part and any derivative. A malformed reference or cycle
rejects the manifest. Held parts can stay in the manifest while an editor adds
an independently sourced replacement.

Call `withdrawEditionGrant(manifest, { member, grantId, edition })` with the
host-authenticated member and the current future-edition manifest. Persist
the returned revision through the host's normal state transition. The operation
removes that edition from the grant and retains its other scopes.

Call `releaseEdition(currentManifest, preview.manifestDigest)` with the exact
current snapshot to export the ordered parts and credits as JSON. Re-preview
if the digest changes. The digest covers the serialized manifest and can be
replayed from the saved JSON with the same property order. Hosts own identity,
historical access, proof of agreement, dependency declarations, and atomic
persistence of the current manifest and release. Store distributed exports and
recall decisions separately. The compiler has no distribution or recall path.

Run `node --test --test-reporter=spec test/editions.test.mjs` for the
two-maker field card, including proposal approval, a held derivative, an
editorial replacement and export handoff.
