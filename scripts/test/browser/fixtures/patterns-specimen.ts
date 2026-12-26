interface SpecimenRecord {
  id: string;
  title: string;
  subtitle: string;
  status: string;
  summary: string;
}

interface ReviewHandle {
  observe: (value: string) => void;
  close: () => void;
}

interface CollectionHandle {
  setRecords: (records: SpecimenRecord[]) => void;
}

interface PatternsModule {
  mountListDetail: (
    root: Element,
    options: {
      records: SpecimenRecord[];
      searchLabel: string;
      filters: [string, string][];
      renderDetail: (record: SpecimenRecord, content: Element) => {
        update: (next: SpecimenRecord) => void;
        close: () => void;
      };
    },
  ) => CollectionHandle;
  mountInlineReview: (
    content: Element,
    options: {
      label: string;
      value: string;
      onSave: (change: { before: string; after: string }) => { confirmed: boolean; value: string };
      onUndo: (change: { before: string; after: string }) => { confirmed: boolean; value: string };
    },
  ) => ReviewHandle;
  mountViewState: (panel: Element) => {
    render: (state: {
      phase: string;
      title: string;
      detail: string;
      action?: { label: string; run: () => void };
    }) => void;
  };
}

interface ConnectionViewModule {
  mountConnectionView: (slot: Element) => {
    render: (state: { phase: string; title: string; detail: string }) => void;
  };
}

export {};

const { mountListDetail, mountInlineReview, mountViewState } = await import(('./patterns.mjs')) as PatternsModule;
const { mountConnectionView } = await import(('../connect-view.mjs')) as ConnectionViewModule;

const root = document.querySelector('#workspace')!;
const node = (tag: string, text: string, className?: string): HTMLElement => {
  const result = document.createElement(tag);
  result.textContent = text;
  if (className) result.className = className;
  return result;
};

if (new URL(location.href).searchParams.has('states')) {
  document.querySelector('h1')!.textContent = 'Every state has a next step';
  root.className = 'state-grid';
  for (const state of [
    { phase: 'loading', title: 'Loading episodes…', detail: 'Your review workspace will appear here.' },
    { phase: 'empty', title: 'No episodes yet', detail: 'Import a training run to start your first review.', action: { label: 'Import a run', run() {} } },
    { phase: 'error', title: 'Episodes could not be loaded', detail: 'Your draft is safe. Check the connection and try again.', action: { label: 'Try again', run() {} } },
  ]) {
    const panel = document.createElement('div');
    panel.className = 'sample';
    root.append(panel);
    mountViewState(panel).render(state);
  }
  const slot = document.createElement('div');
  root.append(slot);
  mountConnectionView(slot).render({
    phase: 'enrolling',
    title: 'Setting up this browser…',
    detail: 'Your app is preparing this browser. This takes a few seconds.',
  });
} else {
  let records: SpecimenRecord[] = [
    {
      id: 'episode-17', title: 'The missing delivery', subtitle: 'Episode 017 · 6 actions · Needs review', status: 'review',
      summary: 'The agent checks the order, confirms the new delivery date, and asks before contacting the carrier.',
    },
    {
      id: 'episode-18', title: 'A calendar conflict', subtitle: 'Episode 018 · 4 actions · Reviewed', status: 'reviewed',
      summary: 'The agent proposes two available times and keeps the original booking until the person chooses.',
    },
    {
      id: 'episode-19', title: 'A clearer project brief', subtitle: 'Episode 019 · 5 actions · Needs review', status: 'review',
      summary: 'The agent turns a rough brief into a scoped plan with explicit open questions.',
    },
  ];
  const collection = mountListDetail(root, {
    records, searchLabel: 'Search episodes', filters: [['review', 'Needs review'], ['reviewed', 'Reviewed']],
    renderDetail(record, content) {
      const status = node('span', record.status === 'review' ? 'Needs review' : 'Reviewed', 'tag');
      content.append(status, node('span', 'Agent actions', 'tag'));
      const summary = node('p', record.summary, 'episode-summary');
      content.append(summary);
      const heading = node('h3', 'What the agent did');
      const timeline = document.createElement('ol');
      timeline.className = 'timeline';
      for (const [title, body] of [
        ['Understood the request', 'Identified the person’s goal and checked the available evidence.'],
        ['Checked the source', 'Read the relevant record before proposing a change.'],
        ['Asked before acting', 'Prepared a clear next step for the person to review.'],
      ]) {
        const item = document.createElement('li');
        item.append(node('strong', title), node('span', body));
        timeline.append(item);
      }
      content.append(heading, timeline);
      const details = document.createElement('details');
      details.className = 'context';
      details.append(node('summary', 'System context · 18,000 characters'), node('p', 'Instruction context. '.repeat(900)));
      content.append(details);
      const related = node('p', 'Consumed by ');
      const link = node('a', 'Customer support training run') as HTMLAnchorElement;
      link.href = '?item=episode-18';
      related.append(link);
      content.append(related);
      const confirmSummary = ({ before, after }: { before: string; after: string }): { confirmed: boolean; value: string } => {
        const current = records.find(item => item.id === record.id);
        if (!current || current.summary !== before) throw Error('The summary changed. Inspect the current record before continuing.');
        // Model a coherent live query: every record is a fresh snapshot object.
        // It can arrive before the command callback confirms the accepted value.
        records = records.map(item => ({ ...item, ...(item.id === record.id ? { summary: after } : {}) }));
        collection.setRecords(records);
        return { confirmed: true, value: after };
      };
      const editor = mountInlineReview(content, {
        label: 'Reviewer summary', value: record.summary,
        // Demonstration only. In a connected app, capture the revision and
        // original operation ID, then confirm the accepted applied result.
        onSave: confirmSummary, onUndo: confirmSummary,
      });
      return {
        update(next) {
          record = next;
          status.textContent = next.status === 'review' ? 'Needs review' : 'Reviewed';
          summary.textContent = next.summary;
          editor.observe(next.summary);
        },
        close() { editor.close(); },
      };
    },
  });
}
