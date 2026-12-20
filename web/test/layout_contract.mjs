// Measure glyph runs, not just the outer buttons. A change of padding or typeface
// can move the number while the button and every surrounding landmark stay put.
import assert from 'node:assert/strict';

async function sidebarPositions(view) {
  return view.evaluate(async () => {
    await document.fonts.ready;
    const result = {};
    for (const item of ['mail', 'agents']) {
      const button = document.getElementById('nav-' + item + '-btn');
      const badge = document.getElementById('nav-' + item + '-badge');
      const text = document.createRange();
      text.selectNodeContents(badge);
      const digit = text.getBoundingClientRect();
      const row = button.getBoundingClientRect();
      const label = button.querySelector('.nav-label').getBoundingClientRect();
      const icon = button.querySelector('svg').getBoundingClientRect();
      result[item] = {
        count: badge.textContent, right: row.right - digit.right, center: digit.y + digit.height / 2 - row.y,
        label: label.left - row.left, icon: icon.left - row.left, height: row.height,
      };
    }
    return result;
  });
}

export async function checkNavigation(view) {
  const positions = [await sidebarPositions(view)];
  for (const name of ['agents', 'settings', 'mail']) {
    const tab = view.locator('#nav-' + name + '-btn');
    await tab.click();
    await view.locator('#nav-' + name + '-btn[aria-current="page"]').waitFor();
    positions.push(await sidebarPositions(view));
  }
  const rows = positions.flatMap(frame => [frame.mail, frame.agents]);
  assert.ok(rows.every(row => Number(row.count) > 0), 'Use a fixture with requests and online agents');
  const movement = Object.fromEntries(['right','center','label','icon','height'].map(key => {
    const values = rows.map(row => row[key]);
    return [key, Math.max(...values) - Math.min(...values)];
  }));
  assert.ok(Object.values(movement).every(px => px <= 0.5),
    'Mail and Agents must share fixed columns: ' + JSON.stringify({movement, positions}));
  return movement;
}

export async function checkSelectionBar(view) {
  const first = view.locator('.thread-row-main').first();
  await view.locator('.mail-select-toggle-btn').click();
  await first.click();
  const checked = view.locator('.row-check-btn[aria-checked="true"]');
  assert.equal(await checked.count(), 1, 'Clicking a row in selection mode must toggle it, not open it');
  const bounds = await view.locator('#bulk-bar').evaluate(bar => {
    const edge = bar.getBoundingClientRect();
    return [...bar.querySelectorAll('button')].map(b => {
      const rect = b.getBoundingClientRect();
      return { label:b.textContent, start:rect.left - edge.left, end:edge.right - rect.right, height:rect.height };
    });
  });
  assert.equal(bounds.length, 4);
  assert.ok(bounds.every(b => b.start >= 0 && b.end >= 0), 'Hidden selection actions: ' + JSON.stringify(bounds));
  await view.locator('.bulk-bar').getByRole('button', { name:'Clear' }).click();
  await view.locator('.mail-select-toggle-btn').waitFor();
}

export async function checkFilterPositions(view) {
  const pills = view.locator('.mail-filter-pill');
  const frames = [];
  for (const tab of ['inbox', 'artifacts', 'all', 'snoozed', 'trash', 'inbox']) {
    await view.locator('[data-mail-filter="' + tab + '"]').click();
    frames.push(await pills.evaluateAll(items => items.map(item => {
      const box = item.getBoundingClientRect();
      return [box.x, box.width, box.height];
    }).flat()));
  }
  const delta = Math.max(...frames.flatMap(frame => frame.map((n,i) => Math.abs(n - frames[0][i]))));
  assert.ok(delta <= 0.5, 'Changing the filter moved a control by ' + delta + 'px');
  return delta;
}
