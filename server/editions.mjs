// The host owns authentication, editorial review, and storage of manifest versions.
// The compiler takes the host's current snapshot at release time.
import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const label = value => typeof value === 'string' && value.trim().length > 0;

function index(rows, kind) {
  if (!Array.isArray(rows)) throw new Error(`Expected ${kind} records`);
  const indexed = new Map();
  for (const row of rows) {
    if (!label(row?.id) || indexed.has(row.id)) throw new Error(`Missing or duplicate ${kind} ID`);
    indexed.set(row.id, row);
  }
  return indexed;
}

function validate(manifest) {
  if (manifest.schema !== 1 || !Number.isSafeInteger(manifest.revision) || manifest.revision < 1 ||
      !label(manifest.work) || !label(manifest.edition)) throw new Error('Invalid edition manifest header');
  const grants = index(manifest.grants, 'grant');
  const parts = index(manifest.parts, 'part');
  for (const grant of grants.values()) {
    if (!label(grant.member) || !label(grant.role) || !parts.has(grant.part) ||
        !Array.isArray(grant.editions) || !grant.editions.every(label) ||
        typeof grant.withdrawable !== 'boolean') throw new Error(`Invalid grant ${grant.id}`);
  }
  for (const part of parts.values()) {
    if (typeof part.body !== 'string' || !['text', 'asset'].includes(part.kind) ||
        !Array.isArray(part.sources) || !Array.isArray(part.grants) ||
        typeof part.accepted !== 'boolean' || typeof part.include !== 'boolean' ||
        part.grants.length === 0) throw new Error(`Invalid part ${part.id}`);
    for (const source of part.sources) {
      if (!parts.has(source)) throw new Error(`Unknown source ${source} on ${part.id}`);
    }
    for (const id of part.grants) {
      if (grants.get(id)?.part !== part.id) throw new Error(`Grant ${id} does not cover ${part.id}`);
    }
  }
  return { grants, parts };
}

/** Apply a member's withdrawal to the scope of one future edition. */
export function withdrawEditionGrant(manifest, { member, grantId, edition }) {
  const { grants } = validate(manifest);
  const grant = grants.get(grantId);
  if (!grant || grant.member !== member || !grant.withdrawable ||
      edition !== manifest.edition || !grant.editions.includes(edition)) {
    throw new Error('Withdrawal is outside the agreed scope');
  }
  return {
    ...manifest,
    revision: manifest.revision + 1,
    grants: manifest.grants.map(row => row === grant
      ? { ...row, editions: row.editions.filter(id => id !== edition) }
      : row),
  };
}

/** Resolve every transitive dependency, retaining the specific reasons a part is held. */
export function previewEdition(manifest) {
  const { parts, grants } = validate(manifest);
  const resolved = new Map();
  const visiting = new Set();
  function resolve(id) {
    if (resolved.has(id)) return resolved.get(id);
    if (visiting.has(id)) throw new Error(`Circular dependency at ${id}`);
    visiting.add(id);
    const part = parts.get(id);
    const creditIds = new Set(part.grants);
    const blocks = new Set(part.accepted ? [] : [`approval:${id}`]);
    for (const source of part.sources) {
      const parent = resolve(source);
      for (const grantId of parent.creditIds) creditIds.add(grantId);
      for (const reason of parent.blocks) blocks.add(reason);
    }
    for (const grantId of part.grants) {
      if (!grants.get(grantId).editions.includes(manifest.edition)) blocks.add(`grant:${grantId}`);
    }
    visiting.delete(id);
    const result = { creditIds, blocks };
    resolved.set(id, result);
    return result;
  }

  const kept = [];
  const held = [];
  for (const part of parts.values()) {
    const { creditIds, blocks } = resolve(part.id);
    if (!part.include) continue;
    if (blocks.size) {
      held.push({ id: part.id, reasons: [...blocks] });
      continue;
    }
    const credits = [...creditIds].map(id => {
      const { member, role, part: source } = grants.get(id);
      return { member, role, source, grant: id };
    });
    kept.push({ id: part.id, kind: part.kind, body: part.body, credits });
  }
  return {
    work: manifest.work, edition: manifest.edition, revision: manifest.revision,
    manifestDigest: digest(manifest), kept, held,
  };
}

/** Recompute from the current snapshot and require its preview digest before export. */
export function releaseEdition(manifest, previewDigest) {
  const { manifestDigest, kept, held, ...edition } = previewEdition(manifest);
  if (manifestDigest !== previewDigest) throw new Error('Manifest changed after preview');
  return {
    ...edition,
    manifestDigest,
    parts: kept,
    withheld: held,
  };
}
