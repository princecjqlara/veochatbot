import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard/workspace' }));
vi.mock('next/link', () => ({ default: ({ href, children }: any) => createElement('a', { href }, children) }));
import Reminder from './VeoTelegramReminder';
let view: ReactTestRenderer;
afterEach(async () => { if (view) await act(async () => view.unmount());vi.unstubAllGlobals(); });
it('asks unlinked staff to use a private code and clears the reminder immediately after linking', async () => {
    const events = new EventTarget();
    vi.stubGlobal('window', events);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ linked: false }))));
    await act(async () => { view = create(createElement(Reminder)); });
    expect(JSON.stringify(view.toJSON())).toContain('/link');
    expect(view.root.findAllByType('a').map(a => a.props.href)).toEqual(['https://t.me/Jaucianbot','/dashboard/workspace?view=profile']);
    await act(async () => { events.dispatchEvent(new Event('veo:telegram-linked')); });
    expect(view.toJSON()).toBeNull();
});
it('does not ask linked workers to reconnect even without a username', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ linked: true }))));
    await act(async () => { view = create(createElement(Reminder)); });
    expect(view.toJSON()).toBeNull();
});
it('does not treat an unavailable status as an unlinked worker', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ linked:false }, {status:503})));
    await act(async () => { view = create(createElement(Reminder)); });
    expect(view.toJSON()).toBeNull();
});
