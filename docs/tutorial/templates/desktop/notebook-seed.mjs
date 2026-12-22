// The demo notebook: seeded on the shared drive and opened by the Notebook app.
// It shows the fork moment with the standard library only. The last cell waits
// for pandas and matplotlib in our CPython and says so until they are there.
export const EXPLORE_NOTEBOOK_PATH = '/shared/demo/explore.ipynb';

const md = (/** @type {string} */ id, /** @type {string} */ source) => ({ id, cell_type: 'markdown', metadata: {}, source });
const code = (/** @type {string} */ id, /** @type {string} */ source) => ({ id, cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source });

export const EXPLORE_NOTEBOOK = Object.freeze({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {
    kernelspec: { name: 'python3', display_name: 'Python 3 (Chronolog OS)', language: 'python' },
    language_info: { name: 'python', file_extension: '.py', mimetype: 'text/x-python' },
  },
  cells: [
    md('intro', `# Explore the sales log

This notebook runs in a **shared kernel**: an ordinary Chronolog OS process running CPython.
Whoever runs a cell executes it in their own browser, and everyone sees the recorded outputs.
Press **Shift+Enter** to run a cell.`),
    code('load', `import csv

with open('/mnt/shared/sales.csv', newline='') as source:
    rows = list(csv.DictReader(source))
for row in rows:
    row['revenue'] = int(row['revenue'])
    row['units'] = int(row['units'])
len(rows)`),
    code('regions', `from collections import Counter

revenue = Counter()
for row in rows:
    revenue[row['region']] += row['revenue']
dict(revenue.most_common())`),
    code('charts', `from html import escape


class SVG:
    """Shows SVG text as a rich output."""
    def __init__(self, text):
        self.text = text

    def _repr_svg_(self):
        return self.text

    def __repr__(self):
        return '<SVG chart>'


def bars(data, title=''):
    """A small bar chart, drawn without matplotlib."""
    top = max(data.values()) or 1
    rows = []
    for i, (label, value) in enumerate(data.items()):
        y, width = 30 + i * 30, round(240 * value / top)
        rows.append(f'<text x="0" y="{y + 16}" font-size="13">{escape(str(label))}</text>'
                    f'<rect x="64" y="{y}" width="{width}" height="22" rx="3" fill="#2f7d5b"/>'
                    f'<text x="{70 + width}" y="{y + 16}" font-size="12">{value:,}</text>')
    return SVG(f'<svg xmlns="http://www.w3.org/2000/svg" width="380" height="{40 + 30 * len(data)}" '
               f'font-family="sans-serif"><text x="0" y="16" font-size="14" font-weight="bold">{escape(title)}</text>'
               f'{"".join(rows)}</svg>')


bars(dict(revenue.most_common()), 'Revenue by region')`),
    md('walk-intro', `## A walk that remembers

The kernel keeps its variables between runs. Run the next two cells, then run the
second one again: the walk continues where it stopped.`),
    code('walk-setup', `import random

seed = 7       # try another seed in a fork
drift = 0.0    # or give the walk a drift
rng = random.Random(seed)
position, path = 0.0, [0.0]`),
    code('walk', `def trace(points, width=380, height=120):
    low, high = min(points), max(points)
    span = (high - low) or 1
    step = width / max(len(points) - 1, 1)
    xy = ' '.join(f'{i * step:.1f},{height - 10 - (p - low) / span * (height - 20):.1f}' for i, p in enumerate(points))
    return SVG(f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}">'
               f'<polyline points="{xy}" fill="none" stroke="#2f6fd0" stroke-width="2"/></svg>')


for _ in range(25):
    position += rng.choice((-1, 1)) + drift
    path.append(position)
print(f'{len(path) - 1} steps: at {position:+.1f}, lowest {min(path):+.1f}, highest {max(path):+.1f}')
trace(path)`),
    md('fork', `## Fork the kernel

Choose **Fork** in the title bar. The copy is a second notebook with its own kernel,
and \`rng\`, \`position\` and \`path\` are exactly as they are here. In the copy, set
\`drift = 0.4\` in a new cell (or change the seed and run the setup cell again), then run
the walk in both windows: two futures from one state. History labels each step, such as
*Ran cell 7* or *Edited cell 6*, and rewinding restores the notebook and its kernel together.`),
    code('pandas', `# This cell uses pandas and matplotlib. They are being built into this Python;
# until then it says so, and every cell above needs only the standard library.
try:
    import io
    import pandas as pd
    import matplotlib
    matplotlib.use('svg')
except ImportError as missing:
    print(f'pandas and matplotlib are not part of this Python yet ({missing}).')
else:
    frame = pd.DataFrame(rows)
    display(frame.groupby('region')[['revenue', 'units']].sum())
    figure = frame.groupby('product')['revenue'].sum().plot.bar(title='Revenue by product').figure
    chart = io.StringIO()
    figure.savefig(chart, format='svg')
    display(SVG(chart.getvalue()))`),
  ],
});

export const EXPLORE_NOTEBOOK_TEXT = JSON.stringify(EXPLORE_NOTEBOOK, null, 1) + '\n';
