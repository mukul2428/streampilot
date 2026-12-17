import 'reflect-metadata';
import request from 'supertest';
import { startBff, type Bff } from './support';

/**
 * The aggregation layer per device class (services/bff/src/devices.ts): how many rails and
 * items, image sizes and synopsis length. A client names its class once with `x-device-type`;
 * explicit `device` and `length` arguments still win.
 */

const HOME = `query Home($device: DeviceType!) {
  home(device: $device) {
    slug
    items(first: 50) {
      edges { node { slug synopsis poster { width height } } }
    }
  }
}`;

interface HomeRail {
  slug: string;
  items: { edges: { node: { slug: string; synopsis: string; poster: { width: number } } }[] };
}

describe('BFF device profiles', () => {
  let bff: Bff;

  beforeAll(async () => {
    bff = await startBff({ RATE_LIMIT_USER_PER_SEC: '0' });
  });

  afterAll(async () => {
    await bff.close();
  });

  const gql = (query: string, variables: object = {}, device?: string) => {
    const call = request(bff.app.getHttpServer())
      .post('/graphql')
      .set('content-type', 'application/json')
      .set('authorization', `Bearer ${bff.token}`);
    if (device) void call.set('x-device-type', device);
    return call.send({ query, variables }).expect(200);
  };

  const home = async (device: string, header?: string) => {
    const res = await gql(HOME, { device }, header);
    expect(res.body.errors).toBeUndefined();
    return { rails: res.body.data.home as HomeRail[], bytes: res.text.length };
  };

  it('gives a set-top box at most 4 rails of 10 items', async () => {
    const { rails } = await home('STB', 'STB');
    expect(rails.map((rail) => rail.slug)).toEqual([
      'trending-now',
      'stb-rail-1',
      'stb-rail-2',
      'stb-rail-3',
    ]);
    expect(rails[0]?.items.edges).toHaveLength(10);
  });

  it('sizes artwork and picks the synopsis by the device the request names', async () => {
    const tv = await home('SMART_TV', 'SMART_TV');
    const node = tv.rails[0]?.items.edges[0]?.node;
    expect(node?.poster.width).toBe(400);
    expect(node?.synopsis).toBe('Short 1.');

    const web = await home('WEB'); // no header: WEB
    expect(web.rails[0]?.items.edges[0]?.node).toMatchObject({
      poster: { width: 300 },
      synopsis: 'The full synopsis of title 1.',
    });
  });

  it('lets explicit arguments win over the header', async () => {
    const res = await gql(
      '{ title(slug: "title-1") { synopsis(length: FULL) poster(device: MOBILE) { width } } }',
      {},
      'STB',
    );
    expect(res.body.data.title).toEqual({
      synopsis: 'The full synopsis of title 1.',
      poster: { width: 200 },
    });
  });

  it('treats an unknown device header as WEB', async () => {
    const res = await gql('{ title(slug: "title-1") { poster { width } } }', {}, 'TOASTER');
    expect(res.body.data.title.poster.width).toBe(300);
  });

  it('sends a set-top box a much lighter home page than the web', async () => {
    const web = await home('WEB', 'WEB');
    const stb = await home('STB', 'STB');
    expect(stb.bytes).toBeLessThan(web.bytes * 0.75);
  });
});
