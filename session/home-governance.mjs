import {
  AUTHORITY_PROGRAM_REF, AUTHORITY_INTERPRETATION_REF, OUTBOX_PROGRAM_REF,
  computeCasHash, normalizeAuthorityPolicy, normalizeOutboxPolicy,
} from '@chronolog/peer-session';

const invalid = message => {
  throw Object.assign(Error(message), {code:'HOME_GOVERNANCE_COMPOSITION_INVALID'});
};

/**
 * Compile Home's explicitly declared admission composition into ordinary pinned
 * topics. The source imports its components by immutable references; closing its
 * imports lets the seal protect Home's guards without freezing other programs.
 */
export function composeHomeGovernance({declaration, authority, outbox, topics, imports, interpretation, seals}) {
  const declared = declaration?.admission;
  const admission = topics?.$admission;
  if (!declaration || Object.keys(declaration).join(',') !== 'admission' ||
      !declared || Object.keys(declared).some(key => key !== 'module' && key !== 'export') ||
      typeof declared.module !== 'string' || (declared.export !== undefined && typeof declared.export !== 'string') ||
      !admission || admission.module !== declared.module || (admission.export ?? 'default') !== (declared.export ?? 'default')) {
    invalid('Home governance must explicitly name the same admission program as its $admission topic.');
  }
  if (authority === undefined && outbox === undefined) return null;
  if (authority === undefined || outbox === undefined || interpretation !== undefined ||
      topics.$authority !== undefined || topics.$outbox !== undefined ||
      admission.config?.authority !== undefined || admission.config?.outbox !== undefined) {
    invalid('Home governance needs one authority policy and its self-authorized outbox. Supply those policies once; do not combine another interpreter or authority/outbox binding.');
  }
  const policy = normalizeAuthorityPolicy(authority);
  const outboxPolicy = normalizeOutboxPolicy(outbox);
  if (outboxPolicy.authority !== 'self') invalid('Home sends through its own pinned authority policy.');
  const source = imports?.[declared.module];
  if (typeof source !== 'string') invalid('Home governance requires the declared admission source in the public imports.');
  const module = 'cas:sha256-' + computeCasHash(new TextEncoder().encode(source));
  return {
    topics:{
      ...topics,
      $admission:{...admission, module, closedImports:true, config:{...admission.config, authority:policy, outbox:outboxPolicy}},
      $authority:{module:AUTHORITY_PROGRAM_REF, export:'authority', closedImports:true, config:{policy}, initialState:{}},
      $outbox:{module:OUTBOX_PROGRAM_REF, export:'sender', closedImports:true, config:{policy:outboxPolicy}, initialState:{}},
    },
    interpretation:{module:AUTHORITY_INTERPRETATION_REF, export:'authorityChronological', config:{authority:policy}},
    seals:{...seals, reducers:[...new Set([...(seals?.reducers ?? []), '$admission', '$authority', '$outbox'])]},
  };
}
