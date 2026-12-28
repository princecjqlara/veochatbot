type Contact = { tenant: string; page: string; psid: string };
type Route = Readonly<{ slot: number; owner: 1 | 2 | 3; generation: number }>;

export function peerSlot(tenant: string, page: string, psid: string): number;
export function createPeerMap(input: { owners: readonly number[]; epochs: readonly number[] }): {
    route(identity: Contact): Route;
    assertCurrent(identity: Contact, candidate: Route): Route;
};
