import { createProposals } from '../../server/proposals.mjs';
import { previewEdition, releaseEdition, withdrawEditionGrant } from '../../server/editions.mjs';

export function memberEditionTrial() {
  const sharedBrief = 'Write a field card that visitors can use to find the ferry shelter in fog.';
  const proposals = createProposals({ now: () => 0 });
  const turn = {};
  const draft = { passage: 'Wait at the shelter.' };
  const edit = proposals.offer(turn, {
    file: 'passage', find: draft.passage,
    replace: 'Wait at the shelter beneath the blue lantern.',
  }, { doc: draft });
  const reviewed = proposals.apply(turn, edit.key, draft);
  if (!reviewed.ok) throw new Error(reviewed.problem);

  const part = (id, body, sources = [], include = true) => ({
    id, kind: 'text', body, sources, include, accepted: true, grants: [`grant-${id}`],
  });
  const grant = ({ id }, member, role, withdrawable = false) => ({
    id: `grant-${id}`, part: id, member, role, withdrawable, editions: ['field-1', 'field-2'],
  });
  const opening = part('opening', 'Follow the raised boardwalk to the ferry shelter.');
  const sketch = {
    ...part('sketch', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="3" fill="blue"/></svg>'),
    kind: 'asset',
  };
  const passage = {
    ...part('passage', reviewed.doc.passage, ['opening', 'sketch']),
    accepted: reviewed.proposal.fate === 'applied',
  };
  const caption = part('caption', 'The blue lantern marks the waiting point.', ['passage']);
  const first = {
    schema: 1, revision: 1, work: 'ferry-field-card', edition: 'field-1',
    parts: [opening, sketch, passage, caption],
    grants: [
      grant(opening, 'Maker A', 'writer'), grant(sketch, 'Maker B', 'illustrator', true),
      grant(passage, 'Maker A', 'editor'), grant(caption, 'Maker A', 'caption writer'),
    ],
  };
  const distributed = releaseEdition(first, previewEdition(first).manifestDigest);
  const next = { ...first, revision: 2, edition: 'field-2' };
  const reviewedPreview = previewEdition(next);
  const request = { member: 'Maker B', grantId: 'grant-sketch', edition: 'field-2' };
  const current = withdrawEditionGrant(next, request);
  const impact = previewEdition(current);

  // Editorial resolution is explicit. This independently sourced replacement is
  // accepted by the editor and has its own narrow grant from Maker A.
  const replacement = part('replacement', 'Wait on the bench inside the ferry shelter.', ['opening']);
  const final = {
    ...current,
    revision: 4,
    parts: [...current.parts, replacement],
    grants: [...current.grants, { ...grant(replacement, 'Maker A', 'writer'), editions: ['field-2'] }],
  };
  const finalPreview = previewEdition(final);
  const released = releaseEdition(final, finalPreview.manifestDigest);
  return { sharedBrief, turn, first, distributed, next, reviewedPreview, request, current, impact, final, finalPreview, released };
}
