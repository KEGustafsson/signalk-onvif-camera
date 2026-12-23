import * as fs from 'fs';
import * as path from 'path';

const source = path.join(__dirname, '..', 'src');
const html = fs.readFileSync(path.join(source, 'index.html'), 'utf8');

describe('browser html', () => {
  test('never puts what is entered into the address of the page', () => {
    const forms = [...html.matchAll(/<form([^>]*)>/g)];
    expect(forms.length).toBeGreaterThan(0);
    forms.forEach(([, attributes]) => expect(attributes).toContain('method="dialog"'));
  });

  test('keeps browsers from filling in or storing the password of a camera', () => {
    const fields = [...html.matchAll(/<input([^>]*type="password"[^>]*)>/g)];
    expect(fields).toHaveLength(1);
    expect(fields[0][1]).toContain('autocomplete="new-password"');
  });

  test('loads nothing from other servers, as boats are often offline', () => {
    const urls = [...html.matchAll(/(?:src|href)="([^"]*)"/g)].map((match) => match[1]);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((url) => /^(?:[a-z]+:)?\/\//i.test(url))).toEqual([]);
    expect(fs.readFileSync(path.join(source, 'style.css'), 'utf8')).not.toMatch(/@import|url\(/);
  });

  test('defines every icon it uses', () => {
    const used = new Set([...html.matchAll(/<use href="#([^"]+)"/g)].map((match) => match[1]));
    used.forEach((icon) => expect(html).toContain(`<symbol id="${icon}"`));
  });

  test('has every element that the scripts look for', () => {
    const scripts = fs.readdirSync(source).filter((file) => file.endsWith('.ts')).map((file) => fs.readFileSync(path.join(source, file), 'utf8')).join('\n');
    const ids = [...scripts.matchAll(/find\('#([\w-]+)'/g)].map((match) => match[1]);
    const icons = [...scripts.matchAll(/(?:createIcon|setIcon)\([^)]*?'([\w-]+)'(?: : '([\w-]+)')?\)/g)].flatMap((match) => match.slice(1).filter(Boolean));
    expect(ids.length).toBeGreaterThan(20);
    expect(icons.length).toBeGreaterThan(5);
    ids.forEach((id) => expect(html).toContain(`id="${id}"`));
    icons.forEach((icon) => expect(html).toContain(`<symbol id="icon-${icon}"`));
  });

  test('labels every button that has no text', () => {
    const buttons = [...html.matchAll(/<button([^>]*)>\s*<svg/g)];
    expect(buttons.length).toBeGreaterThan(0);
    buttons.forEach(([, attributes]) => expect(attributes).toContain('aria-label='));
  });

  // They were once lost because .gitignore excluded them.
  test.each(['favicon.ico', 'icons/icon-72x72.png'])('ships %s', (file) => {
    expect(fs.statSync(path.join(source, 'public', file)).size).toBeGreaterThan(0);
    expect(require('../package.json').signalk.appIcon).toBe('./icons/icon-72x72.png');
  });
});
