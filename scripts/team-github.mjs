// The CLI authenticates on the owner's device. The browser never handles
// GitHub credentials or the release writers. Supply secret values on stdin.
import { spawn } from 'node:child_process';
export const products = ['tendriller', 'chronolog', 'chronolog-os'];
const prefixes = ['TENDRIL', 'CHRONOLOG', 'OS'];
export const targets = [
  ['chronolog-os', 'release', [2]],
  ['chronolog', 'release', [1]],
  ['tendriller', 'staging', [0]],
  ['tendriller', 'production', [0, 1]],
];

export function gh(args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, { env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }, stdio: ['pipe', 'pipe', 'ignore'] });
    let text = '';
    child.stdout.on('data', chunk => { text += chunk; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('error', () => reject(Error('Install GitHub CLI and sign in with gh auth login.')));
    child.on('close', code => {
      if (code !== 0) return reject(Error('GitHub refused ' + args[0] + '. Check gh auth status and repository admin access.'));
      try { resolve(args[0] === 'api' && text.trim() ? JSON.parse(text) : null); }
      catch { reject(Error('Unexpected GitHub response')); }
    });
  });
}

export async function inspectGithub(owner, run = gh) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(owner)) throw Error('Enter a GitHub organization or account.');
  const user = await run(['api', 'user']);
  const unprotected = [];
  await Promise.all(products.map(async product => {
    const repo = owner + '/' + product;
    const info = await run(['api', 'repos/' + repo]);
    if (info.full_name !== repo || !info.permissions?.admin || info.default_branch !== 'main' || info.archived)
      throw Error('Check admin access and default branch for ' + repo);
    if (!(await run(['api', 'repos/' + repo + '/branches/main'])).protected)
      unprotected.push(repo);
  }));
  if (!Number.isSafeInteger(user.id) || !user.login) throw Error('Check your GitHub identity.');
  return { account: user.login, accountId: user.id, unprotected: unprotected.sort() };
}

export async function configureGithub({ owner, account, accountId, protect, unprotected = [], channels, remember, progress, run = gh }) {
  const currentUser = await inspectGithub(owner, run);
  if (currentUser.account !== account || currentUser.accountId !== accountId) throw Error('GitHub account changed. Review access again.');
  const api = (path, method, data) => run(['api', path, ...(method ? ['-X', method, '--input', '-'] : [])], method ? JSON.stringify(data) : '');
  const plans = [];
  if (currentUser.unprotected.some(repo => !unprotected.includes(repo)))
    throw Error('Branch protection changed. Restart setup and review the repositories again.');
  if (currentUser.unprotected.length && !protect)
    throw Error('Approve main protection or protect the branches separately, then retry.');
  for (const [product, env, writers] of targets) {
    const repo = owner + '/' + product;
    const path = 'repos/' + repo + '/environments';
    progress('Checking ' + repo + ' · ' + env);
    const list = await api(path + '?per_page=100');
    if (list.total_count > list.environments.length) throw Error('Review environments for ' + repo);
    const base = path + '/' + env;
    const exists = list.environments.some(e => e.name.toLowerCase() === env);
    let restrict = !exists, addRule = !exists;
    const variables = { RELEASE_MODE: 'owner-ci' };
    for (const [i, channel] of channels.entries()) {
      if (product === 'chronolog-os' && i !== 2) continue;
      variables[prefixes[i] + '_RELEASE_CHANNEL_LOG_ID'] = channel.logId;
      variables[prefixes[i] + '_RELEASE_CHANNEL_URL'] = channel.logUrl;
    }
    const secrets = writers.map(i => [prefixes[i] + '_RELEASE_EXECUTOR', channels[i].executor]);
    if (exists) {
      const current = await api(base);
      if (!current.deployment_branch_policy && !current.protection_rules?.length && protect) {
        restrict = addRule = true;
      } else {
        if (!current.deployment_branch_policy?.custom_branch_policies) throw Error('Restrict ' + repo + ' / ' + env + ' to main only, then retry. Existing rules were preserved.');
        const rules = await api(base + '/deployment-branch-policies');
        if (rules.total_count === 0 && protect) addRule = true;
        else if (rules.total_count !== 1 || rules.branch_policies[0]?.name !== 'main' || rules.branch_policies[0]?.type !== 'branch')
          throw Error('Allow only the main branch in ' + repo + ' / ' + env);
      }
      const vars = await api(base + '/variables?per_page=100');
      const saved = await api(base + '/secrets?per_page=100');
      if (vars.total_count > vars.variables.length || saved.total_count > saved.secrets.length) throw Error('Review settings for ' + repo);
      for (const { name, value } of vars.variables) if (Object.hasOwn(variables, name)) {
        if (variables[name] !== value) throw Error('Conflicting ' + name + ' in ' + repo + ' / ' + env);
        delete variables[name];
      }
      for (const secret of saved.secrets) {
        const index = secrets.findIndex(([name]) => name === secret.name);
        if (index === -1) continue;
        if (!await remember(base + '/' + secret.name))
          throw Error('Existing ' + secret.name + ' in ' + repo + ' / ' + env + '. No replacement made.');
        secrets.splice(index, 1);
      }
    }
    plans.push({ repo, base, env, restrict, addRule, variables, secrets });
  }
  for (const repo of currentUser.unprotected) {
    progress('Protecting main in ' + repo);
    await api('repos/' + repo + '/rulesets', 'POST', {
      name: 'Release owner updates main', target: 'branch', enforcement: 'active',
      conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
      bypass_actors: [{ actor_type: 'User', actor_id: accountId, bypass_mode: 'always' }],
      rules: [{ type: 'update' }, { type: 'deletion' }, { type: 'non_fast_forward' }],
    });
    if (!(await api('repos/' + repo + '/branches/main')).protected)
      throw Error('Confirm main protection in ' + repo + ' and retry.');
  }
  for (const p of plans) {
    progress('Preparing ' + p.repo + ' · ' + p.env);
    if (p.restrict) {
      await api(p.base, 'PUT', { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
    }
    if (p.addRule) {
      await api(p.base + '/deployment-branch-policies', 'POST', { name: 'main', type: 'branch' });
    }
    for (const [name, value] of Object.entries(p.variables)) if (name !== 'RELEASE_MODE')
      await api(p.base + '/variables', 'POST', { name, value });
  }
  for (const p of plans) {
    progress('Granting release access to ' + p.repo + ' · ' + p.env);
    for (const [name, value] of p.secrets) {
      await run(['secret', 'set', name, '--repo', p.repo, '--env', p.env], value);
      await remember(p.base + '/' + name, true);
    }
  }
  for (const p of plans) if (p.variables.RELEASE_MODE)
    await api(p.base + '/variables', 'POST', { name: 'RELEASE_MODE', value: 'owner-ci' });
}
