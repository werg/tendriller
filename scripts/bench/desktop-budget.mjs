// Milliseconds from the start of submission. Cold means the first run on
// these connections. A step override takes precedence over the run defaults.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requireMap = value => {
  if (!object(value) || !Object.keys(value).length) throw Error('Expected a nonempty desktop budget object');
};

export function desktopBudget(input, peers) {
  requireMap(input);
  const metrics = (row, setup = false) => {
    requireMap(row);
    for (const [key,limit] of Object.entries(row)) {
      if (!(setup ? ['attachMs','connectMs'] : ['handoffMs','cliExitMs','submitMs','materializedMs','writerMs','p95Ms','lastMs']).includes(key) ||
          !Number.isFinite(limit) || limit < 0) throw Error('Invalid desktop budget for '+key);
      if (!peers && ['connectMs','p95Ms','lastMs'].includes(key)) throw Error(key+' budget requires readers');
    }
  };
  const {cold,steps,setup,...regular}=input;
  if (Object.keys(regular).length) metrics(regular);
  if (setup!==undefined) metrics(setup,true);
  if (cold!==undefined) metrics(cold);
  if (steps!==undefined) {
    requireMap(steps);
    for (const step of Object.values(steps)) metrics(step);
  }
  return {regular,cold,steps,setup};
}

export function desktopFailures(report, {regular,cold,steps,setup}) {
  if (!report.runs.length) throw Error('Budget has no samples');
  const failures=[];
  let checks=0;
  function compare(label,row,limits) {
    for (const [key,limit] of Object.entries(limits)) {
      if (!Number.isFinite(row[key]) || row[key]<0) throw Error(label+' missing '+key);
      if (row[key]>limit) failures.push(label+' '+key+' '+row[key]+' > '+limit);
      checks++;
    }
  }
  if (setup) compare('setup',report,setup);
  for (const row of report.runs) compare(row.name+' run '+row.run,row,{
    ...regular,...(row.run===1 && cold),...steps?.[row.name],
  });
  if (!checks) throw Error('No matching desktop budget for these samples');
  return failures;
}
