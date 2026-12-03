import assert from 'node:assert/strict';
import test from 'node:test';
import { previewEdition, releaseEdition, withdrawEditionGrant } from '../server/editions.mjs';
import { memberEditionTrial } from './fixtures/member-edition.mjs';

test('approved revision inherits both makers’ credits and withdrawal holds all downstream parts', () => {
  const { turn, distributed, impact, released } = memberEditionTrial();
  assert.equal(turn.proposals[0].fate, 'applied');
  assert.deepEqual(distributed.parts.map(part => part.id), ['opening', 'sketch', 'passage', 'caption']);
  assert.deepEqual(distributed.parts.find(part => part.id === 'passage').credits.map(credit => credit.member),
    ['Maker A', 'Maker A', 'Maker B']);
  assert.deepEqual(impact.held, ['sketch', 'passage', 'caption'].map(id => ({
    id, reasons: ['grant:grant-sketch'],
  })));
  assert.deepEqual(released.parts.map(part => part.id), ['opening', 'replacement']);
  assert.equal(JSON.stringify(released.parts[0]), JSON.stringify(distributed.parts[0]));
  assert.ok(!JSON.stringify(released).includes('blue lantern'));
  assert.ok(!JSON.stringify(released).includes('<svg'));
});

test('refuses an approval snapshot after a grant changes and preserves the earlier edition scope', () => {
  const { first, distributed, next, current, reviewedPreview, request } = memberEditionTrial();
  assert.throws(() => releaseEdition(current, reviewedPreview.manifestDigest), /changed after preview/);
  assert.throws(() => withdrawEditionGrant(next, { ...request, member: 'Maker A' }), /outside the agreed scope/);
  assert.throws(() => withdrawEditionGrant(next, { ...request, grantId: 'grant-opening' }), /outside the agreed scope/);
  assert.throws(() => withdrawEditionGrant(next, { ...request, edition: 'field-1' }), /outside the agreed scope/);
  const earlier = { ...first, grants: current.grants };
  assert.deepEqual(previewEdition(earlier).kept, distributed.parts);
});

test('handoff uses the manifest and preview token alone', () => {
  const { final, finalPreview, released } = memberEditionTrial();
  const handoff = JSON.parse(JSON.stringify(final));
  assert.equal(JSON.stringify(releaseEdition(handoff, finalPreview.manifestDigest)), JSON.stringify(released));
});

test('holds unapproved parts and rejects missing or circular dependency graphs', () => {
  const { first } = memberEditionTrial();
  const unchecked = structuredClone(first);
  unchecked.parts[0].accepted = false;
  assert.deepEqual(previewEdition(unchecked).held.map(part => part.id), ['opening', 'passage', 'caption']);
  unchecked.parts[0].sources = ['missing'];
  assert.throws(() => previewEdition(unchecked), /Unknown source/);
  unchecked.parts[0].sources = ['passage'];
  assert.throws(() => previewEdition(unchecked), /Circular dependency/);
});
