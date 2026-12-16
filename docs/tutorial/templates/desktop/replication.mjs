// Desktop mutations opt into claims when they submit (OS bridge, job inputs,
// shell and scheduled steps). Replaying another writer's work must not turn
// every viewer into a publisher. Keep the same trust, fallback and dispute
// policy as the page's submitters. Compute workers have their own policy.
export const desktopReplication = Object.freeze({
  policy: Object.freeze({mode:'trust',trustedSigners:'*',threshold:1}),
  attest:false,
});
